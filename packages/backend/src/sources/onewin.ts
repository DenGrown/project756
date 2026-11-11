import { WebSocket } from 'undici';
import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { fetchWithProxy } from './http.js';
import { oneWinGroupForEsports } from './onewin-groups.js';
import { canonicalSport, sportEnabled } from '../normalization/sports.js';
import { log } from '../monitoring/logger.js';
import { config } from '../config.js';

/**
 * 1win - own platform, but both halves speak JSON:
 *
 *   POST /matches/get-many          -> the prematch catalogue (no odds)
 *   wss  /push-server-v2 (Socket.IO)-> base odds groups, pushed per match
 *
 * The browser page subscribes to the visible match ids with
 * `subscribe-match-odds` and receives `42["u", {data:{matchId, oddsGroups}}]`.
 * We do the same from Node: one socket per cycle, up to 25 matches per sport,
 * base groups only (`isBaseOddsGroups: true`).
 *
 * Soccer/hockey use the `Full time result` group (1X2, regulation time);
 * basketball/tennis use `Winner` (moneyline); esports uses only the exact
 * full-match `Winner` group, never `Map N. Winner`. Outcome codes are `1 / x / 2`.
 * This keeps hockey comparable with the Russian books' 1X2 rather than with a
 * moneyline that includes overtime.
 */

const API = 'https://api-gateway.top-parser.com';
const PAGE = 'https://1win.com/betting';
const WS_URL = 'wss://api-gateway.top-parser.com/push-server-v2/';
const PARTNER = '44ba10e5-7df2-47ab-a44d-dc93803c7a6e';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/** Shared with the opt-in long-lived transport. */
export const ONEWIN_WS_URL = WS_URL;
export const ONEWIN_PARTNER_ID = PARTNER;

/** sportId -> canonical sport. */
const SPORTS: Readonly<Record<number, string>> = {
  18: 'soccer',
  23: 'basketball',
  33: 'tennis',
  35: 'ice-hockey',
  142: 'esports',
  47: 'esports',
  37: 'esports',
  99: 'esports',
};

const HEADERS: Record<string, string> = {
  accept: 'application/json',
  'content-type': 'application/json',
  'x-lang': 'en-001',
  'x-external-partner-id': PARTNER,
  'x-user-location': 'RU',
  referer: 'https://1win.com/',
  'user-agent': UA,
};

export interface OneWinMatch {
  id?: number;
  name?: string;
  slug?: string;
  startAt?: number;
  service?: string;
  homeTeam?: { name?: string };
  awayTeam?: { name?: string };
  sport?: { slug?: string };
  tournament?: { slug?: string };
}

export interface OneWinMatchesResponse {
  result?: { items?: OneWinMatch[] };
}

export interface OneWinOdd {
  /** Stable venue id, e.g. `12:L:19449837:[1,[],[0],1,0,[]]`. */
  id?: number | string;
  cf?: number;
  outcome?: string;
  name?: string;
  status?: number;
  /**
   * Internal stateful-live marker: when this price was last present in a frame.
   * It is never read from the wire; the stateful merger adds it so a carried
   * price's real age survives into the quote.
   */
  observedAt?: string;
}

export interface OneWinGroup {
  /** Stable venue id; esports Winner is `53278`. */
  id?: number | string;
  name?: string;
  isBase?: boolean;
  oddsList?: OneWinOdd[];
}

export interface OneWinWsData {
  matchId?: number;
  oddsGroups?: OneWinGroup[];
}

export interface OneWinQuoteOptions {
  /** In-play matches started in the past and must not be treated as prematch. */
  live?: boolean;
  /**
   * Override the base-group selector. The stateful live path uses an exact
   * esports Winner selector so it can never fall back to `Map N. Winner`.
   */
  groupSelector?: (groups: readonly OneWinGroup[], sport: string) => OneWinGroup | null;
  /**
   * Emit the exact esports `Map N. Winner` groups as map_winner quotes in
   * addition to the full-match Winner. The normalizer assigns line N, so the
   * map cannot be paired with a full-match market.
   */
  includeMaps?: boolean;
}

