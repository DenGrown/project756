import type { RawQuote, SourceHealth, SourceId } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { canonicalSport, inferEsportsGame } from '../normalization/sports.js';
import { delay, fetchWithProxy, proxyUrlFor } from './http.js';
import { log } from '../monitoring/logger.js';
import { get as httpsGet } from 'node:https';

/**
 * Melbet — cyber-sport (esports) line/live JSON.
 *
 * Verified against the site's own endpoints on 08.11.2026:
 *
 *   GET /cyber-api/mainfeedline/web/cyber/v3/leftmenu/real
 *   GET /cyber-api/mainfeedline/web/cyber/v3/gamesBySportByChamp/real?subSport=46
 *   GET /cyber-api/mainfeedlive/web/cyber/v3/leftmenu/real
 *   GET /cyber-api/mainfeedlive/web/cyber/v3/gamesBySportByChamp/real?subSport=46
 *
 * These are the same requests the Melbet esports page makes; they answer plain
 * HTTP with no cookie, token or browser. `gr=2258` is the cyber-sport group,
 * `subSport` is the discipline (46 = CS 2, 1 = Dota 2, 2 = LoL, ...).
 *
 * The payload groups markets by `groupId`; group 1 is the match winner:
 * type 1 = participant 1, type 2 = draw (absent in every current esports
 * discipline), type 3 = participant 2. `cf` is decimal odds. Every other
 * group is a handicap/total/prop and must never become a moneyline.
 *
 * Event deep links are built from the cypher routes the pages use:
 *   line: /en/esports/real/<discipline>/<ligaId>-<ligaSlug>/line/<constId>-<teams>
 *   live: /en/esports/real/<discipline>/<ligaId>-<ligaSlug>/live/<gameId>-<teams>
 * The line book addresses the *constId*; the live book addresses the game id.
 * `startTs` is a UTC epoch in seconds in both feeds.
 */

const API =
  process.env.MELBET_API_BASE?.trim().replace(/\/+$/, '')
  || 'https://melbet.org/cyber-api';
const PAGE = new URL(API).origin;
/**
 * Event links must use the .ru storefront. The .com host is used only for the
 * existing API/transport headers and must not leak into a clickable link.
 */
const LINK_PAGE = 'https://melbet.ru';
const LINE_PAGE = `${LINK_PAGE}/en/line/esports`;
const LIVE_PAGE = `${LINK_PAGE}/en/live/esports`;
const ESPORTS_SPORT_ID = 40;
const GROUP_ID = 2258;
const FEED_LINE = 'mainfeedline';
const FEED_LIVE = 'mainfeedlive';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const HEADERS: Record<string, string> = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  origin: PAGE,
  referer: `${PAGE}/`,
  'user-agent': UA,
};

/**
 * The shared `SourceId` union is an integration file that does not list melbet
 * yet. The runtime id is exactly `melbet`; the cast keeps this adapter
 * self-contained until the registry patch adds it to the domain union.
 */
const MELBET_SOURCE_ID = 'melbet' as unknown as SourceId;

/** Line discovery is stable for minutes; live disciplines change far faster. */
const LINE_DISCOVERY_TTL_MS = 5 * 60_000;
/** The live left menu is expensive/rate-limited; its ids change rarely. */
const LIVE_DISCOVERY_TTL_MS = 2 * 60_000;
const EMPTY_DISCOVERY_TTL_MS = 5_000;
const STALE_DISCOVERY_FALLBACK_MS = 5 * 60_000;
/**
 * Live discipline ids change rarely, and the games endpoint is always fetched
 * fresh. A stale menu therefore only supplies ids, never prices; keeping it for
 * longer than the prematch fallback avoids losing the whole live book when the
 * left menu alone is unavailable.
 */
const LIVE_STALE_DISCOVERY_FALLBACK_MS = 30 * 60_000;
const GAMES_CONCURRENCY = 4;
const MIN_ATTEMPT_MS = 100;
/**
 * Melbet's edge occasionally takes ~20 s to complete a TCP/TLS handshake and
 * resets the connection just before that. The long budget is still useful for
 * prematch, where a complete line matters more than a few seconds of latency.
 *
 * Live is the opposite: a stale snapshot is worse than a partial one. Live
 * requests therefore use a short direct budget, a short proxy budget, no extra
 * direct retries, and a per-cycle deadline. A dead route can no longer hold the
 * whole live cycle for tens of seconds; disciplines that did answer are still
 * published.
 */
