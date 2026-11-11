import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { canonicalSport, sportEnabled } from '../normalization/sports.js';
import { config } from '../config.js';
import { fetchWithProxy } from './http.js';

/**
 * PARI — Fonbet-family line API (`pb06e2-resources`), the same protocol Fonbet
 * itself uses. It answers plain HTTP with no cookie or token, and `lang=en`
 * returns English team names, which is what cross-venue matching needs.
 *
 *   GET https://line-….pb06e2-resources.ru/events/listBase?lang=en&scopeMarket=2300
 *
 * The payload (~15 MB) is a packet: `sports` (both root sports and tournament
 * "segments"), `events` and `customFactors` (per-event factor lists). The
 * full-time result is the factor triple
 *   921 = home, 922 = draw (absent in two-way sports), 923 = away.
 * Handicaps and totals carry a `p` parameter and are never a moneyline, so
 * only the bare 921/922/923 factors are read.
 *
 * Basketball does not publish that triple at all; it is skipped rather than
 * guessed from a factor with a line.
 */

const HOSTS = [
  'https://line-vk01-w.pb06e2-resources.ru',
  'https://line-lb51-w.pb06e2-resources.ru',
  'https://line-lb01-w.pb06e2-resources.com',
];
const PATH = '/events/listBase?lang=en&scopeMarket=2300';
const PAGE_URL = 'https://pari.ru/line';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const HEADERS: Record<string, string> = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  origin: 'https://pari.ru',
  referer: 'https://pari.ru/',
  'user-agent': UA,
};

/** Factors of the full-time 1X2, by role. */
export const PARI_FACTORS = { home: 921, draw: 922, away: 923 } as const;

export interface PariSport {
  id: number;
  parentId?: number;
  kind: string;
  name: string;
  /** Site route alias of the root sport, e.g. "am-football". */
  alias?: string;
}

export interface PariEvent {
  id: number;
  sportId: number;
  team1: string;
  team2: string;
  /** Unix seconds. */
  startTime: number;
  /** "line" (prematch) or "live". */
  place?: string;
}

export interface PariFactor {
  /** Event id. */
  e: number;
  factors?: Array<{ f: number; v: number; p?: number }>;
}

export interface PariPayload {
  sports?: PariSport[];
  events?: PariEvent[];
  customFactors?: PariFactor[];
  eventBlocks?: Array<{ eventId: number; state?: string }>;
}

/** Root sport of an event: segments point at a parent of kind "sport". */
export function rootSport(sports: Map<number, PariSport>, segmentId: number): PariSport | null {
  let node = sports.get(segmentId);
  for (let hop = 0; hop < 8 && node; hop += 1) {
    if (node.kind === 'sport') return node;
    node = node.parentId === undefined ? undefined : sports.get(node.parentId);
  }
  return null;
}

/** "Mix. Fights" is the only name canonicalSport cannot map on its own. */
export function pariSportSlug(name: string): string | null {
  if (/^mix\.?\s*fights?$/i.test(name.trim())) return 'mixed-martial-arts';
  return canonicalSport(name);
}

/** Placeholder team names in an unfinished cup bracket. */
const PLACEHOLDER_TEAM = /^(?:home|away|team\s*[12]|tbd|tba|player\s*[12]|участник\s*[12]|хозяева|гости)$/i;

/**
 * Player-prop comparison "events" use the player's name plus the club in
 * parentheses ("Jordan Love (Green Bay Packers)"); the real match uses the
 * club alone. Their tournament segments say "Rushing yards comparisons",
 * "Receiving yards comparisons", etc. Merging those with the match produced a
 * 39% fake arbitrage between two unrelated prop markets.
 */
const PROP_TEAM = /\([^)]*\)\s*$/;
const PROP_SEGMENT = /(?:comparison|player|prop|rushing|receiving|passing|yards|shots|goals|assists|corners|cards|fouls|tackles|saves)/i;

