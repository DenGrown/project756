import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { fetchJson, fetchWithProxy, HttpError } from './http.js';
import { nameMatchScore } from '../normalization/normalize.js';
import { config } from '../config.js';
import { log } from '../monitoring/logger.js';
import { esportsOnly, isVirtualSport } from '../normalization/sports.js';
import { isAggregateScopeText } from '../normalization/marketScope.js';
import { pandascoreMatchIdFromGammaMetadata } from '../status/polymarketRefs.js';
import {
  PolymarketLiveStatusReader,
  type CanonicalLiveStatusDecision,
  type PolymarketLiveStatusGate,
} from '../status/polymarketLiveStatus.js';
import type { ClobBook, PolymarketBookFeed } from './polymarket-book-feed.js';

/**
 * Polymarket - prediction market / CLOB.
 *
 * Verified endpoints (public, no credentials required):
 *   GET  https://gamma-api.polymarket.com/events     - events WITH their markets
 *   POST https://clob.polymarket.com/books           - batched order books
 *
 * Economics: a YES share costs the book `ask` and settles at $1 on YES, $0 on
 * NO. That is a binary contract, NOT decimal odds, so it is always carried as
 * `contract_price` and the engine reasons about the cash flows.
 *
 * Full-match moneylines are represented either by separate YES markets for
 * each outcome or by one binary market with two outcome tokens. Both forms
 * need role-tagged asks before they can participate in a covered basket.
 */

const GAMMA_BASE = 'https://gamma-api.polymarket.com';
const CLOB_BASE = 'https://clob.polymarket.com';
/** Gamma's parent tag for all esports books (LoL, Dota 2, CS2, Valorant, ...). */
const ESPORTS_TAG_ID = 64;

/**
 * Optional Gamma date window (`POLYMARKET_GAMMA_FILTER`).
 *
 * Gamma keeps unresolved events open for months, so `closed=false` without a
 * time bound returns a huge historical backlog. The adapter only needs events
 * that are live now or can still be matched, so the history is cut off at
 * `start_time_min`.
 *
 * The filter deliberately uses `start_time` (the actual fixture start) rather
 * than `start_date`: Gamma sets `event.startDate` to the date the market was
 * listed. A match listed last week but starting tomorrow would be dropped by a
 * `start_date_min` filter, which is exactly the future-event loss this flag
 * must avoid.
 *
 * There is no upper bound on purpose: every future fixture stays visible, no
 * matter how far ahead it is listed. Escaping the historical backlog is what
 * removes the tens of megabytes. A 24-hour lookback keeps every live book; it
 * is widened for the all-sports diagnostic mode (`ENABLED_SPORTS=all`), where
 * a test match can stay live for days.
 */
const GAMMA_FILTER_LOOKBACK_MS = 24 * 60 * 60_000;
/** Test cricket / golf can stay live for days; keep a full week in all-sports mode. */
const GAMMA_FILTER_LOOKBACK_ALL_SPORTS_MS = 7 * 24 * 60 * 60_000;
/** Gamma's open catalogue changes slowly; order books still refresh every poll. */
const GAMMA_FILTER_CACHE_MS = 45_000;