export interface PushedOddsFrame {
  data: OneWinWsData;
  receivedAt: Date;
  /**
   * First frame for this match on the current socket. The live venue sends a
   * full base-odds snapshot before it starts sending label-less deltas.
   */
  snapshot: boolean;
}

export interface OneWinPushedSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

export type OneWinPushedSocketFactory = (url: string) => OneWinPushedSocket;

export interface ReadPushedOddsOptions {
  /**
   * Observe every frame before the legacy "last frame per match" map is
   * returned. Omitting this leaves the existing prematch/naive behaviour
   * byte-for-byte unchanged.
   */
  onFrame?: (frame: PushedOddsFrame) => void;
  /** Test seam. Production uses undici's WebSocket. */
  socketFactory?: OneWinPushedSocketFactory;
}

function roleOf(outcome: string | undefined): 'home' | 'draw' | 'away' | null {
  const value = (outcome ?? '').trim().toLowerCase();
  if (value === '1' || value === 'home') return 'home';
  if (value === 'x' || value === 'draw') return 'draw';
  if (value === '2' || value === 'away') return 'away';
  return null;
}

/** The base group that represents the match winner for this sport. */
export function oneWinGroupForSport(
  groups: readonly OneWinGroup[],
  sport: string,
): OneWinGroup | null {
  /*
   * Esports publishes both the full-match `Winner` and per-map groups named
   * `Map N. Winner`. The per-map groups are a different market, so use the
   * exact shared selector here rather than the generic /winner/ match below.
   * This is also the default for the naive live and prematch quote builders.
   */
  if (sport === 'esports') return oneWinGroupForEsports(groups);

  const usable = groups.filter(
    (group) => group.isBase !== false && (group.oddsList?.length ?? 0) > 0,
  );
  const fullTime = usable.find((group) => /full time result/i.test(group.name ?? ''));
  const winner = usable.find((group) => /winner/i.test(group.name ?? ''));
  if (sport === 'soccer' || sport === 'ice-hockey') return fullTime ?? winner ?? null;
  return winner ?? fullTime ?? null;
}

/** Exact per-map esports Winner groups, sorted by map number. */
export function oneWinMapGroups(
  groups: readonly OneWinGroup[],
): Array<{ group: OneWinGroup; line: number }> {
  const out: Array<{ group: OneWinGroup; line: number }> = [];
  const seen = new Set<number>();
  for (const group of groups) {
    if (group.isBase === false || (group.oddsList?.length ?? 0) === 0) continue;
    const match = /\bmap\s*(\d+)\b.*winner/i.exec(group.name ?? '');
    if (!match) continue;
    const line = Number(match[1]);
    if (!Number.isInteger(line) || line <= 0 || seen.has(line)) continue;
    seen.add(line);
    out.push({ group, line });
  }
  return out.sort((left, right) => left.line - right.line);
}