/**
 * Parse the packet into event rows with their 1X2 odds. Pure, so the shape is
 * pinned by tests without network access.
 */
export function parsePari(
  payload: PariPayload,
  now: Date,
): Array<{
  event: PariEvent;
  sport: string;
  league: string;
  sportAlias: string;
  categorySlug: string;
  roles: Partial<Record<'home' | 'draw' | 'away', number>>;
}> {
  const sports = new Map<number, PariSport>(
    (payload.sports ?? []).map((sport) => [sport.id, sport]),
  );
  const blocked = new Set(
    (payload.eventBlocks ?? [])
      .filter((block) => !block.state || block.state === 'blocked')
      .map((block) => block.eventId),
  );
  const factors = new Map<number, Map<number, number>>();
  for (const entry of payload.customFactors ?? []) {
    const map = new Map<number, number>();
    for (const factor of entry.factors ?? []) {
      if (Number.isFinite(factor.v)) map.set(factor.f, factor.v);
    }
    factors.set(entry.e, map);
  }

  const out: Array<{
    event: PariEvent;
    sport: string;
    league: string;
    sportAlias: string;
    categorySlug: string;
    roles: Partial<Record<'home' | 'draw' | 'away', number>>;
  }> = [];

  for (const event of payload.events ?? []) {
    if (event.place !== 'line') continue;
    if (blocked.has(event.id)) continue;
    if (!event.startTime || event.startTime * 1000 <= now.getTime()) continue;
    if (!event.team1 || !event.team2) continue;
    // A cup bracket with unknown teams ("Home - Away") is not a fixture; such
    // placeholders also merge with each other across books and fake a huge arb.
    if (PLACEHOLDER_TEAM.test(event.team1.trim()) || PLACEHOLDER_TEAM.test(event.team2.trim())) continue;

    const segment = sports.get(event.sportId);
    const root = rootSport(sports, event.sportId);
    if (!root) continue;
    const segmentName = segment?.name ?? '';
    if (PROP_TEAM.test(event.team1.trim()) || PROP_TEAM.test(event.team2.trim())) continue;
    if (PROP_SEGMENT.test(segmentName)) continue;
    const sport = pariSportSlug(root.name);
    if (!sport) continue;
    /*
     * PARI addresses an event as
     *   /sports/<sport-alias>/category/<normalised-sport>/<segment-id>/<event-id>
     * e.g. /sports/am-football/category/americanfootball/13178/69330219.
     * The segment id is the event.sportId (the tournament), not the root sport.
     */
    const categorySlug = root.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
    const sportAlias = (root.alias ?? '').trim() || categorySlug;

    const book = factors.get(event.id);
    if (!book) continue;
    const home = book.get(PARI_FACTORS.home);
    const away = book.get(PARI_FACTORS.away);
    if (home === undefined || away === undefined) continue;
    if (!(home > 1) || !(away > 1)) continue;
    const draw = book.get(PARI_FACTORS.draw);
    const roles: Partial<Record<'home' | 'draw' | 'away', number>> = { home, away };
    if (draw !== undefined && draw > 1) roles.draw = draw;

    out.push({
      event,
      sport,
      league: segment?.name ?? root.name,
      sportAlias,
      categorySlug,
      roles,
    });
  }
  return out;
}