function envBoolean(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/**
 * Map/game number of a per-map winner market: "Map 4 Winner" and "Game 4 Winner"
 * both mean the fourth map of the series. Returns null for anything else, so a
 * totals or handicap market can never be mistaken for a map winner.
 */
export function mapWinnerNumber(text: string): number | null {
  const match = /\b(?:map|game)\s*(\d+)\s*winner\b/i.exec(text);
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isFinite(number) && number > 0 ? number : null;
}

interface GammaMarket {
  id: string;
  question: string;
  conditionId: string;
  slug: string;
  outcomes: string; // JSON-encoded string[]
  outcomePrices: string; // JSON-encoded string[]
  clobTokenIds: string; // JSON-encoded string[]
  bestBid?: number | string;
  bestAsk?: number | string;
  volume24hr?: number | string;
  volume?: number | string;
  volumeNum?: number | string;
  liquidityNum?: number | string;
  /** The same figure as a string in the API payload. */
  liquidity?: number | string;
  active?: boolean;
  closed?: boolean;
  acceptingOrders?: boolean;
  negRisk?: boolean;
  feesEnabled?: boolean;
  feeType?: string;
  /** Published taker fee parameters, e.g. { rate: 0.05, exponent: 1, takerOnly: true }. */
  feeSchedule?: { rate?: number; exponent?: number; takerOnly?: boolean; rebateRate?: number };
  sportsMarketType?: string;
  groupItemTitle?: string;
  gameStartTime?: string;
  startDateIso?: string;
  endDateIso?: string;
  startDate?: string;
  endDate?: string;
  /** Optional Gamma metadata; `pandascoreMatchId` is read only if present. */
  eventMetadata?: unknown;
}

interface GammaTeam {
  name?: string;
  alias?: string;
  ordering?: string;
}

interface GammaEvent {
  id: string;
  slug: string;
  title: string;
  startDate?: string;
  endDate?: string;
  /** Gamma's canonical fixture id; the sports status feed uses it as gameId. */
  gameId?: string | number;
  gameStartTime?: string;
  volume24hr?: number;
  volume?: number | string;
  liquidity?: number | string;
  sport?: {
    sport?: string;
    name?: string;
    ordering?: string;
    tags?: string;
    resolution?: string;
  };
  teams?: GammaTeam[];
  markets?: GammaMarket[];
  /** Optional Gamma metadata; a PandaScore id is recorded only when supplied. */
  eventMetadata?: unknown;
}

/** One paginated Gamma catalogue pass (sports or esports). */
interface GammaPass {
  pages: number;
  url: (page: number) => string;
}

/**
 * Polymarket's per-league sport code -> the broad sport tag we share with the
 * other venues, so the same fixture can be matched across them.
 */
const BROAD_SPORT: Readonly<Record<string, string>> = {
  ucl: 'soccer',
  uel: 'soccer',
  uecl: 'soccer',
  epl: 'soccer',
  laliga: 'soccer',
  seriea: 'soccer',
  bundesliga: 'soccer',
  ligue1: 'soccer',
  eredivisie: 'soccer',
  primeira: 'soccer',
  mls: 'soccer',
  ligamx: 'soccer',
  brasileirao: 'soccer',
  conmebol: 'soccer',
  nba: 'basketball',
  wnba: 'basketball',
  euroleague: 'basketball',
  cbb: 'basketball',
  ncaab: 'basketball',
  bkligend: 'basketball',
  bkjpn: 'basketball',
  mlb: 'baseball',
  npb: 'baseball',
  kbo: 'baseball',
  nhl: 'ice-hockey',
  khl: 'ice-hockey',
  ahl: 'ice-hockey',
  shl: 'ice-hockey',
  nfl: 'american-football',
  cfb: 'american-football',
  ncaaf: 'american-football',
  cs2: 'esports',
  csgo: 'esports',
  lol: 'esports',
  'lol-wild-rift': 'esports',
  dota2: 'esports',
  valorant: 'esports',
  val: 'esports',
  rl: 'esports',
  mlbb: 'esports',
  'r6siege': 'esports',
  ow: 'esports',
  codmw: 'esports',
  atp: 'tennis',
  wta: 'tennis',
  itf: 'tennis',
  ufc: 'mixed-martial-arts',
  mma: 'mixed-martial-arts',
  pfl: 'mixed-martial-arts',
  bellator: 'mixed-martial-arts',
};

/**
 * Inference rules for league codes and event names/slugs that are not in the
 * explicit map. Ordered from most to least specific so "NCAA Football" is
 * American football, not basketball, and "American Football" is not soccer.
 */
const SPORT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:ufc|mma|bellator|pfl)\b/, 'mixed-martial-arts'],
  [/\b(?:boxing|wba|wbc|ibf|wbo)\b/, 'boxing'],
  [/\b(?:atp|wta|itf|challenger|tennis)\b/, 'tennis'],
  [/\b(?:nfl|cfb|ncaaf|ncaa[- ]?football|american[-_ ]?football)\b/, 'american-football'],
  [/\b(?:mlb|npb|kbo|baseball)\b/, 'baseball'],
  [/\b(?:nhl|khl|ahl|shl|hockey|ice[-_ ]?hockey)\b/, 'ice-hockey'],
  [/\b(?:nba|wnba|ncaa|cbb|ncaab|euroleague|basketball)\b/, 'basketball'],
  [/\bbk[a-z0-9-]*\b/, 'basketball'],
  [/\b(?:cs2|csgo|counter[-_ ]?strike|dota2?|lol|league[-_ ]of[-_ ]legends|valorant|val|r6|rl|mlbb|overwatch|ow|rocket[-_ ]?league|rainbow[-_ ]six|call[-_ ]of[-_ ]duty|cod|esports?)\b/, 'esports'],
  [/\b(?:cricket|t20|ipl|bbl|psl)\b/, 'cricket'],
  [/\b(?:rugby|six[-_ ]nations|super[-_ ]rugby)\b/, 'rugby'],
  [/\bvolleyball\b/, 'volleyball'],
  [/\bhandball\b/, 'handball'],
  [/\bbadminton\b/, 'badminton'],
  [/\bdarts\b/, 'darts'],
  [/\bsnooker\b/, 'snooker'],
  [/\bfutsal\b/, 'futsal'],
  [/\bwater[-_ ]?polo\b/, 'waterpolo'],
  [/\b(?:ucl|uel|uecl|epl|laliga|seriea|bundesliga|ligue1|mls|soccer|football|copa|liga|premier|championship|eredivisie|primeira|brasileirao|ligamx)\b/, 'soccer'],
];

/**
 * Gamma exposes the leagues of a fixture as a comma-separated list of tag ids
 * (`sport.tags`, e.g. "1,100639,100350,104074"). These ids are far more stable
 * than the per-league `sport.sport` codes, which are invented by Polymarket and
 * differ across the 484 sports books, so they are the first thing we look at.
 */
const TAG_BROAD_SPORT: Readonly<Record<string, string>> = {
  // Soccer
  '100350': 'soccer',
  '82': 'soccer',
  '780': 'soccer',
  '1494': 'soccer',
  '100977': 'soccer',
  '101787': 'soccer',
  '101962': 'soccer',
  '102070': 'soccer',
  '102649': 'soccer',
  '102770': 'soccer',
  '102974': 'soccer',
  '103075': 'soccer',
  '105616': 'soccer',
  // Basketball
  '28': 'basketball',
  '745': 'basketball',
  '100149': 'basketball',
  '100254': 'basketball',
  '101178': 'basketball',
  '102669': 'basketball',
  '105577': 'basketball',
  // Cricket
  '517': 'cricket',
  '101977': 'cricket',
  // Esports (parent tag for LoL / Dota 2 / CS2 / Valorant / ...)
  '64': 'esports',
  // Tennis
  '864': 'tennis',
  // Ice hockey
  '899': 'ice-hockey',
  '100088': 'ice-hockey',
  // Volleyball
  '102883': 'volleyball',
  // Handball
  '102897': 'handball',
  // Table tennis
  '103767': 'table-tennis',
  // Rugby
  '102193': 'rugby',
  // Baseball
  '678': 'baseball',
  '100381': 'baseball',
  '103894': 'baseball',
  // American football
  '450': 'american-football',
  '1186': 'american-football',
  '100351': 'american-football',
  '105200': 'american-football',
  // Darts
  '101437': 'darts',
  // Combat sports
  '279': 'mixed-martial-arts',
  '683': 'boxing',
  // Other individual / motor sports
  '100219': 'golf',
  '435': 'formula-1',
  '102142': 'cycling',
};