/** One match + its pushed base odds -> role-tagged match-winner quotes. */
export function oneWinQuotes(
  match: OneWinMatch,
  data: OneWinWsData,
  sport: string,
  now: Date,
  opts: OneWinQuoteOptions = {},
): RawQuote[] {
  if (!match.id || !match.homeTeam?.name || !match.awayTeam?.name) return [];
  if (!match.startAt) return [];
  if (opts.live) {
    if (match.service !== 'LIVE') return [];
  } else {
    if (match.startAt * 1000 <= now.getTime()) return [];
    if (match.service && match.service !== 'PREMATCH') return [];
  }
  const startAt = match.startAt;

  const baseGroup = (opts.groupSelector ?? oneWinGroupForSport)(
    data.oddsGroups ?? [],
    sport,
  );
  const groups: Array<{ group: OneWinGroup; line: number | null; suffix: string }> = [];
  if (baseGroup) groups.push({ group: baseGroup, line: null, suffix: '1x2' });
  /*
   * 1win also publishes exact per-map `Map N. Winner` groups. They are a
   * different market from the full-match Winner, but the normalizer can label
   * them correctly as map_winner with line N. Emit only when explicitly asked
   * so the legacy full-match-only callers and tests stay unchanged.
   */
  if (opts.includeMaps && sport === 'esports') {
    for (const entry of oneWinMapGroups(data.oddsGroups ?? [])) {
      groups.push({ group: entry.group, line: entry.line, suffix: `map-${entry.line}` });
    }
  }
  if (groups.length === 0) return [];

  const externalEventId = `1win_${match.id}`;
  const eventUrl = match.slug
    ? `https://1win.com/betting/match/sport/${match.slug}-${match.id}`
    : PAGE;
  const canonical = canonicalSport(sport) ?? sport;
  const quotes: RawQuote[] = [];

  for (const { group, line, suffix } of groups) {
    const best = new Map<'home' | 'draw' | 'away', OneWinOdd>();
    for (const odd of group.oddsList ?? []) {
      if (odd.status !== undefined && odd.status !== 1) continue;
      const role = roleOf(odd.outcome);
      if (!role) continue;
      const price = Number(odd.cf);
      if (!Number.isFinite(price) || price <= 1) continue;
      const current = best.get(role);
      if (!current || price > Number(current.cf)) best.set(role, odd);
    }

    const home = best.get('home');
    const away = best.get('away');
    if (!home || !away) continue;
    const draw = best.get('draw');
    const declared: Array<'home' | 'draw' | 'away'> = draw
      ? ['home', 'draw', 'away']
      : ['home', 'away'];
    const externalMarketId = `${externalEventId}:${suffix}`;

    for (const role of declared) {
      const odd = role === 'home' ? home : role === 'draw' ? draw! : away;
      quotes.push({
        sourceId: '1win',
        externalEventId,
        externalMarketId,
        externalOutcomeId: `${externalMarketId}:${role}`,
        rawEventTitle: `${match.homeTeam!.name} - ${match.awayTeam!.name}`,
        rawMarketTitle: group.name ?? (line === null ? 'Match Winner' : `Map ${line}. Winner`),
        rawOutcomeLabel: role === 'home' ? 'Home' : role === 'draw' ? 'Draw' : 'Away',
        rawValue: Number(odd.cf),
        oddsType: 'decimal',
        side: role === 'away' ? 'no' : 'yes',
        currency: 'RUB',
        commissionRate: 0,
        priceSide: 'ask',
        marketStatus: 'open',
        eventUrl,
        ...(odd.observedAt ? { sourceUpdatedAt: odd.observedAt } : {}),
        metadata: {
          sport: canonical,
          league: match.tournament?.slug ?? null,
          startTime: new Date(startAt * 1000).toISOString(),
          outcomes: declared,
          competitorName:
            role === 'draw'
              ? null
              : role === 'home'
                ? match.homeTeam!.name
                : match.awayTeam!.name,
          oneWinMatchId: String(match.id),
          oneWinGroup: group.name ?? null,
          esportsGame: sport === 'esports' ? (match.sport?.slug ?? null) : null,
          ...(opts.live ? { isLive: true } : {}),
          linkParts: {
            matchSlug: match.slug ?? null,
            eventId: match.id,
            sportSlug: match.sport?.slug ?? null,
          },
          scraped: true,
        },
      } satisfies RawQuote);
    }
  }

  return quotes;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Historic quiet tail. Kept as the default so an absent/invalid env value is
 * behaviourally identical to the old hard-coded 2500 ms.
 */
export const ONEWIN_QUIET_DEFAULT_MS = 2500;
export const ONEWIN_QUIET_MIN_MS = 100;
export const ONEWIN_QUIET_MAX_MS = 10_000;

/**
 * Reads the optional quiet-tail override (`ONEWIN_QUIET_MS`).
 *
 * Unset, blank, non-numeric, zero or negative values keep the historical
 * 2500 ms. Positive values are clamped to 100..10000 ms so the socket can
 * neither spin on an almost-zero tail nor hang far beyond the hard wait.
 */
export function oneWinQuietMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.ONEWIN_QUIET_MS;
  if (raw === undefined || raw.trim() === '') return ONEWIN_QUIET_DEFAULT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return ONEWIN_QUIET_DEFAULT_MS;
  return Math.min(
    ONEWIN_QUIET_MAX_MS,
    Math.max(ONEWIN_QUIET_MIN_MS, Math.trunc(value)),
  );
}