/** One event row -> raw quotes for its full-time result. */
export function pariRowToQuotes(
  row: ReturnType<typeof parsePari>[number],
  sourceId: 'pari' | 'fonbet' = 'pari',
): RawQuote[] {
  const { event, sport, league, sportAlias, categorySlug, roles } = row;
  const declared: Array<'home' | 'draw' | 'away'> = roles.draw !== undefined
    ? ['home', 'draw', 'away']
    : ['home', 'away'];
  if (roles.home === undefined || roles.away === undefined) return [];

  const externalEventId = `${sourceId}_${event.id}`;
  const externalMarketId = `${externalEventId}:1x2`;
  const startTime = new Date(event.startTime * 1000).toISOString();
  const title = `${event.team1} - ${event.team2}`;
  // Fonbet runs the same line protocol and the same route shape; only the
  // origin differs. Verified: /sports/esports/category/esports/147613/69411834.
  const site = sourceId === 'pari' ? 'https://pari.ru' : 'https://fon.bet';
  const eventUrl =
    `${site}/sports/${sportAlias}/category/${categorySlug}/${event.sportId}/${event.id}`;

  return declared.map((role) => ({
    sourceId,
    externalEventId,
    externalMarketId,
    externalOutcomeId: `${externalMarketId}:${role}`,
    rawEventTitle: title,
    rawMarketTitle: 'Match Winner (1X2)',
    rawOutcomeLabel: role === 'home' ? 'Home' : role === 'away' ? 'Away' : 'Draw',
    rawValue: roles[role]!,
    oddsType: 'decimal' as const,
    side: role === 'away' ? 'no' as const : 'yes' as const,
    currency: 'RUB',
    commissionRate: 0,
    priceSide: 'ask' as const,
    marketStatus: 'open' as const,
    eventUrl,
    metadata: {
      sport,
      league,
      startTime,
      outcomes: declared,
      competitorName:
        role === 'draw' ? null : role === 'home' ? event.team1 : event.team2,
      lineEventId: event.id,
      linkParts: {
        sportAlias,
        categorySlug,
        tournamentId: event.sportId,
        eventId: event.id,
      },
      scraped: true,
    },
  }));
}

export class PariAdapter implements SourceAdapter {
  readonly id = 'pari' as const;
  readonly displayName = 'PARI';
  readonly kind = 'bookmaker' as const;
  readonly officiallySupported = true;
  readonly accessNote =
    'Public PARI/Fonbet-family line JSON (/events/listBase?lang=en); the same request the page makes, no cookie, token or browser required.';
  readonly docsUrl = null;
  readonly baseUrl = PAGE_URL;
  readonly currency = 'RUB';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;

  /** Host that answered last time; the pool rotates between deployments. */
  private host: string | null = null;

  private async fetchPayload(): Promise<PariPayload> {
    const hosts = this.host ? [this.host, ...HOSTS.filter((h) => h !== this.host)] : HOSTS;
    let lastError: unknown = null;
    for (const host of hosts) {
      try {
        const response = await fetchWithProxy(`${host}${PATH}`, {
          headers: HEADERS,
          signal: AbortSignal.timeout(90_000),
        }, 'pari');
        if (!response.ok) {
          lastError = new Error(`HTTP ${response.status} from ${host}`);
          continue;
        }
        const payload = (await response.json()) as PariPayload;
        if (!Array.isArray(payload.events) || payload.events.length === 0) {
          lastError = new Error(`empty payload from ${host}`);
          continue;
        }
        this.host = host;
        return payload;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    const payload = await this.fetchPayload();
    const rows = parsePari(payload, now)
      .filter((row) => sportEnabled(row.sport, config.sports.enabled));
    const quotes = rows.flatMap((row) => pariRowToQuotes(row));
    if (quotes.length === 0) throw new Error('PARI: no prematch esports 1X2 quotes in the payload.');
    return quotes;
  }

  async checkConnection(): Promise<SourceHealth> {
    const started = Date.now();
    try {
      await this.fetchPayload();
      return {
        sourceId: this.id,
        displayName: this.displayName,
        kind: this.kind,
        status: 'connected',
        statusReason: 'PARI line API answered.',
        officiallyConnected: true,
        lastFetchAt: new Date().toISOString(),
        lastSuccessAt: new Date().toISOString(),
        latencyMs: Date.now() - started,
        quotesLastRun: 0,
        errorCount: 0,
        lastError: null,
        isDemo: false,
        baseUrl: this.baseUrl,
        docsUrl: this.docsUrl,
      };
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
  }
}