function envInt(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number(process.env[name]);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

const liveDirectTimeoutMs = (): number =>
  envInt('MELBET_LIVE_TIMEOUT_MS', 4_000, 500, 15_000);
/** Proxy connect+response is slow on blocked direct routes; do not abort it early. */
const liveProxyTimeoutMs = (): number =>
  envInt('MELBET_LIVE_PROXY_TIMEOUT_MS', 8_000, 500, 20_000);
/** The live left menu can take ~5 s through the proxy. */
const liveDiscoveryBudgetMs = (): number =>
  envInt('MELBET_LIVE_DISCOVERY_BUDGET_MS', 12_000, 500, 30_000);
const liveCycleBudgetMs = (): number =>
  envInt('MELBET_LIVE_CYCLE_BUDGET_MS', 25_000, 1_000, 60_000);
const lineDirectTimeoutMs = (): number =>
  envInt('MELBET_DIRECT_TIMEOUT_MS', 32_000, 15_000, 120_000);
const lineProxyTimeoutMs = (): number =>
  envInt('MELBET_PROXY_TIMEOUT_MS', 8_000, 1_500, 30_000);
const proxyFailureLimit = (): number =>
  envInt('MELBET_PROXY_FAILURE_LIMIT', 5, 1, 10);
/** Two minutes: a dead tunnel is skipped, but a recovered one is retried soon. */
const proxyCooldownMs = (): number =>
  envInt('MELBET_PROXY_COOLDOWN_MS', 120_000, 30_000, 600_000);
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/**
 * Live book only needs the disciplines the product actually trades. Melbet's
 * left menu is not ordered by importance and also carries niche titles; polling
 * every one adds latency without adding actionable matches. Defaults are the
 * canonical majors that have stable canonical slugs in this codebase:
 * 46 = CS 2, 1 = Dota 2, 2 = League of Legends.
 *
 * `MELBET_LIVE_SUBSPORTS` overrides the list with comma-separated subSport ids;
 * `*` or `all` restores the old "poll every discovered discipline" behaviour.
 * Valorant has no stable id in this feed yet, so add it explicitly once the
 * live left menu starts advertising it.
 */
export const MELBET_DEFAULT_LIVE_SUBSPORTS: readonly number[] = [46, 1, 2];
const DEFAULT_LIVE_SUBSPORTS: ReadonlySet<number> = new Set(MELBET_DEFAULT_LIVE_SUBSPORTS);

export function parseMelbetLiveSubSportAllowlist(
  raw: string | undefined,
): ReadonlySet<number> | null {
  if (raw === undefined || raw.trim() === '') return DEFAULT_LIVE_SUBSPORTS;
  const trimmed = raw.trim();
  if (trimmed === '*' || trimmed.toLowerCase() === 'all') return null;
  const ids = new Set<number>();
  for (const part of trimmed.split(',')) {
    const id = Number(part.trim());
    if (Number.isInteger(id) && id > 0) ids.add(id);
  }
  // A typo must not silently disable the live book.
  return ids.size > 0 ? ids : DEFAULT_LIVE_SUBSPORTS;
}

export function filterMelbetLiveSubSports(
  items: readonly MelbetSubSport[],
  allowlist: ReadonlySet<number> | null,
): MelbetSubSport[] {
  if (allowlist === null) return [...items];
  return items.filter((item) => allowlist.has(item.subSportId));
}

function liveSubSportAllowlist(): ReadonlySet<number> | null {
  return parseMelbetLiveSubSportAllowlist(process.env.MELBET_LIVE_SUBSPORTS);
}

type Feed = 'line' | 'live';

const feedPath = (feed: Feed): string => (feed === 'live' ? FEED_LIVE : FEED_LINE);

export interface MelbetSubSport {
  subSportId: number;
  sportId: number;
  champsCount: number;
  sportCategoryName: string;
}

export interface MelbetLiga {
  id?: number;
  name?: string;
  globalChampId?: number;
}

export interface MelbetOpponent {
  fullName?: string;
  countryId?: number;
  opps?: Array<{ id?: number; name?: string; image?: string }>;
}

export interface MelbetOutcome {
  type?: number;
  cf?: number | string;
  cfView?: string;
  blocked?: boolean;
  parameter?: number;
  isCenter?: boolean;
  eventParams?: { params?: string[] };
}

export interface MelbetEventGroup {
  groupId?: number;
  shortGroupId?: number;
  /** Each bucket is normally an array of one outcome; accept a bare object too. */
  events?: Array<MelbetOutcome[] | MelbetOutcome>;
}

export interface MelbetGame {
  id?: number;
  constId?: number;
  mainGameId?: number;
  mainConstId?: number;
  num?: number;
  kind?: number;
  startTs?: number;
  updateTs?: number;
  gameTypeName?: string;
  periodName?: string;
  opponent1?: MelbetOpponent;
  opponent2?: MelbetOpponent;
  matchInfoObj?: { tournamentStage?: string; matchFormat?: string };
  eventGroups?: MelbetEventGroup[];
  subGamesForMainGame?: Array<{ eventGroups?: MelbetEventGroup[] }>;
}

export interface MelbetChamp {
  liga?: MelbetLiga;
  gamesCount?: number;
  games?: MelbetGame[];
}

export interface MelbetGamesPayload {
  sport?: { id?: number; name?: string };
  subSport?: { id?: number; name?: string };
  champs?: MelbetChamp[];
}

export interface MelbetGameContext {
  subSportId: number;
  subSportName: string;
  subSportSlug: string;
  champId: number;
  champName: string;
  live: boolean;
}

/** Site route slug. Dots/apostrophes are removed; other runs become hyphens. */
export function melbetSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[.'’`]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+$/g, '');
}

/** The playable discipline key used across the engine (cs2, dota-2, lol, ...). */
export function melbetEsportsGame(
  subSportName: string,
  ...context: unknown[]
): string | null {
  const name = subSportName.trim().toLowerCase();
  if (!name) return null;
  if (/^(?:cs[:\s-]*2|csgo|counter[-_\s]?strike(?:\s*2)?)$/.test(name)) return 'cs2';
  if (/^dota[:\s-]*2$/.test(name)) return 'dota-2';
  if (/^(?:lol|league of legends)$/.test(name)) return 'lol';
  if (/^valorant$/.test(name)) return 'valorant';
  // Remaining disciplines (Rainbow Six, Call of Duty, Standoff 2, ...) are
  // still esports but have no dedicated canonical game slug yet.
  return inferEsportsGame(subSportName, ...context) ?? 'other';
}

function isoFromEpochSeconds(value: unknown): string | null {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function teamName(opponent: MelbetOpponent | undefined): string | null {
  const name = opponent?.fullName?.trim();
  if (!name) return null;
  if (/^(?:tbd|tba|undefined|null|home|away|team\s*[12])$/i.test(name)) return null;
  return name;
}

function outcomePrice(outcome: MelbetOutcome): number | null {
  const price = Number(outcome.cf);
  return Number.isFinite(price) && price > 1 ? price : null;
}

function roleForType(type: number | undefined): 'home' | 'draw' | 'away' | null {
  if (type === 1) return 'home';
  if (type === 2) return 'draw';
  if (type === 3) return 'away';
  return null;
}

/** Group 1 only: explicit type mapping, so the array position never matters. */
export function melbetWinnerOutcomes(
  game: MelbetGame,
): Partial<Record<'home' | 'draw' | 'away', number>> {
  const group = (game.eventGroups ?? []).find((entry) => Number(entry.groupId) === 1);
  if (!group) return {};

  const prices: Partial<Record<'home' | 'draw' | 'away', number>> = {};
  let drawSeen = false;

  for (const bucket of group.events ?? []) {
    const outcomes = Array.isArray(bucket) ? bucket : [bucket];
    for (const outcome of outcomes) {
      if (!outcome || typeof outcome !== 'object') continue;
      const role = roleForType(Number(outcome.type));
      if (!role) continue;
      if (role === 'draw') drawSeen = true;
      // A blocked side is a suspended market. Do not use its stale price and do
      // not silently turn a three-way winner into a two-way one.
      if (outcome.blocked === true || Number(outcome.blocked) === 1) continue;
      // Group 1 is the bare winner market; a parameter belongs to a line market.
      if (outcome.parameter !== undefined && outcome.parameter !== null) continue;
      const price = outcomePrice(outcome);
      if (price === null) continue;
      const previous = prices[role];
      // Duplicate types are malformed data; take the better price but keep the
      // explicit role assignment rather than reordering participants.
      if (previous === undefined || price > previous) prices[role] = price;
    }
  }

  // If the feed declared a draw but suspended/invalidated it, the event is not
  // a valid two-way market; emitting home+away would change settlement rules.
  if (drawSeen && prices.draw === undefined) return {};
  return prices;
}

/**
 * Canonical Melbet event URL. The line route uses `constId`, the live route
 * uses the game `id`; both include the championship id and the discipline slug.
 */
export function melbetEventUrl(game: MelbetGame, context: MelbetGameContext): string | null {
  const home = teamName(game.opponent1);
  const away = teamName(game.opponent2);
  if (!home || !away) return null;
  if (!Number.isFinite(context.champId) || context.champId <= 0) return null;

  const routeId = context.live ? Number(game.id) : Number(game.constId ?? game.id);
  if (!Number.isFinite(routeId) || routeId <= 0) return null;

  const discipline = context.subSportSlug;
  const championship = `${context.champId}-${melbetSlug(context.champName)}`;
  const feed = context.live ? 'live' : 'line';
  const event = `${routeId}-${melbetSlug(`${home} - ${away}`)}`;
  return `${LINK_PAGE}/en/esports/real/${discipline}/${championship}/${feed}/${event}`;
}

/** One Melbet match -> role-tagged group-1 quotes. */
export function melbetGameToQuotes(
  game: MelbetGame,
  context: MelbetGameContext,
  now: Date,
): RawQuote[] {
  const home = teamName(game.opponent1);
  const away = teamName(game.opponent2);
  if (!home || !away) return [];

  const startTime = isoFromEpochSeconds(game.startTs);
  if (!startTime) return [];

  const startsAt = Date.parse(startTime);
  /*
   * Prematch must only contain future fixtures. Live fixtures have necessarily
   * already started, so the same gate would erase the whole live book; live
   * freshness is handled by the live worker/snapshot layer instead.
   */
  if (!context.live && startsAt <= now.getTime()) return [];

  const sport = canonicalSport('Esports');
  if (sport !== 'esports') return [];

  const prices = melbetWinnerOutcomes(game);
  if (prices.home === undefined || prices.away === undefined) return [];

  const declared: Array<'home' | 'draw' | 'away'> =
    prices.draw !== undefined ? ['home', 'draw', 'away'] : ['home', 'away'];

  const externalId = Number(game.id);
  if (!Number.isFinite(externalId) || externalId <= 0) return [];

  const eventUrl = melbetEventUrl(game, context);
  if (!eventUrl) return [];

  const externalEventId = `${MELBET_SOURCE_ID}_${externalId}`;
  const externalMarketId = `${externalEventId}:1x2`;
  const title = `${home} - ${away}`;
  const observedAt = now.toISOString();
  const sourceUpdatedAt = isoFromEpochSeconds(game.updateTs);
  const esportsGame = melbetEsportsGame(
    context.subSportName,
    context.champName,
    title,
  );

  return declared.map((role) => {
    const price = role === 'home' ? prices.home! : role === 'draw' ? prices.draw! : prices.away!;
    return {
      sourceId: MELBET_SOURCE_ID,
      externalEventId,
      externalMarketId,
      externalOutcomeId: `${externalMarketId}:${role}`,
      rawEventTitle: title,
      rawMarketTitle: 'Match Winner (1X2)',
      rawOutcomeLabel: role === 'home' ? 'Home' : role === 'draw' ? 'Draw' : 'Away',
      rawValue: price,
      oddsType: 'decimal',
      side: role === 'away' ? 'no' : 'yes',
      currency: 'RUB',
      commissionRate: 0,
      priceSide: 'ask',
      marketStatus: 'open',
      ...(sourceUpdatedAt ? { sourceUpdatedAt } : {}),
      eventUrl,
      metadata: {
        sport,
        league: context.champName || null,
        startTime,
        outcomes: declared,
        /*
         * Explicit role/team metadata: the matcher must never infer home/away
         * from odds order or from whoever happens to be the favourite.
         */
        role,
        homeTeam: home,
        awayTeam: away,
        participants: [home, away],
        competitorName: role === 'draw' ? null : role === 'home' ? home : away,
        esportsGame,
        melbetSubSportId: context.subSportId,
        melbetSubSport: context.subSportName,
        melbetChampId: context.champId,
        melbetGameId: game.id ?? null,
        melbetConstId: game.constId ?? null,
        observedAt,
        linkParts: {
          feed: context.live ? 'live' : 'line',
          subSportSlug: context.subSportSlug,
          champId: context.champId,
          champSlug: melbetSlug(context.champName),
          routeId: context.live ? game.id : (game.constId ?? game.id),
          homeSlug: melbetSlug(home),
          awaySlug: melbetSlug(away),
        },
        ...(context.live ? { isLive: true } : {}),
        scraped: true,
      },
    } satisfies RawQuote;
  });
}

/**
 * Parse one `gamesBySportByChamp` payload. Pure: the network and the market
 * semantics are tested separately. Non-esports / malformed payloads yield [].
 */
export function parseMelbetGamesPayload(
  payload: MelbetGamesPayload | null | undefined,
  now: Date,
  opts: { live?: boolean } = {},
): RawQuote[] {
  if (!payload || typeof payload !== 'object') return [];
  if (canonicalSport(payload.sport?.name) !== 'esports') return [];

  const subSportName = payload.subSport?.name?.trim() ?? '';
  const subSportId = Number(payload.subSport?.id);
  if (!subSportName || !Number.isFinite(subSportId) || subSportId <= 0) return [];

  const subSportSlug = melbetSlug(subSportName);
  if (!subSportSlug) return [];

  const live = opts.live === true;
  const quotes: RawQuote[] = [];
  const seen = new Set<string>();

  for (const champ of payload.champs ?? []) {
    const champId = Number(champ.liga?.id);
    const champName = champ.liga?.name?.trim() ?? '';
    if (!Number.isFinite(champId) || champId <= 0 || !champName) continue;

    const context: MelbetGameContext = {
      subSportId,
      subSportName,
      subSportSlug,
      champId,
      champName,
      live,
    };

    for (const game of champ.games ?? []) {
      for (const quote of melbetGameToQuotes(game, context, now)) {
        if (seen.has(quote.externalOutcomeId)) continue;
        seen.add(quote.externalOutcomeId);
        quotes.push(quote);
      }
    }
  }

  return quotes;
}

/** Parse the left-menu array, keeping only the esports discovery rows. */
export function parseMelbetLeftMenu(payload: unknown): MelbetSubSport[] {
  if (!Array.isArray(payload)) return [];
  const seen = new Set<number>();
  const out: MelbetSubSport[] = [];

  for (const raw of payload) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    const subSportId = Number(row.subSportId);
    const sportId = Number(row.sportId);
    const category = typeof row.sportCategoryName === 'string' ? row.sportCategoryName : '';
    if (!Number.isFinite(subSportId) || subSportId <= 0 || seen.has(subSportId)) continue;
    if (sportId !== ESPORTS_SPORT_ID && category.trim().toLowerCase() !== 'esports') continue;

    const champsCount = Number(row.champsCount);
    if (Number.isFinite(champsCount) && champsCount <= 0) continue;

    seen.add(subSportId);
    out.push({
      subSportId,
      sportId: Number.isFinite(sportId) ? sportId : ESPORTS_SPORT_ID,
      champsCount: Number.isFinite(champsCount) ? champsCount : 0,
      sportCategoryName: category,
    });
  }

  return out;
}

interface DiscoveryCacheEntry {
  at: number;
  items: MelbetSubSport[];
}

export interface JsonResult {
  status: number;
  data: unknown;
}

export type MelbetDirectJson = (
  url: string,
  label: string,
  timeoutMs: number,
) => Promise<JsonResult>;

function httpsJson(url: string, label: string, timeoutMs: number): Promise<JsonResult> {
  return new Promise((resolve, reject) => {
    const request = httpsGet(url, {
      headers: HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
      timeout: timeoutMs,
    }, (response) => {
      const status = response.statusCode ?? 0;
      if (status === 204) {
        response.resume();
        resolve({ status, data: null });
        return;
      }
      if (status < 200 || status >= 300) {
        response.resume();
        reject(new MelbetHttpError(status, label, parseRetryAfter(response.headers['retry-after'])));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      response.on('data', (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          settled = true;
          request.destroy(new Error(`Melbet ${label} response exceeds ${MAX_RESPONSE_BYTES} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (settled) return;
        settled = true;
        try {
          resolve({ status, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown });
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      response.on('error', (error) => {
        if (!settled) reject(error);
      });
    });
    request.on('timeout', () => {
      request.destroy(new Error(`Melbet ${label} timed out after ${timeoutMs}ms`));
    });
    request.on('error', (error) => reject(error));
  });
}

let directJson: MelbetDirectJson = httpsJson;

/** Test seam: production always uses `node:https`; pass null to restore it. */
export function setMelbetDirectJsonForTests(impl: MelbetDirectJson | null): void {
  directJson = impl ?? httpsJson;
}

const discoveryCache = new Map<Feed, DiscoveryCacheEntry>();
const discoveryInFlight = new Map<Feed, Promise<MelbetSubSport[]>>();
let proxyFailures = 0;
let proxyCooldownUntil = 0;
let proxyFallbackLoggedAt = 0;

/** Drop discovery caches (tests, tools, or a manual configuration change). */
export function resetMelbetCaches(): void {
  discoveryCache.clear();
  discoveryInFlight.clear();
  proxyFailures = 0;
  proxyCooldownUntil = 0;
  proxyFallbackLoggedAt = 0;
  directJson = httpsJson;
}

function leftMenuUrl(feed: Feed): string {
  return `${API}/${feedPath(feed)}/web/cyber/v3/leftmenu/real` +
    `?fcountry=1&gr=${GROUP_ID}&lng=en&ref=8`;
}

function gamesUrl(feed: Feed, subSportId: number): string {
  return `${API}/${feedPath(feed)}/web/cyber/v3/gamesBySportByChamp/real` +
    `?cfView=3&fcountry=1&gr=${GROUP_ID}&lng=en&ref=8&subSport=${subSportId}`;
}

class MelbetHttpError extends Error {
  constructor(
    readonly status: number,
    label: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(`Melbet ${label} HTTP ${status}`);
    this.name = 'MelbetHttpError';
  }
}

function parseRetryAfter(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

function noteProxyFailure(error: unknown): void {
  proxyFailures += 1;
  const limit = proxyFailureLimit();
  const cooldown = proxyCooldownMs();
  if (proxyFailures >= limit) {
    proxyCooldownUntil = Date.now() + cooldown;
  }
  // One line per minute at most; the configured URL is never printed.
  if (Date.now() - proxyFallbackLoggedAt >= 60_000) {
    proxyFallbackLoggedAt = Date.now();
    log.warn('collector', 'melbet: proxy route failed, falling back to direct', {
      error: error instanceof Error ? error.message : String(error),
      failures: proxyFailures,
      cooldownMs: proxyFailures >= limit ? cooldown : 0,
    });
  }
}

function noteProxySuccess(): void {
  proxyFailures = 0;
  proxyCooldownUntil = 0;
}

interface RequestProfile {
  proxyTimeoutMs: number;
  directTimeoutMs: number;
  extraDirectAttempts: number;
}

/** Prematch still prefers a complete line; live is fail-fast. */
function requestProfile(feed: Feed): RequestProfile {
  if (feed === 'live') {
    return {
      proxyTimeoutMs: liveProxyTimeoutMs(),
      directTimeoutMs: liveDirectTimeoutMs(),
      extraDirectAttempts: 0,
    };
  }
  return {
    proxyTimeoutMs: lineProxyTimeoutMs(),
    directTimeoutMs: lineDirectTimeoutMs(),
    extraDirectAttempts: 1,
  };
}

/**
 * One JSON request. HTTP 204 is a first-class empty answer (the live feed uses
 * it when a discipline has no in-play events) and must not be parsed as JSON.
 *
 * When `SOURCE_PROXY_MELBET` is configured but the proxy times out, the request
 * falls back to the direct route once. Repeated proxy failures open a bounded
 * cooldown so the worker does not spend the whole budget on a dead tunnel every
 * cycle. The number of attempts is fixed per feed. `deadlineAt` caps the whole
 * chain: an attempt never receives more time than remains, and a route switch
 * is skipped when the budget is exhausted.
 */
async function requestJson(
  url: string,
  label: string,
  profile: RequestProfile,
  deadlineAt = Number.POSITIVE_INFINITY,
): Promise<JsonResult> {
  const proxyConfigured = proxyUrlFor(url, 'melbet') !== null;
  const proxyAllowed = proxyConfigured && Date.now() >= proxyCooldownUntil;
  const attempts: Array<{ proxy: boolean; timeoutMs: number }> = [];
  if (proxyAllowed) {
    attempts.push({ proxy: true, timeoutMs: profile.proxyTimeoutMs });
  }
  attempts.push({ proxy: false, timeoutMs: profile.directTimeoutMs });
  for (let index = 0; index < profile.extraDirectAttempts; index += 1) {
    attempts.push({ proxy: false, timeoutMs: profile.directTimeoutMs });
  }

  let lastError: unknown = null;
  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index]!;
    const remaining = deadlineAt - Date.now();
    if (remaining < MIN_ATTEMPT_MS) break;
    const timeoutMs = Math.min(attempt.timeoutMs, remaining);
    const hasNext = index + 1 < attempts.length;
    try {
      let result: JsonResult;
      if (attempt.proxy) {
        const response = await fetchWithProxy(
          url,
          { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) },
          'melbet',
        );
        if (response.status === 204) {
          result = { status: 204, data: null };
        } else if (!response.ok) {
          throw new MelbetHttpError(
            response.status,
            label,
            parseRetryAfter(response.headers.get('retry-after')),
          );
        } else {
          result = { status: response.status, data: (await response.json()) as unknown };
        }
        noteProxySuccess();
      } else {
        result = await directJson(url, label, timeoutMs);
      }
      return result;
    } catch (error) {
      lastError = error;
      if (attempt.proxy) noteProxyFailure(error);

      if (error instanceof MelbetHttpError) {
        // A rate limit is respected as a stop signal: no route switch and no
        // retry storm. The worker tries again on its next scheduled cycle.
        if (error.status === 429) throw error;
        // 5xx is transient; proxy auth/geo rejections can also be retried
        // directly. Other 4xx answers are definitive and must not be retried.
        if (error.status >= 500 && hasNext) {
          await delay(Math.min(300, Math.max(0, deadlineAt - Date.now())));
          continue;
        }
        if (attempt.proxy && (error.status === 403 || error.status === 451) && hasNext) {
          continue;
        }
        throw error;
      }

      // Network timeout / malformed body: use the next planned route if the
      // cycle budget still has room for it.
      if (hasNext) {
        await delay(Math.min(100, Math.max(0, deadlineAt - Date.now())));
        continue;
      }
    }
  }

  if (lastError instanceof Error) throw lastError;
  throw new Error(`Melbet ${label}: request budget exhausted`);
}

/**
 * Discover disciplines from the left menu. A previously successful list is
 * reused briefly (and as a limited fallback if discovery fails); the game
 * book itself is always fetched fresh.
 */
async function discoverSubSports(
  feed: Feed,
  force = false,
  deadlineAt = Number.POSITIVE_INFINITY,
): Promise<MelbetSubSport[]> {
  const now = Date.now();
  const cached = discoveryCache.get(feed);
  const ttl = feed === 'live' ? LIVE_DISCOVERY_TTL_MS : LINE_DISCOVERY_TTL_MS;

  if (!force) {
    if (cached) {
      const effectiveTtl = cached.items.length > 0 ? ttl : EMPTY_DISCOVERY_TTL_MS;
      if (now - cached.at < effectiveTtl) return cached.items;
    }
    const pending = discoveryInFlight.get(feed);
    if (pending) return pending;
  }

  const task = (async (): Promise<MelbetSubSport[]> => {
    try {
      const response = await requestJson(
        leftMenuUrl(feed),
        `${feed} leftmenu`,
        requestProfile(feed),
        deadlineAt,
      );
      if (response.status === 204) return [];
      const items = parseMelbetLeftMenu(response.data);
      discoveryCache.set(feed, { at: Date.now(), items });
      return items;
    } catch (error) {
      const fallbackMs = feed === 'live'
        ? LIVE_STALE_DISCOVERY_FALLBACK_MS
        : STALE_DISCOVERY_FALLBACK_MS;
      if (cached && Date.now() - cached.at < fallbackMs) {
        return cached.items;
      }
      throw error;
    }
  })();

  if (!force) discoveryInFlight.set(feed, task);
  try {
    return await task;
  } finally {
    if (discoveryInFlight.get(feed) === task) discoveryInFlight.delete(feed);
  }
}

async function fetchGamesPayload(
  feed: Feed,
  subSportId: number,
  deadlineAt = Number.POSITIVE_INFINITY,
): Promise<MelbetGamesPayload | null> {
  const response = await requestJson(
    gamesUrl(feed, subSportId),
    `${feed} subSport=${subSportId}`,
    requestProfile(feed),
    deadlineAt,
  );
  if (response.status === 204) return null;
  if (!response.data || typeof response.data !== 'object') return null;
  return response.data as MelbetGamesPayload;
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const out = new Array<R>(items.length);
  let next = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      out[index] = await fn(items[index]!, index);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () => worker()),
  );
  return out;
}

interface GamesRead {
  subSport: MelbetSubSport;
  payload: MelbetGamesPayload | null;
  answered: boolean;
  error: Error | null;
}

/**
 * Read the live book. Returns [] for a legitimately empty live slate (all
 * disciplines answered 204) and throws only when nothing answered at all, so
 * the live worker can distinguish "no games" from "source down".
 *
 * `MELBET_LIVE_CYCLE_BUDGET_MS` bounds the whole read. A request that is still
 * in flight when the deadline passes fails, but every discipline that already
 * answered is returned, so a hung route produces a partial snapshot instead of
 * stalling the worker. The live allowlist keeps the default poll to CS 2,
 * Dota 2 and LoL; `MELBET_LIVE_SUBSPORTS=*` restores the full menu.
 */
export async function fetchMelbetLiveQuotes(now: Date): Promise<RawQuote[]> {
  const cycleStartedAt = Date.now();
  const cycleDeadline = cycleStartedAt + liveCycleBudgetMs();
  // Discovery must not consume the whole odds cycle. A cached list is used
  // immediately; a cold discovery gets a smaller, separate budget.
  const discoveryDeadline = Math.min(
    cycleDeadline,
    cycleStartedAt + liveDiscoveryBudgetMs(),
  );
  const discovered = await discoverSubSports('live', false, discoveryDeadline);
  const subSports = filterMelbetLiveSubSports(discovered, liveSubSportAllowlist())
    .filter((subSport) => subSport.champsCount > 0);
  if (subSports.length === 0) return [];

  const reads = await mapLimit(subSports, GAMES_CONCURRENCY, async (subSport): Promise<GamesRead> => {
    try {
      const payload = await fetchGamesPayload('live', subSport.subSportId, cycleDeadline);
      return { subSport, payload, answered: true, error: null };
    } catch (error) {
      return {
        subSport,
        payload: null,
        answered: false,
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  });

  const answered = reads.filter((read) => read.answered);
  if (answered.length === 0) {
    const first = reads.find((read) => read.error)?.error;
    throw first ?? new Error('Melbet live: no discipline answered');
  }

  const quotes: RawQuote[] = [];
  const seen = new Set<string>();
  for (const read of answered) {
    if (!read.payload) continue;
    for (const quote of parseMelbetGamesPayload(read.payload, now, { live: true })) {
      if (seen.has(quote.externalOutcomeId)) continue;
      seen.add(quote.externalOutcomeId);
      quotes.push(quote);
    }
  }
  return quotes;
}

/** Long-lived prematch adapter: discovers the complete esports line. */
export class MelbetAdapter implements SourceAdapter {
  readonly id = MELBET_SOURCE_ID;
  readonly displayName = 'Melbet';
  readonly kind = 'bookmaker' as const;
  readonly officiallySupported = true;
  readonly accessNote =
    'Public Melbet cyber-sport JSON (/cyber-api/mainfeedline/...); the same requests the esports page makes, no cookie, token or browser required.';
  readonly docsUrl = null;
  readonly baseUrl = LINE_PAGE;
  readonly currency = 'RUB';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    const subSports = (await discoverSubSports('line'))
      .filter((subSport) => subSport.champsCount > 0);
    if (subSports.length === 0) {
      throw new Error('Melbet: the esports line left menu is empty.');
    }

    const reads = await mapLimit(subSports, GAMES_CONCURRENCY, async (subSport): Promise<GamesRead> => {
      try {
        const payload = await fetchGamesPayload('line', subSport.subSportId);
        return { subSport, payload, answered: true, error: null };
      } catch (error) {
        return {
          subSport,
          payload: null,
          answered: false,
          error: error instanceof Error ? error : new Error(String(error)),
        };
      }
    });

    const answered = reads.filter((read) => read.answered);
    if (answered.length === 0) {
      const first = reads.find((read) => read.error)?.error;
      throw first ?? new Error('Melbet: no esports line discipline answered.');
    }

    const quotes: RawQuote[] = [];
    const seen = new Set<string>();
    for (const read of answered) {
      if (!read.payload) continue;
      for (const quote of parseMelbetGamesPayload(read.payload, now, { live: false })) {
        if (seen.has(quote.externalOutcomeId)) continue;
        seen.add(quote.externalOutcomeId);
        quotes.push(quote);
      }
    }

    if (quotes.length === 0) {
      throw new Error('Melbet: no open prematch esports 1X2 quotes in the payload.');
    }
    return quotes;
  }

  async checkConnection(): Promise<SourceHealth> {
    const started = Date.now();
    let reason = 'Melbet line API answered.';
    let connected = false;

    try {
      const subSports = await discoverSubSports('line', true);
      if (subSports.length === 0) {
        reason = 'Melbet line left menu has no esports disciplines.';
      } else {
        const first = subSports.find((subSport) => subSport.champsCount > 0) ?? subSports[0]!;
        await fetchGamesPayload('line', first.subSportId);
        connected = true;
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
      connected = false;
    }

    const at = new Date().toISOString();
    return {
      sourceId: this.id,
      displayName: this.displayName,
      kind: this.kind,
      status: connected ? 'connected' : 'degraded',
      statusReason: reason,
      officiallyConnected: connected,
      lastFetchAt: at,
      lastSuccessAt: connected ? at : null,
      latencyMs: Date.now() - started,
      quotesLastRun: 0,
      errorCount: 0,
      lastError: connected ? null : reason,
      isDemo: false,
      baseUrl: this.baseUrl,
      docsUrl: this.docsUrl,
    };
  }
}

/** Kept for callers that only need the site URLs in diagnostics/UI. */
export { LINE_PAGE as MELBET_LINE_PAGE, LIVE_PAGE as MELBET_LIVE_PAGE };