/** Collect the pushed odds for a set of matches; resolves when quiet or timed out. */
export async function readPushedOdds(
  matchIds: readonly number[],
  waitMs: number,
  opts: ReadPushedOddsOptions = {},
): Promise<Map<number, OneWinWsData>> {
  const received = new Map<number, OneWinWsData>();
  const seenMatches = new Set<number>();
  if (matchIds.length === 0) return received;

  const quietMs = oneWinQuietMs();
  const url =
    `${WS_URL}?Language=en-001&externalPartnerId=${PARTNER}` +
    '&EIO=4&transport=websocket';
  const createSocket =
    opts.socketFactory ??
    ((socketUrl: string) =>
      new WebSocket(socketUrl) as unknown as OneWinPushedSocket);
  const ws = createSocket(url);

  await new Promise<void>((resolve) => {
    let quietTimer: ReturnType<typeof setTimeout> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (quietTimer) clearTimeout(quietTimer);
      if (hardTimer) clearTimeout(hardTimer);
      try {
        ws.close();
      } catch {}
      resolve();
    };
    hardTimer = setTimeout(finish, waitMs);
    const bump = () => {
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, quietMs);
    };

    ws.addEventListener('open', () => {
      ws.send('40');
    });
    ws.addEventListener('message', (event) => {
      const payload = String(event.data);
      if (payload.startsWith('40') && !payload.startsWith('42')) {
        ws.send(
          '42' +
            JSON.stringify([
              'subscribe',
              {
                messageType: 'subscribe-match-odds',
                data: { matchIds, isBaseOddsGroups: true },
              },
            ]),
        );
        bump();
        return;
      }
      if (!payload.startsWith('42')) return;
      try {
        const parsed = JSON.parse(payload.slice(2)) as unknown[];
        const packet = parsed[1] as { data?: OneWinWsData } | undefined;
        const data = packet?.data;
        if (data?.matchId && Array.isArray(data.oddsGroups)) {
          received.set(data.matchId, data);
          const snapshot = !seenMatches.has(data.matchId);
          seenMatches.add(data.matchId);
          if (opts.onFrame) {
            try {
              opts.onFrame({ data, receivedAt: new Date(), snapshot });
            } catch (error) {
              log.warn('collector', '1win: pushed-frame handler failed', {
                error: errorMessage(error),
              });
            }
          }
          bump();
        }
      } catch {
        // Non-JSON Socket.IO packets (acks, pings) are irrelevant here.
      }
    });
    ws.addEventListener('error', finish);
    ws.addEventListener('close', finish);
  });

  return received;
}

/**
 * The live catalogue is the same endpoint with `service: "live"`. The page
 * sends started matches there; their startAt is in the past, so the regular
 * prematch quote builder must not filter them out.
 */
export async function fetchOneWinLiveMatches(
  limit = 50,
): Promise<OneWinMatch[]> {
  const res = await fetchWithProxy(
    `${API}/matches/get-many`,
    {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({
        service: 'live',
        sportId: 142,
        excludeSportType: 'polybet',
        limit,
      }),
      signal: AbortSignal.timeout(25_000),
    },
    '1win',
  );
  if (!res.ok) throw new Error(`1win live catalogue HTTP ${res.status}`);
  const payload = (await res.json()) as OneWinMatchesResponse;
  return (payload.result?.items ?? []).filter(
    (match) => !!match.id && !!match.homeTeam?.name && !!match.awayTeam?.name,
  );
}