/** Parse `"1,100639,100350"` (or an already-split array) into tag ids. */
function parseTagIds(tags: unknown): string[] {  if (typeof tags === 'string') {
    return tags
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean);
  }
  if (Array.isArray(tags)) {
    return tags.map((tag) => String(tag).trim()).filter(Boolean);
  }
  return [];
}

/** Map a league code to a broad sport by its prefix, or null. */
function sportFromCode(code: string): string | null {
  if (!code) return null;
  const starts = (...prefixes: string[]): boolean =>
    prefixes.some((prefix) => code.startsWith(prefix));

  // Racket sports first: `tt`/`wtt` must not be mistaken for anything else.
  if (starts('setka', 'tt', 'wtt')) return 'table-tennis';
  if (starts('vb')) return 'volleyball';
  if (starts('hb')) return 'handball';

  // Cricket (IPL / PSL / BBL and the generic cric* codes).
  if (starts('cric', 'crint', 'ipl', 'psl', 'bbl')) return 'cricket';

  if (starts('bk')) return 'basketball';

  // Rugby league / union feeds.
  if (starts('ruurc', 'ruprem', 'rueuchall', 'ruprod2', 'rurgr', 'rl')) return 'rugby';

  if (starts('pdcdarts', 'modus', 'darts')) return 'darts';

  if (starts('atp', 'wta', 'itf', 'daviscup', 'bjkcup', 'wimbledon')) return 'tennis';

  if (starts('ufc', 'mma', 'zuffa', 'bellator', 'pfl')) return 'mixed-martial-arts';

  if (starts('hockey', 'liiga', 'dehl', 'shl', 'nhl', 'khl', 'ahl', 'wjc')) {
    return 'ice-hockey';
  }

  if (starts('ufl', 'nfl', 'cfb', 'cfl')) return 'american-football';

  // NCAA baseball codes look like `ncaa-baseball-*` / `ncaabb*`.
  if (code.startsWith('ncaa') && code.includes('baseball')) return 'baseball';
  if (starts('lmp', 'lmb', 'cpbl', 'mlb', 'npb', 'kbo', 'wbc')) return 'baseball';

  return null;
}