export class OneWinAdapter implements SourceAdapter {
  readonly id = '1win' as const;
  readonly displayName = '1win';
  readonly kind = 'bookmaker' as const;
  readonly officiallySupported = true;
  readonly accessNote =
    'Own platform: prematch catalogue over HTTP and base odds over the same Socket.IO feed the page opens. No cookie or account is used.';
  readonly docsUrl = null;
  readonly baseUrl = PAGE;
  readonly currency = 'RUB';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    const perSport = Math.max(1, Number(process.env.ONEWIN_MATCHES_PER_SPORT ?? 25));
    const waitMs = Math.max(3000, Number(process.env.ONEWIN_WS_WAIT_MS ?? 15_000));
    const matches = new Map<number, { match: OneWinMatch; sport: string }>();
    const errors: string[] = [];

    for (const [sportId, sport] of Object.entries(SPORTS)) {
      if (!sportEnabled(sport, config.sports.enabled)) continue;
      try {
        const res = await fetchWithProxy(
          `${API}/matches/get-many`,
          {
            method: 'POST',
            headers: HEADERS,
            body: JSON.stringify({
              service: 'prematch',
              sportId: Number(sportId),
              excludeSportType: 'polybet',
              limit: perSport,
            }),
            signal: AbortSignal.timeout(25_000),
          },
          '1win',
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const payload = (await res.json()) as OneWinMatchesResponse;
        for (const match of payload.result?.items ?? []) {
          if (!match.id || !match.startAt || match.startAt * 1000 <= now.getTime()) continue;
          if (match.service && match.service !== 'PREMATCH') continue;
          matches.set(match.id, { match, sport });
        }
      } catch (error) {
        errors.push(`${sport}: ${errorMessage(error)}`);
      }
    }

    if (matches.size === 0) {
      throw new Error(`1win: no prematch matches${errors.length ? ` (${errors.slice(0, 2).join('; ')})` : ''}`);
    }

    const pushed = await readPushedOdds([...matches.keys()], waitMs);
    const quotes: RawQuote[] = [];
    const seen = new Set<string>();
    for (const [id, data] of pushed) {
      const entry = matches.get(id);
      if (!entry) continue;
      for (const quote of oneWinQuotes(entry.match, data, entry.sport, now, {
        includeMaps: entry.sport === 'esports',
      })) {
        if (seen.has(quote.externalOutcomeId)) continue;
        seen.add(quote.externalOutcomeId);
        quotes.push(quote);
      }
    }

    if (quotes.length === 0) {
      throw new Error(`1win: no odds pushed (${matches.size} matches subscribed)`);
    }
    if (errors.length > 0) {
      log.warn('collector', '1win: partial catalogue', { errors: errors.slice(0, 4) });
    }
    return quotes;
  }

  async checkConnection(now: Date): Promise<SourceHealth> {
    const started = Date.now();
    try {
      const res = await fetchWithProxy(
        `${API}/matches/get-many`,
        {
          method: 'POST',
          headers: HEADERS,
          body: JSON.stringify({ service: 'prematch', sportId: 142, limit: 1 }),
          signal: AbortSignal.timeout(15_000),
        },
        '1win',
      );
      return {
        sourceId: this.id,
        displayName: this.displayName,
        kind: this.kind,
        status: res.ok ? 'connected' : 'degraded',
        statusReason: res.ok ? '1win prematch catalogue answered.' : `1win HTTP ${res.status}`,
        officiallyConnected: res.ok,
        lastFetchAt: now.toISOString(),
        lastSuccessAt: res.ok ? now.toISOString() : null,
        latencyMs: Date.now() - started,
        quotesLastRun: 0,
        errorCount: 0,
        lastError: res.ok ? null : `HTTP ${res.status}`,
        isDemo: false,
        baseUrl: this.baseUrl,
        docsUrl: this.docsUrl,
      };
    } catch (error) {
      const message = errorMessage(error);
      return {
        sourceId: this.id,
        displayName: this.displayName,
        kind: this.kind,
        status: 'degraded',
        statusReason: `1win catalogue failed: ${message}`,
        officiallyConnected: false,
        lastFetchAt: now.toISOString(),
        lastSuccessAt: null,
        latencyMs: Date.now() - started,
        quotesLastRun: 0,
        errorCount: 0,
        lastError: message,
        isDemo: false,
        baseUrl: this.baseUrl,
        docsUrl: this.docsUrl,
      };
    }
  }
}