/** Gamma fixture id -> the string form used by canonical refs/Sports WS. */
function normalizeGammaGameId(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

export function broadSport(
  sportObj: GammaEvent['sport'],
  eventTitle = '',
  eventSlug = '',
  hasDrawMarket = false,
): string | null {
  // 1. Gamma tag ids (stable across leagues).
  for (const tag of parseTagIds(sportObj?.tags)) {
    const tagged = TAG_BROAD_SPORT[tag];
    if (tagged) return tagged;
  }

  // 2. League-code prefixes.
  const code = sportObj?.sport?.trim().toLowerCase() ?? '';
  const prefixed = sportFromCode(code);
  if (prefixed) return prefixed;

  // 3. Explicit league map.
  if (code) {
    const direct = BROAD_SPORT[code];
    if (direct) return direct;
  }

  // 4. Title / slug inference for unmapped leagues.
  const haystack = [code, eventTitle, eventSlug].join(' ').toLowerCase();
  if (haystack.trim()) {
    for (const [pattern, sport] of SPORT_PATTERNS) {
      if (pattern.test(haystack)) return sport;
    }
  }

  // 5. A three-way moneyline with a draw can only be soccer among the books we
  //    track (the other sports settle two-way). This catches the long tail of
  //    regional leagues that carry no recognizable code or tag.
  if (hasDrawMarket) return 'soccer';

  return null;
}

function parseJsonArray(value: string | undefined): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function teamName(team: GammaTeam | undefined): string | null {
  if (!team) return null;
  return team.name ?? team.alias ?? null;
}

/**
 * Which leg of a 1X2 a full-match moneyline market represents, or null when it
 * is not clearly one of the two teams / the draw.
 */
function moneylineRole(
  market: GammaMarket,
  home: string,
  away: string,
): 'home' | 'draw' | 'away' | null {
  const group = market.groupItemTitle ?? '';
  if (/draw/i.test(group) || /end in a draw/i.test(market.question ?? '')) return 'draw';

  const subject = group || (/^will (.+?) win/i.exec(market.question ?? '')?.[1] ?? '');
  if (!subject) return null;

  const homeScore = nameMatchScore(subject, home);
  const awayScore = nameMatchScore(subject, away);
  if (homeScore >= 0.6 && homeScore > awayScore) return 'home';
  if (awayScore >= 0.6 && awayScore > homeScore) return 'away';
  return null;
}

/** Best (lowest) ask and its size — the price you pay to lift an offer. */
function bestAsk(levels: Array<{ price: string; size: string }>): {
  price: number;
  size: number;
} | null {
  const ladder = askLadder(levels);
  return ladder[0] ?? null;
}

/** How many ask levels to keep per contract quote, cheapest first. */
const ASK_LADDER_DEPTH = 25;

/**
 * The ask ladder, cheapest first, as numbers.
 *
 * The engine needs the whole ladder to answer the only question that makes an
 * arbitrage real: what does the average price become for the size we would
 * actually take. A single best-ask price is not a price for any size.
 */
function askLadder(levels: Array<{ price: string; size: string }>): Array<{ price: number; size: number }> {
  const out: Array<{ price: number; size: number }> = [];
  for (const level of levels) {
    const price = Number(level.price);
    const size = Number(level.size);
    if (!Number.isFinite(price) || price <= 0 || price > 1) continue;
    if (!Number.isFinite(size) || size <= 0) continue;
    out.push({ price, size });
  }
  out.sort((a, b) => a.price - b.price);
  return out.slice(0, ASK_LADDER_DEPTH);
}

export interface PolymarketAdapterOptions {
  /**
   * Optional shared CLOB market feed, owned by the live worker. The adapter
   * never creates or starts a socket itself: one process keeps exactly one
   * connection, and every other caller (including the prematch registry)
   * continues to use HTTP.
   */
  bookFeed?: PolymarketBookFeed | null;
  /**
   * Phase 3 status gate. The live worker passes one reader so the process has
   * a single cached canonical-status view and no sports WebSocket of its own.
   */
  liveStatusGate?: PolymarketLiveStatusGate | null;
  /**
   * Explicit override for tests/workers. Defaults to
   * EVENT_STATUS_LIVE_GATING. When false the old schedule-based live filter is
   * used unchanged.
   */
  liveStatusGating?: boolean;
  /**
   * Explicit override for tests. Defaults to POLYMARKET_GAMMA_FILTER (off).
   * When on, the historical Gamma backlog is cut off by fixture start time and
   * the prematch catalogue is cached; CLOB books and live gating are untouched.
   */
  gammaFilter?: boolean;
  /** Filtered catalogue cache lifetime; defaults to 45 seconds. */
  gammaFilterCacheMs?: number;
}

export class PolymarketAdapter implements SourceAdapter {
  readonly id = 'polymarket' as const;
  readonly displayName = 'Polymarket';
  readonly kind = 'exchange' as const;

  readonly officiallySupported = true;
  readonly accessNote =
    'Public read-only Gamma + CLOB APIs, no credentials required. Book depth comes from the official CLOB market WebSocket when enabled, with the official batch books endpoint as fallback.';
  readonly docsUrl = 'https://docs.polymarket.com/';
  readonly baseUrl = CLOB_BASE;

  readonly currency = 'USD';
  /** Polymarket charges a variable taker fee on some categories; we model 0 and flag results as preliminary. */
  readonly commissionRate = 0;
  /** We must pay the ask to take a position. */
  readonly priceSide = 'ask' as const;

  /**
   * Upcoming sports fixtures are pulled first (this is where Kalshi overlaps).
   * 22 pages x 100 events covers the full 484-league Gamma feed, not just the
   * handful of major leagues that dominate the first pages.
   */
  private readonly sportsPages = esportsOnly(config.sports.enabled) ? 0 : 22;
  /** Esports fixtures (LoL / Dota / Valorant / ...). */
  private readonly esportsPages = 5;
  /** When the product is esports-only, discard any non-esports tag result. */
  private readonly esportsScope = esportsOnly(config.sports.enabled);
  private readonly bookBatchSize = 100;
  /** Upper bound on how many distinct tokens we will pull books for in one cycle. */
  private readonly maxTokens = 5500;
  /** Live Gamma catalogue changes slowly; order books change every poll. */
  private liveCache: { at: number; events: GammaEvent[] } | null = null;
  /** Date-filtered prematch catalogue; one Gamma read per cache window. */
  private filteredCache: { at: number; events: GammaEvent[] } | null = null;
  /** One shared canonical-status reader per worker/process. */
  private readonly liveStatusGating: boolean;
  private readonly liveStatusGate: PolymarketLiveStatusGate | null;
  /** POLYMARKET_GAMMA_FILTER: off keeps the original unfiltered requests. */
  private readonly gammaFilter: boolean;
  private readonly gammaFilterCacheMs: number;

  constructor(private readonly options: PolymarketAdapterOptions = {}) {
    this.liveStatusGating =
      options.liveStatusGating ?? config.eventStatus.liveGating.enabled;
    this.liveStatusGate = options.liveStatusGate ??
      (this.liveStatusGating ? new PolymarketLiveStatusReader() : null);
    this.gammaFilter = options.gammaFilter ??
      envBoolean('POLYMARKET_GAMMA_FILTER', false);
    this.gammaFilterCacheMs = Math.max(
      0,
      options.gammaFilterCacheMs ?? GAMMA_FILTER_CACHE_MS,
    );
  }

  async fetchQuotes(now: Date, mode: 'prematch' | 'live' = 'prematch'): Promise<RawQuote[]> {
    const live = mode === 'live';
    const useLiveGating = live && this.liveStatusGating && this.liveStatusGate !== null;
    const events = live
      ? await this.fetchLiveEvents(now)
      : await this.fetchEvents(false, now);
    if (events.length === 0) {
      // The live worker owns the feed: when there is nothing to watch, release
      // the old subscription instead of letting it accumulate pushes.
      this.options.bookFeed?.setAssets([]);
      return [];
    }

    interface Wanted {
      market: GammaMarket;
      tokenId: string;
      role: 'home' | 'draw' | 'away';
      declared: string[];
      event: GammaEvent;
      broad: string;
      home: string;
      away: string;
      volumeUsd: number;
      /**
       * Set for a per-map/period winner ("Map 4 Winner"). Such a market is its
       * own family: it settles on the Nth map and can only ever be compared
       * with the same map number on another venue.
       */
      mapNumber?: number;
      /** Displayed order-book liquidity in USD, the only size a map market publishes. */
      displayedLiquidityUsd?: number;
    }

    const wanted: Wanted[] = [];

    for (const event of events) {
      if (live) {
        if (useLiveGating) {
          const decision = this.liveEventDecision(event, now);
          if (!decision.live) continue;
        } else if (!this.eventIsLive(event, now)) {
          continue;
        }
      }
      const markets = event.markets ?? [];
      if (markets.length === 0) continue;

      // Player-prop and "more markets" buckets are not comparable full-match
      // winners; they must never be treated as a home/away moneyline.
      if (/\s-\s(?:Player Props|More Markets)$/i.test(event.title ?? '')) continue;

      /*
       * Volume of THIS market only. Previously the event aggregate (and even the
       * event's liquidity) was taken as a floor, which made a moneyline where a
       * few dozen dollars traded look like a $13k book in the UI.
       */
      const marketVolumeUsd = (market: GammaMarket): number => Math.max(
        Number(market.volume24hr ?? 0) || 0,
        Number(market.volumeNum ?? 0) || 0,
        Number(market.volume ?? 0) || 0,
      );

      const teams = event.teams ?? [];
      const home = teamName(teams.find((t) => t.ordering === 'home')) ?? teamName(teams[0]);
      const away = teamName(teams.find((t) => t.ordering === 'away')) ?? teamName(teams[1]);
      // A full-match 3-way book proves this is soccer (among the sports we
      // track) even when the league code/tag is one we do not know yet.
      const hasDrawMarket = markets.some(
        (market) =>
          market.sportsMarketType === 'moneyline' &&
          !!market.acceptingOrders &&
          !market.closed &&
          market.active !== false &&
          (/draw/i.test(market.groupItemTitle ?? '') ||
            /end in a draw/i.test(market.question ?? '')),
      );
      const broad = broadSport(event.sport, event.title, event.slug, hasDrawMarket);
      if (this.esportsScope && broad !== 'esports') continue;
      const isFixture = broad !== null && !isVirtualSport(event.sport?.sport) && teams.length === 2 && !!home && !!away;

      if (isFixture && home && away) {
        /*
         * Per-map/period winners ("Map 4 Winner", "Game 1 Winner"). Polymarket
         * publishes them as child_moneyline markets of the same fixture, with
         * no traded-volume field at all, so they are collected here, gated on
         * displayed liquidity, and tagged with their map number: map 4 must
         * only ever meet map 4 on another venue.
         */
        for (const market of markets) {
          if (market.sportsMarketType !== 'child_moneyline') continue;
          if (live && !this.marketAllowedForLive(market, event, now, useLiveGating)) continue;
          if (!market.acceptingOrders || market.closed || market.active === false) continue;
          const mapNumber = mapWinnerNumber(`${market.groupItemTitle ?? ''} ${market.question ?? ''}`);
          if (mapNumber === null) continue;
          const mapTokens = parseJsonArray(market.clobTokenIds);
          const mapOutcomes = parseJsonArray(market.outcomes);
          if (mapTokens.length !== 2 || mapOutcomes.length !== 2) continue;
          const directOrder = nameMatchScore(mapOutcomes[0]!, home) >= 0.6
            && nameMatchScore(mapOutcomes[1]!, away) >= 0.6;
          const reverseOrder = nameMatchScore(mapOutcomes[1]!, home) >= 0.6
            && nameMatchScore(mapOutcomes[0]!, away) >= 0.6;
          if (!directOrder && !reverseOrder) continue;
          const displayed = Number(market.liquidityNum ?? market.liquidity ?? 0) || 0;
          if (displayed < config.engine.minMapMarketLiquidityUsd) continue;
          for (const index of [0, 1]) {
            wanted.push({
              market,
              tokenId: mapTokens[index]!,
              role: (directOrder ? index === 0 : index === 1) ? 'home' : 'away',
              declared: ['home', 'away'],
              event,
              broad: broad!,
              home,
              away,
              volumeUsd: 0,
              mapNumber,
              displayedLiquidityUsd: displayed,
            });
          }
        }

        // Sports fixture: publish ONLY the full-match moneyline as a role set.
        const roleByMarket = new Map<string, 'home' | 'draw' | 'away'>();
        const binaryMarkets: GammaMarket[] = [];
        for (const market of markets) {
          if (market.sportsMarketType !== 'moneyline') continue;
          if (live && !this.marketAllowedForLive(market, event, now, useLiveGating)) continue;
          if (!market.acceptingOrders || market.closed || market.active === false) continue;
          if (marketVolumeUsd(market) < config.engine.minPredictionMarketVolumeUsd) continue;
          /*
           * A series/futures market ("best of 7 games", "series winner",
           * "total games played") is not the price of one fixture. Those
           * markets sometimes carry a moneyline shape, so they are rejected on
           * their own wording here, before they can be paired with a single
           * game from another venue.
           */
          if (isAggregateScopeText(
            `${market.question ?? ''} ${market.groupItemTitle ?? ''} ${event.title ?? ''}`,
            broad ?? '',
          )) continue;
          const tokens = parseJsonArray(market.clobTokenIds);
          const outcomes = parseJsonArray(market.outcomes);
          if (tokens.length === 2 && outcomes.length === 2 &&
            !markets.some((other) => other !== market && other.sportsMarketType === 'moneyline' &&
              other.acceptingOrders && !other.closed) &&
            ((nameMatchScore(outcomes[0]!, home) >= 0.6 && nameMatchScore(outcomes[1]!, away) >= 0.6) ||
              (nameMatchScore(outcomes[1]!, home) >= 0.6 && nameMatchScore(outcomes[0]!, away) >= 0.6))) {
            binaryMarkets.push(market);
            continue;
          }
          const role = moneylineRole(market, home, away);
          if (role) roleByMarket.set(market.id, role);
        }
        if (binaryMarkets.length > 0) {
          const market = binaryMarkets[0]!;
          const tokens = parseJsonArray(market.clobTokenIds);
          const outcomes = parseJsonArray(market.outcomes);
          for (const outcomeIndex of [0, 1]) {
            const role = nameMatchScore(outcomes[outcomeIndex]!, home) >= 0.6 ? 'home' : 'away';
            wanted.push({ market, tokenId: tokens[outcomeIndex]!, role,
              declared: ['home', 'away'], event, broad: broad!, home, away,
              volumeUsd: marketVolumeUsd(market) });
          }
          continue;
        }
        const roles = [...roleByMarket.values()];
        if (roles.length >= 2) {
          const declared = roles.includes('draw') ? ['home', 'draw', 'away'] : ['home', 'away'];
          const complete = declared.every((r) => roles.includes(r as 'home' | 'draw' | 'away'));
          if (complete) {
            for (const market of markets) {
              const role = roleByMarket.get(market.id);
              if (!role) continue;
              const tokens = parseJsonArray(market.clobTokenIds);
              if (!tokens[0]) continue;
              wanted.push({
                market,
                tokenId: tokens[0],
                role,
                declared,
                event,
                broad: broad!,
                home,
                away,
                volumeUsd: marketVolumeUsd(market),
              });
            }
          }
        }
        continue; // do not emit spreads/totals for fixtures
      }

      // Non-fixtures and map/period/handicap markets are outside the
      // full-match winner book; do not pass them to the arbitrage engine.
    }

    if (wanted.length === 0) {
      this.options.bookFeed?.setAssets([]);
      return [];
    }

    const capped = wanted
      .sort((a, b) => Number(b.market.volume24hr ?? 0) - Number(a.market.volume24hr ?? 0))
      .slice(0, this.maxTokens);

    const books = await this.fetchBooks(capped.map((w) => w.tokenId));
    const bookByToken = new Map<string, ClobBook>();
    for (const book of books) if (book?.asset_id) bookByToken.set(book.asset_id, book);

    const quotes: RawQuote[] = [];

    for (const entry of capped) {
      const book = bookByToken.get(entry.tokenId);
      if (!book) continue;
      const ladder = askLadder(book.asks ?? []);
      const ask = ladder[0] ?? null;
      if (!ask) continue; // no tradeable ask => cannot take a position

      const { market, event } = entry;
      /*
       * Gamma sometimes includes `eventMetadata.pandascoreMatchId`. This is a
       * reference only: no PandaScore request is made here, and an absent id
       * stays absent instead of being inferred from the title.
       */
      const pandascoreMatchId =
        pandascoreMatchIdFromGammaMetadata(event.eventMetadata) ??
        pandascoreMatchIdFromGammaMetadata(market.eventMetadata);
      const startTime =
        market.gameStartTime ??
        market.startDateIso ??
        market.startDate ??
        event.startDate;

      const title = `${entry.home} vs ${entry.away}`;
      const marketTitle = entry.mapNumber !== undefined
        ? `Map ${entry.mapNumber} Winner`
        : entry.declared.includes('draw')
          ? 'Match Winner (1X2)'
          : 'Match Winner (12)';
      const eventUrl = `https://polymarket.com/event/${event.slug || market.slug}`;
      quotes.push({
          sourceId: this.id,
          externalEventId: event.id,
          externalMarketId: market.id,
          externalOutcomeId: `${market.id}:${entry.role}`,
          rawEventTitle: title,
          rawMarketTitle: marketTitle,
          rawOutcomeLabel: entry.role,
          rawValue: ask.price,
          oddsType: 'contract_price',
          side: 'yes',
          currency: 'USD',
          commissionRate: 0,
          liquidity: ask.size,
          eventUrl,
          sourceUpdatedAt: Number.isFinite(Number(book.timestamp))
            ? new Date(Number(book.timestamp)).toISOString() : undefined,
          marketStatus: 'open',
          priceSide: 'ask',
          metadata: {
            venue: 'polymarket',
            role: entry.role,
            ...(live ? { isLive: true } : {}),
            ...(pandascoreMatchId ? { pandascoreMatchId } : {}),
            sport: entry.broad,
            league: event.sport?.name ?? null,
            startTime,
            question: market.question,
            slug: market.slug,
            eventUrl,
            feeModeled: true,
            feesEnabled: market.feesEnabled === true,            takerFeeRate: market.feesEnabled === true
              ? (typeof market.feeSchedule?.rate === 'number' ? market.feeSchedule.rate : 0.05)
              : 0,
            takerFeeExponent: typeof market.feeSchedule?.exponent === 'number'
              ? market.feeSchedule.exponent : 1,
            feeType: market.feeType ?? null,
            volumeUsd: entry.volumeUsd,
            outcomes: entry.declared,
            // The ask ladder, cheapest first: the engine walks it to answer what
            // the average price becomes for the size we would actually take.
            askLevels: ladder,
            // The adapter keeps at most ASK_LADDER_DEPTH levels. When the venue
            // returned as many as the cap, depth beyond the last level is
            // unknown and must never be extrapolated.
            askDepthCapped: (book.asks?.length ?? 0) >= ASK_LADDER_DEPTH,
            // A per-map market is tagged so the engine gates it on displayed
            // liquidity (no traded volume is published) and keys it by map.
            ...(entry.mapNumber !== undefined
              ? {
                  mapMarket: true,
                  mapNumber: entry.mapNumber,
                  displayedLiquidityUsd: entry.displayedLiquidityUsd ?? null,
                  // Polymarket map/game markets resolve 50-50 when that map is
                  // not played. Bookmaker map markets normally void instead, so
                  // maps 3+ are conditional and must not be paired cross-venue.
                  conditionalMap: entry.mapNumber >= 3,
                }
              : {}),
            // Real team behind this role, so an inverted home/away ordering on
            // another venue cannot be paired as if it covered both outcomes.
            competitorName:
              entry.role === 'draw' ? null
                : entry.role === 'home' ? entry.home
                  : entry.away,
          },
      });
    }

    return quotes;
  }

  /**
   * Collect events to inspect. Sports fixtures are what can be matched against
   * Kalshi, so they are pulled first and ordered by kick-off (soonest first) —
   * the default volume feed buries them under politics and crypto.
   */
  async fetchLiveQuotes(now: Date): Promise<RawQuote[]> {
    return this.fetchQuotes(now, 'live');
  }

  /**
   * The live Gamma catalogue is refreshed much less often than the CLOB books.
   * A 5-second cache keeps the sub-second order-book poll cheap while still
   * discovering matches that started since the previous catalogue read.
   *
   * With EVENT_STATUS_LIVE_GATING on, the cache holds every open esports event:
   * the schedule is not allowed to decide which fixtures are candidates. The
   * status gate rejects future/outright/unknown rows later, per event.
   */
  private async fetchLiveEvents(now: Date): Promise<GammaEvent[]> {
    const timestamp = now.getTime();
    const fromCache = this.liveCache && timestamp - this.liveCache.at < 5_000;
    const events = fromCache
      ? this.liveCache!.events
      : await this.fetchEvents(true, now);
    if (!fromCache) this.liveCache = { at: timestamp, events };
    if (this.liveStatusGating) return events;
    return events.filter((event) => this.eventIsLive(event, now));
  }

  private eventStartMs(event: GammaEvent): number | null {
    const candidates: Array<string | undefined> = [
      event.gameStartTime,
      event.startDate,
      ...(event.markets ?? []).flatMap((market) => [
        market.gameStartTime,
        market.startDateIso,
        market.startDate,
      ]),
    ];
    for (const value of candidates) {
      const parsed = Date.parse(value ?? '');
      if (Number.isFinite(parsed)) return parsed;
    }
    return null;
  }

  /**
   * Phase 3 decision for one Gamma fixture. The canonical registry must say
   * kind=match and carry a fresh provider status of running; the schedule is
   * only an additional safety check, never proof of live.
   */
  private liveEventDecision(event: GammaEvent, now: Date): CanonicalLiveStatusDecision {
    const gate = this.liveStatusGate;
    if (!gate) {
      return {
        canonicalEventId: null,
        kind: null,
        status: null,
        statusSource: null,
        statusUpdatedAt: null,
        scheduledStartAt: null,
        providerSourced: false,
        fresh: false,
        live: false,
        reason: 'Event status live gate is unavailable.',
      };
    }

    const decision = gate.resolve(normalizeGammaGameId(event.gameId), event.id, now);
    if (!decision.live) return decision;

    const start = this.eventStartMs(event);
    if (start !== null && start > now.getTime()) {
      return {
        ...decision,
        live: false,
        reason: 'Gamma scheduled start is still in the future; the fixture is not live.',
      };
    }
    return decision;
  }

  private marketAllowedForLive(
    market: GammaMarket,
    event: GammaEvent,
    now: Date,
    gated: boolean,
  ): boolean {
    if (!gated) return this.marketIsLive(market, event, now);
    if (market.closed || market.active === false || market.acceptingOrders === false) return false;
    const start = Date.parse(
      market.gameStartTime ??
        market.startDateIso ??
        market.startDate ??
        event.gameStartTime ??
        event.startDate ??
        '',
    );
    // The canonical provider status is authoritative for a delayed match; the
    // Gamma end date must not cut it off. Only a future start is a safety veto.
    return !Number.isFinite(start) || start <= now.getTime();
  }

  private marketIsLive(market: GammaMarket, event: GammaEvent, now: Date): boolean {
    if (market.closed || market.active === false || market.acceptingOrders === false) return false;
    const start = Date.parse(
      market.gameStartTime ?? market.startDateIso ?? market.startDate ?? event.startDate ?? '',
    );
    if (!Number.isFinite(start) || start > now.getTime()) return false;
    const end = Date.parse(market.endDateIso ?? market.endDate ?? '');
    return !Number.isFinite(end) || end > now.getTime();
  }

  private eventIsLive(event: GammaEvent, now: Date): boolean {
    return (event.markets ?? []).some((market) => this.marketIsLive(market, event, now));
  }

  /**
   * Fetch the Gamma catalogue.
   *
   * With POLYMARKET_GAMMA_FILTER off this is exactly the previous unbounded
   * request. With it on, the historical backlog is cut off and the prematch
   * slice is cached. A filtered failure falls back to the previous request, so
   * a Gamma parameter change can never empty the book silently.
   */
  private async fetchEvents(liveOnly = false, now = new Date()): Promise<GammaEvent[]> {
    if (!this.gammaFilter) {
      return this.collectGammaPages(this.unfilteredGammaPasses(liveOnly));
    }

    /*
     * The live worker already owns a 5-second cache; its catalogue must never
     * be served from the slower prematch cache. Conversely, a live-only read
     * must not overwrite the prematch cache with a partial sports catalogue.
     */
    const cacheable = !liveOnly;
    if (cacheable && this.filteredCache) {
      const age = now.getTime() - this.filteredCache.at;
      if (age >= 0 && age < this.gammaFilterCacheMs) {
        return this.filteredCache.events;
      }
    }

    let events: GammaEvent[];
    try {
      events = await this.collectGammaPages(this.filteredGammaPasses(liveOnly, now));
    } catch (error) {
      log.warn('polymarket', 'Gamma date-filtered catalogue failed; using unfiltered fallback', {
        error: error instanceof Error ? error.message : String(error),
        startTimeLookbackMs: this.gammaLookbackMs(),
      });
      events = await this.collectGammaPages(this.unfilteredGammaPasses(liveOnly));
    }

    /*
     * Never cache an empty catalogue: an empty filtered page is cheap to
     * repeat, while caching it would hide a new fixture for a full TTL.
     */
    if (cacheable && events.length > 0) {
      this.filteredCache = { at: now.getTime(), events };
    }
    return events;
  }

  private gammaLookbackMs(): number {
    return this.esportsScope
      ? GAMMA_FILTER_LOOKBACK_MS
      : GAMMA_FILTER_LOOKBACK_ALL_SPORTS_MS;
  }

  /** The original request, byte-for-byte: no date bounds, newest first. */
  private unfilteredGammaPasses(liveOnly: boolean): GammaPass[] {
    return [
      {
        pages: liveOnly ? 0 : this.sportsPages,
        url: (page) =>
          `${GAMMA_BASE}/events?closed=false&tag_slug=sports&order=startDate&ascending=false` +
          `&limit=100&offset=${page * 100}`,
      },
      {
        pages: this.esportsPages,
        url: (page) =>
          `${GAMMA_BASE}/events?closed=false&tag_id=${ESPORTS_TAG_ID}&order=startDate&ascending=false` +
          `&limit=100&offset=${page * 100}`,
      },
    ];
  }

  /**
   * Time-bounded request. Ascending `startTime` is deliberate: the first page
   * is the live/nearest slice, so a page cap can only drop the far end of the
   * future catalogue, never a match that is already running.
   */
  private filteredGammaPasses(liveOnly: boolean, now: Date): GammaPass[] {
    const min = new Date(now.getTime() - this.gammaLookbackMs()).toISOString();
    const url = (tag: { slug: string } | { id: number }, page: number): string => {
      const params = new URLSearchParams({
        closed: 'false',
        ...('slug' in tag ? { tag_slug: tag.slug } : { tag_id: String(tag.id) }),
        order: 'startTime',
        ascending: 'true',
        limit: '100',
        offset: String(page * 100),
        start_time_min: min,
      });
      return `${GAMMA_BASE}/events?${params.toString()}`;
    };
    return [
      {
        pages: liveOnly ? 0 : this.sportsPages,
        url: (page) => url({ slug: 'sports' }, page),
      },
      {
        pages: this.esportsPages,
        url: (page) => url({ id: ESPORTS_TAG_ID }, page),
      },
    ];
  }

  private async collectGammaPages(passes: readonly GammaPass[]): Promise<GammaEvent[]> {
    const byId = new Map<string, GammaEvent>();

    const add = (batch: unknown): number => {
      if (!Array.isArray(batch)) return 0;
      let added = 0;
      for (const ev of batch as GammaEvent[]) {
        if (!ev || typeof ev.id !== 'string' || byId.has(ev.id)) continue;
        byId.set(ev.id, ev);
        added += 1;
      }
      return added;
    };

    for (const pass of passes) {
      for (let page = 0; page < pass.pages; page += 1) {
        let batch: GammaEvent[];
        try {
          batch = await fetchJson<GammaEvent[]>(pass.url(page), { source: 'polymarket' });
        } catch (err) {
          if (page > 0) break;
          throw err;
        }
        const added = add(batch);
        if (!Array.isArray(batch) || batch.length < 100 || added === 0) break;
        await this.pause();
      }
    }

    return [...byId.values()];
  }

  private async pause(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, config.http.politenessDelayMs));
  }

  /**
   * Fetch order books, preferring the live WS cache and falling back to the
   * batch HTTP endpoint only for tokens the feed cannot currently serve.
   *
   * The full WS ladder is returned unchanged; the same `askLadder()` below
   * applies the same 25-level cap and `askDepthCapped` semantics as HTTP, so a
   * feed-backed quote and an HTTP-backed quote are indistinguishable to the
   * engine.
   */
  private async fetchBooks(tokenIds: string[]): Promise<ClobBook[]> {
    const unique = [...new Set(tokenIds.filter(Boolean))];
    if (unique.length === 0) return [];

    const out: ClobBook[] = [];
    const missing: string[] = [];
    const feed = this.options.bookFeed;
    if (feed) {
      /*
       * Keep the live worker's single socket subscribed to exactly what this
       * cycle wants. `setAssets` is a no-op when the set did not change.
       */
      feed.setAssets(unique);
      const fresh = feed.getFreshBooks(unique);
      const freshIds = new Set(fresh.map((book) => book.asset_id));
      out.push(...fresh);
      for (const tokenId of unique) {
        if (!freshIds.has(tokenId)) missing.push(tokenId);
      }
    } else {
      missing.push(...unique);
    }

    for (let i = 0; i < missing.length; i += this.bookBatchSize) {
      const chunk = missing.slice(i, i + this.bookBatchSize);
      out.push(...(await this.postBooks(chunk)));
    }
    return out;
  }

  private async postBooks(tokenIds: string[]): Promise<ClobBook[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    try {
      const res = await fetchWithProxy(`${CLOB_BASE}/books`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': config.http.userAgent,
        },
        body: JSON.stringify(tokenIds.map((token_id) => ({ token_id }))),
      }, 'polymarket');
      if (!res.ok) {
        throw new HttpError(`HTTP ${res.status} from CLOB /books`, res.status, `${CLOB_BASE}/books`);
      }
      const data = (await res.json()) as ClobBook[];
      return Array.isArray(data) ? data : [];
    } finally {
      clearTimeout(timer);
    }
  }

  async checkConnection(now: Date): Promise<SourceHealth> {
    const started = Date.now();
    try {
      await fetchJson<GammaEvent[]>(`${GAMMA_BASE}/events?limit=1&closed=false`, {
        source: 'polymarket',
      });
      return {
        sourceId: this.id,
        displayName: this.displayName,
        kind: this.kind,
        status: 'connected',
        statusReason: 'Official Gamma API reachable.',
        officiallyConnected: true,
        lastFetchAt: now.toISOString(),
        lastSuccessAt: now.toISOString(),
        latencyMs: Date.now() - started,
        quotesLastRun: 0,
        errorCount: 0,
        lastError: null,
        isDemo: false,
        baseUrl: this.baseUrl,
        docsUrl: this.docsUrl,
      };
    } catch (err) {
      return {
        sourceId: this.id,
        displayName: this.displayName,
        kind: this.kind,
        status: 'degraded',
        statusReason: `Official endpoint unreachable: ${err instanceof Error ? err.message : 'unknown'}`,
        officiallyConnected: false,
        lastFetchAt: now.toISOString(),
        lastSuccessAt: null,
        latencyMs: Date.now() - started,
        quotesLastRun: 0,
        errorCount: 1,
        lastError: err instanceof Error ? err.message : 'unknown',
        isDemo: false,
        baseUrl: this.baseUrl,
        docsUrl: this.docsUrl,
      };
    }
  }
}
