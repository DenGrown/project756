import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { canonicalSport, isVirtualSport } from '../normalization/sports.js';
import { fetchWithProxy } from './http.js';
import { config } from '../config.js';
import { log } from '../monitoring/logger.js';

/**
 * Olimpbet — Russian bookmaker with a JSON line API that answers plain HTTP
 * (verified 24.10.2026): the page calls /api/v4/0/line/... and needs no cookie
 * or token, so no browser is involved.
 *
 * The "top" line endpoint returns every sport with its top competitions and
 * events, together with all outcomes. That is a 14 MB payload; one request per
 * cycle covers the liquid part of the book, which is the part other venues
 * overlap with.
 *
 * Odds arrive in `outcomes[].probability` as decimal strings. The full-time
 * result is `tableType: "RESULT"` with short names П1 / Х / П2; handicaps,
 * totals and player props share the same array and must never become a
 * moneyline.
 */

const API = 'https://www.olimp.bet';
/*
 * The site's esports page loads the complete discipline, not the top slice:
 * vids[]=112: (112 is Olimpbet's Cyber sport id). Without this pass the
 * adapter missed events that the reference product sees (e.g. DFRAG CS2).
 */
const ESPORTS_LINE_URL =
  `${API}/api/v4/0/line/sports-with-competitions-with-events?vids%5B%5D=112%3A`;
const ESPORTS_LIVE_URL =
  `${API}/api/v4/0/live/sports-with-competitions-with-events?vids%5B%5D=112%3A`;
const PAGE_URL = `${API}/line`;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const HEADERS: Record<string, string> = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  origin: API,
  referer: `${API}/`,
  'user-agent': UA,
};

/*
 * Conditional GET is deliberately not "cache the answer and serve it on 304".
 * The collector stamps every published snapshot with the time of the fetch, so
 * replaying an old payload after a 304 would make an unchanged price look newly
 * observed. A 304 therefore returns no quotes: the previous snapshot remains
 * untouched and expires on its normal TTL if it is not refreshed.
 *
 * That is only safe if a full 200 happens before the snapshot/freshness TTL
 * runs out. The revalidation window below is capped by the prematch snapshot
 * TTL and by two thirds of MAX_LEG_SKEW_MS, so an unchanged line still gets a
 * real 200 and a real observedAt before its snapshot expires or its timestamp
 * drifts too far from the other leg. The live window is capped at a third of
 * the live TTL. `Last-Modified` is kept separately per endpoint: a live header
 * must never be sent to the line URL or vice versa.
 */
type OlimpChannel = 'line' | 'live';

interface OlimpChannelState {
  lastModified: string | null;
  lastFullAtMs: number | null;
  lastFullBytes: number;
  requests: number;
  fullResponses: number;
  notModified: number;
  fallbacks: number;
  errors: number;
  downloadedBytes: number;
  savedBytes: number;
  lastStatus: number | null;
  lastLatencyMs: number | null;
  lastNotModifiedAtMs: number | null;
  lastError: string | null;
  lastSummaryAtMs: number;
}

function emptyChannelState(): OlimpChannelState {
  return {
    lastModified: null,
    lastFullAtMs: null,
    lastFullBytes: 0,
    requests: 0,
    fullResponses: 0,
    notModified: 0,
    fallbacks: 0,
    errors: 0,
    downloadedBytes: 0,
    savedBytes: 0,
    lastStatus: null,
    lastLatencyMs: null,
    lastNotModifiedAtMs: null,
    lastError: null,
    lastSummaryAtMs: 0,
  };
}

const lineState = emptyChannelState();
const liveState = emptyChannelState();

const SUMMARY_INTERVAL_MS = 5 * 60_000;

function conditionalGetEnabled(): boolean {
  const enabled = process.env.OLIMPBET_CONDITIONAL_GET?.trim().toLowerCase();
  return enabled !== undefined && ['1', 'true', 'yes', 'on'].includes(enabled);
}

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Full GETs must happen before the previous snapshot expires. The safe upper
 * bound is derived from the configured TTLs, not hard-coded to production
 * values, so a shorter TTL automatically shortens the revalidation window.
 *
 * Defaults: 20 s for the line and 4 s for live. They can be shortened with
 * OLIMPBET_CONDITIONAL_MAX_AGE_MS and OLIMPBET_LIVE_CONDITIONAL_MAX_AGE_MS;
 * values above the safe bound are clamped.
 */
function conditionalMaxAgeMs(channel: OlimpChannel): number {
  if (channel === 'line') {
    const ttl = Math.min(
      config.collectors.maxSnapshotAgeMs,
      config.freshness.maxQuoteAgeMs,
    );
    const safe = Math.max(0, Math.floor(Math.min(
      ttl / 2,
      config.freshness.maxLegSkewMs * 2 / 3,
    )));
    return Math.min(
      Math.max(0, envMs('OLIMPBET_CONDITIONAL_MAX_AGE_MS', 20_000)),
      safe,
    );
  }
  const safe = Math.max(0, Math.floor(Math.min(
    config.collectors.maxLiveSnapshotAgeMs / 3,
    config.freshness.maxLiveQuoteAgeMs / 2,
  )));
  return Math.min(
    Math.max(0, envMs('OLIMPBET_LIVE_CONDITIONAL_MAX_AGE_MS', 4_000)),
    safe,
  );
}

function validLastModified(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : null;
}

function shouldSendConditional(
  channel: OlimpChannel,
  state: OlimpChannelState,
  nowMs: number,
): boolean {
  if (!conditionalGetEnabled()) return false;
  const maxAgeMs = conditionalMaxAgeMs(channel);
  if (maxAgeMs <= 0 || state.lastModified === null || state.lastFullAtMs === null) {
    return false;
  }
  // A backwards clock jump must not disable revalidation; treat it as fresh.
  return nowMs - state.lastFullAtMs < maxAgeMs;
}

function maybeLogConditionalSummary(
  channel: OlimpChannel,
  state: OlimpChannelState,
  nowMs: number,
): void {
  if (!conditionalGetEnabled() || state.notModified === 0) return;
  if (nowMs - state.lastSummaryAtMs < SUMMARY_INTERVAL_MS) return;
  state.lastSummaryAtMs = nowMs;
  log.info('olimpbet', `conditional GET ${channel}: ${state.notModified}/${state.requests} revalidated with 304`, {
    lastModified: state.lastModified,
    downloadedBytes: state.downloadedBytes,
    savedBytes: state.savedBytes,
    errors: state.errors,
  });
}

type OlimpJsonResult<T> =
  | { kind: 'payload'; payload: T }
  | { kind: 'not-modified' };

/**
 * One conditional request for either the line or the live endpoint.
 *
 * `parse` runs only for a 200 with a body and is responsible for the payload
 * shape. If it throws, the cached `Last-Modified` is cleared, so the next cycle
 * makes another full request instead of trusting a malformed body.
 */
async function fetchOlimpJson<T>(
  channel: OlimpChannel,
  url: string,
  now: Date,
  timeoutMs: number,
  parse: (value: unknown) => T,
  allowUnexpected304Retry = true,
): Promise<OlimpJsonResult<T>> {
  const state = channel === 'line' ? lineState : liveState;
  const nowMs = now.getTime();
  const sendConditional = shouldSendConditional(channel, state, nowMs);
  const headers: Record<string, string> = { ...HEADERS };
  if (sendConditional && state.lastModified !== null) {
    headers['if-modified-since'] = state.lastModified;
  }

  state.requests += 1;
  const started = Date.now();
  let response: Response;
  try {
    response = await fetchWithProxy(
      url,
      { headers, signal: AbortSignal.timeout(timeoutMs) },
      'olimpbet',
    );
  } catch (error) {
    state.errors += 1;
    state.lastStatus = null;
    state.lastLatencyMs = Date.now() - started;
    state.lastError = error instanceof Error ? error.message : String(error);
    maybeLogConditionalSummary(channel, state, nowMs);
    throw error;
  }

  state.lastStatus = response.status;
  state.lastLatencyMs = Date.now() - started;

  if (response.status === 304) {
    if (!sendConditional) {
      /*
       * A 304 without If-Modified-Since is not a revalidation of anything we
       * sent. Retry once unconditionally instead of turning it into a fake
       * "no change" or publishing an old payload.
       */
      state.fallbacks += 1;
      state.lastError = 'HTTP 304 without a conditional request';
      if (allowUnexpected304Retry) {
        log.debug('olimpbet', `conditional GET ${channel}: unexpected 304, retrying unconditionally`);
        return fetchOlimpJson(channel, url, now, timeoutMs, parse, false);
      }
      throw new Error(`Olimpbet ${channel} HTTP 304 without a conditional request`);
    }
    state.notModified += 1;
    state.lastNotModifiedAtMs = nowMs;
    state.savedBytes += state.lastFullBytes;
    state.lastError = null;
    log.debug('olimpbet', `conditional GET ${channel}: 304 not modified`, {
      latencyMs: state.lastLatencyMs,
      lastModified: state.lastModified,
      cacheAgeMs: state.lastFullAtMs === null ? null : nowMs - state.lastFullAtMs,
      revalidateAfterMs: conditionalMaxAgeMs(channel),
    });
    maybeLogConditionalSummary(channel, state, nowMs);
    return { kind: 'not-modified' };
  }

  if (!response.ok) {
    state.errors += 1;
    state.lastError = `HTTP ${response.status}`;
    maybeLogConditionalSummary(channel, state, nowMs);
    throw new Error(`Olimpbet ${channel} HTTP ${response.status}`);
  }

  try {
    const text = await response.text();
    if (text.trim() === '') {
      throw new Error(`Olimpbet ${channel} returned an empty 200 body`);
    }
    const bytes = Buffer.byteLength(text, 'utf8');
    state.downloadedBytes += bytes;
    const payload = parse(JSON.parse(text) as unknown);

    /*
     * 200 replaces the cache header, even when the header is absent. Keeping a
     * header from an older representation would make the next request lie
     * about which version it has.
     */
    state.lastModified = validLastModified(response.headers.get('last-modified'));
    state.lastFullAtMs = nowMs;
    state.lastFullBytes = bytes;
    state.fullResponses += 1;
    state.lastError = null;
    maybeLogConditionalSummary(channel, state, nowMs);
    return { kind: 'payload', payload };
  } catch (error) {
    /*
     * A full 200 that cannot be parsed must not leave an older header in the
     * cache: the next cycle has to ask for the body again rather than receive
     * a 304 and skip a representation we never successfully consumed.
     */
    state.errors += 1;
    state.lastModified = null;
    state.lastFullAtMs = null;
    state.lastError = error instanceof Error ? error.message : String(error);
    maybeLogConditionalSummary(channel, state, nowMs);
    throw error;
  }
}

export interface OlimpConditionalChannelStats {
  lastModified: string | null;
  lastFullAt: string | null;
  lastNotModifiedAt: string | null;
  lastStatus: number | null;
  lastLatencyMs: number | null;
  requests: number;
  fullResponses: number;
  notModified: number;
  fallbacks: number;
  errors: number;
  downloadedBytes: number;
  savedBytes: number;
  lastPayloadBytes: number;
  lastError: string | null;
}

export interface OlimpConditionalStats {
  enabled: boolean;
  line: OlimpConditionalChannelStats;
  live: OlimpConditionalChannelStats;
}

function channelStats(state: OlimpChannelState): OlimpConditionalChannelStats {
  return {
    lastModified: state.lastModified,
    lastFullAt: state.lastFullAtMs === null ? null : new Date(state.lastFullAtMs).toISOString(),
    lastNotModifiedAt: state.lastNotModifiedAtMs === null
      ? null
      : new Date(state.lastNotModifiedAtMs).toISOString(),
    lastStatus: state.lastStatus,
    lastLatencyMs: state.lastLatencyMs,
    requests: state.requests,
    fullResponses: state.fullResponses,
    notModified: state.notModified,
    fallbacks: state.fallbacks,
    errors: state.errors,
    downloadedBytes: state.downloadedBytes,
    savedBytes: state.savedBytes,
    lastPayloadBytes: state.lastFullBytes,
    lastError: state.lastError,
  };
}

/** Read-only counters for tests, smoke scripts and operator diagnostics. */
export function olimpbetConditionalStats(): OlimpConditionalStats {
  return {
    enabled: conditionalGetEnabled(),
    line: channelStats(lineState),
    live: channelStats(liveState),
  };
}

/** Test-only reset; a real process has one long-lived cache per endpoint. */
export function resetOlimpbetConditionalStateForTests(): void {
  Object.assign(lineState, emptyChannelState());
  Object.assign(liveState, emptyChannelState());
}

export interface OlimpOutcome {
  id: string;
  tableType?: string;
  groupName?: string;
  probability?: string | number;
  unprocessedName?: string;
  shortName?: string;
  marketId?: number | string;
}

export interface OlimpEvent {
  id: string;
  sportId: string;
  competitionId: string;
  competitionName?: string;
  /** Unix seconds. */
  startDateTime?: number;
  names?: Record<string, string>;
  name?: string;
  team1Name?: string;
  team2Name?: string;
  state?: string;
  outcomes?: OlimpOutcome[];
}

export interface OlimpSportItem {
  payload?: {
    sport?: { id: string; names?: Record<string, string>; name?: string };
    competitionsWithEvents?: Array<{
      id: string;
      competition?: { id?: string; name?: string; names?: Record<string, string> };
      events?: OlimpEvent[];
    }>;
  };
}

/*
 * Olimpbet addresses an event by transliterated Russian names:
 *   /line/<sport>-<sportId>/<competition>-<competitionId>/<home>-<away>-<dd-mm-yyyy>-<eventId>
 * e.g. /line/khokkey-2/germaniya-del-518/adler-mangeym-fishtaun-pingvins-30-10-2026-86178660
 * The English names in names['2'] cannot be used for this route.
 */
const RU_TRANSLIT: Readonly<Record<string, string>> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh',
  щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

export function olimpSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .split('')
    .map((char) => RU_TRANSLIT[char] ?? char)
    .join('')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function olimpEventUrl(
  event: OlimpEvent,
  localSportName: string,
  localCompetitionName: string,
): string | null {
  if (!event.startDateTime || !event.team1Name || !event.team2Name) return null;
  const date = new Date(event.startDateTime * 1000 + 3 * 3_600_000);
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = date.getUTCFullYear();
  const sport = `${olimpSlug(localSportName)}-${event.sportId}`;
  const competition = `${olimpSlug(localCompetitionName)}-${event.competitionId}`;
  const teams = `${olimpSlug(event.team1Name)}-${olimpSlug(event.team2Name)}`;
  return `https://www.olimp.bet/line/${sport}/${competition}/${teams}-${dd}-${mm}-${yyyy}-${event.id}`;
}

const RESULT_SHORT = new Map<string, 'home' | 'draw' | 'away'>([
  ['п1', 'home'],
  ['1', 'home'],
  ['х', 'draw'],
  ['x', 'draw'],
  ['п2', 'away'],
  ['2', 'away'],
]);

/**
 * Olimpbet publishes team-statistics markets as their own "events" with the
 * same clubs and kickoff: "Yellow Cards Arsenal - Yellow Cards Everton",
 * "Corners ...", "Arsenal (throw-ins) - Everton (throw-ins)". They are not the
 * match, and mixing their 1X2 with the real one produced +163% "arbs".
 */
const STAT_TITLE = /\((?:corners?|fouls?|throw-?ins?|shots?|shots on target|offsides?|cards?|yellow|red|saves?|goals?|post|crossbar|possession)\)|^(?:yellow cards?|corners?|fouls?|throw-?ins?|shots?|offsides?|cards?|saves?)\b/i;

export function isStatisticsEvent(event: OlimpEvent, competitionName: string): boolean {
  if (/statistic|статистик/i.test(competitionName)) return true;
  const title = englishTitle(event);
  return STAT_TITLE.test(title);
}

/** The event's English title, falling back to the localised one. */
function englishTitle(event: OlimpEvent): string {
  return (event.names?.['2'] ?? event.name ?? '').trim();
}

function splitTitle(event: OlimpEvent): [string, string] | null {
  const title = englishTitle(event);
  const parts = title.split(/\s+-\s+/);
  if (parts.length === 2 && parts[0] && parts[1]) return [parts[0].trim(), parts[1].trim()];
  if (event.team1Name && event.team2Name) return [event.team1Name, event.team2Name];
  return null;
}

/**
 * Full-time 1X2 outcomes of one event, mapped to roles. Only the RESULT table
 * and the П1/Х/П2 short names are accepted: a handicap also has two team
 * names, but it is a different bet.
 */
export function resultOutcomes(event: OlimpEvent, teams: [string, string]): Partial<Record<'home' | 'draw' | 'away', OlimpOutcome>> {
  const out: Partial<Record<'home' | 'draw' | 'away', OlimpOutcome>> = {};
  for (const outcome of event.outcomes ?? []) {
    if (outcome.tableType !== 'RESULT') continue;
    const odds = Number(outcome.probability);
    if (!Number.isFinite(odds) || odds <= 1) continue;
    const short = (outcome.shortName ?? '').trim().toLowerCase();
    let role = RESULT_SHORT.get(short) ?? null;
    if (!role && outcome.unprocessedName) {
      const name = outcome.unprocessedName.trim().toLowerCase();
      if (name === teams[0].toLowerCase()) role = 'home';
      else if (name === teams[1].toLowerCase()) role = 'away';
    }
    if (!role) continue;
    out[role] = outcome;
  }
  return out;
}

/** Turn one Olimpbet event into role-tagged full-time-result quotes. */
export function eventToQuotes(
  event: OlimpEvent,
  sportName: string,
  competitionName: string,
  now: Date,
  localSportName: string = sportName,
  localCompetitionName: string = competitionName,
  opts: { live?: boolean } = {},
): RawQuote[] {
  if (event.state && event.state !== 'OPEN') return [];
  if (!event.startDateTime) return [];
  if (isStatisticsEvent(event, competitionName)) return [];
  const startTime = new Date(event.startDateTime * 1000).toISOString();
  if (!opts.live && Date.parse(startTime) <= now.getTime()) return [];

  const sport = canonicalSport(sportName);
  if (!sport || isVirtualSport(sportName)) return [];

  const teams = splitTitle(event);
  if (!teams) return [];

  const outcomes = resultOutcomes(event, teams);
  if (!outcomes.home || !outcomes.away) return [];

  const declared: Array<'home' | 'draw' | 'away'> = outcomes.draw
    ? ['home', 'draw', 'away']
    : ['home', 'away'];
  const externalEventId = `olimpbet_${event.id}`;
  const externalMarketId = `${externalEventId}:1x2`;
  const title = `${teams[0]} - ${teams[1]}`;
  const quotes: RawQuote[] = [];

  for (const role of declared) {
    const outcome = outcomes[role];
    if (!outcome) continue;
    quotes.push({
      sourceId: 'olimpbet',
      externalEventId,
      externalMarketId,
      externalOutcomeId: `${externalMarketId}:${role}`,
      rawEventTitle: title,
      rawMarketTitle: 'Match Winner (1X2)',
      rawOutcomeLabel: role === 'home' ? 'Home' : role === 'away' ? 'Away' : 'Draw',
      rawValue: Number(outcome.probability),
      oddsType: 'decimal',
      side: role === 'away' ? 'no' : 'yes',
      currency: 'RUB',
      commissionRate: 0,
      priceSide: 'ask',
      marketStatus: 'open',
      eventUrl:
        olimpEventUrl(event, localSportName, localCompetitionName) ?? PAGE_URL,
      metadata: {
        sport,
        league: competitionName || null,
        startTime,
        outcomes: declared,
        competitorName: role === 'draw' ? null : role === 'home' ? teams[0] : teams[1],
        olimpEventId: event.id,
        linkParts: {
          sportSlug: olimpSlug(localSportName),
          sportId: event.sportId,
          competitionSlug: olimpSlug(localCompetitionName),
          competitionId: event.competitionId,
          homeSlug: olimpSlug(event.team1Name ?? teams[0]),
          awaySlug: olimpSlug(event.team2Name ?? teams[1]),
          eventId: event.id,
        },
        ...(opts.live ? { isLive: true } : {}),
        scraped: true,
      },
    });
  }
  return quotes;
}

/** Parse the same Olimpbet payload shape for either the line or live book. */
function collectOlimpQuotes(
  payloads: readonly OlimpSportItem[][],
  now: Date,
  live: boolean,
): RawQuote[] {
  const quotes: RawQuote[] = [];
  const seen = new Set<string>();
  for (const payload of payloads) {
    for (const item of payload) {
      const sport = item.payload?.sport;
      if (!sport) continue;
      const sportName = sport.names?.['2'] ?? sport.name ?? '';
      const localSportName = sport.name ?? sportName;
      for (const competition of item.payload?.competitionsWithEvents ?? []) {
        const name =
          competition.competition?.names?.['2'] ?? competition.competition?.name ?? '';
        const localName =
          competition.competition?.name ?? competition.competition?.names?.['2'] ?? name;
        for (const event of competition.events ?? []) {
          for (const quote of eventToQuotes(
            event,
            sportName,
            name,
            now,
            localSportName,
            localName,
            { live },
          )) {
            if (seen.has(quote.externalOutcomeId)) continue;
            seen.add(quote.externalOutcomeId);
            quotes.push(quote);
          }
        }
      }
    }
  }
  return quotes;
}

/**
 * Olimpbet's live JSON is a small esports-only payload (roughly 20 KB for the
 * current live slice), so it can be polled on the live cadence without the
 * 11–15 MB prematch packet.
 */
export async function fetchOlimpLiveQuotes(now: Date): Promise<RawQuote[]> {
  const result = await fetchOlimpJson(
    'live',
    ESPORTS_LIVE_URL,
    now,
    15_000,
    (value) => {
      if (!Array.isArray(value)) throw new Error('Olimpbet live payload is not an array');
      return value as OlimpSportItem[];
    },
  );
  if (result.kind === 'not-modified') {
    /*
     * Nothing new was observed. Returning quotes here would make the live
     * worker stamp old prices with a new capturedAt; returning an empty list
     * leaves the previous live snapshot in place until its own TTL expires.
     * The bounded full GET in fetchOlimpJson refreshes it well before then.
     */
    return [];
  }
  const quotes = collectOlimpQuotes([result.payload], now, true);
  if (quotes.length === 0) throw new Error('Olimpbet live: no open 1X2 quotes');
  return quotes;
}

export class OlimpbetAdapter implements SourceAdapter {
  readonly id = 'olimpbet' as const;
  readonly displayName = 'Olimpbet';
  readonly kind = 'bookmaker' as const;
  readonly officiallySupported = true;
  readonly accessNote =
    'Public Olimpbet line JSON (/api/v4/0/line/...); the same request the page makes, no cookie, token or browser required.';
  readonly docsUrl = null;
  readonly baseUrl = PAGE_URL;
  /** Olimpbet quotes in roubles; the engine compares prices, not currencies. */
  readonly currency = 'RUB';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    /*
     * The product is esports-only. The old top-line request returned every
     * sport and was several times larger; the dedicated vids[]=112 endpoint is
     * the complete cyber discipline and is now the only line we read.
     */
    let payload: OlimpSportItem[];
    try {
      const result = await fetchOlimpJson(
        'line',
        ESPORTS_LINE_URL,
        now,
        90_000,
        (value) => {
          if (!Array.isArray(value)) throw new Error('Olimpbet line payload is not an array');
          return value as OlimpSportItem[];
        },
      );
      if (result.kind === 'not-modified') {
        /*
         * A 304 is not a new observation. Leave the previous prematch snapshot
         * untouched (the collector will not refresh it) instead of republishing
         * old prices under a new timestamp. The bounded full GET in
         * fetchOlimpJson guarantees a real 200 before the snapshot TTL expires.
         */
        return [];
      }
      payload = result.payload;
    } catch {
      // The empty check below reports the failure consistently.
      throw new Error('Olimpbet: the esports line payload was empty.');
    }

    const quotes = collectOlimpQuotes([payload], now, false);
    if (quotes.length === 0) throw new Error('Olimpbet: no prematch 1X2 quotes in the payload.');
    return quotes;
  }

  async checkConnection(): Promise<SourceHealth> {
    const started = Date.now();
    const response = await fetchWithProxy(ESPORTS_LINE_URL, {
      headers: HEADERS,
      signal: AbortSignal.timeout(60_000),
    }, 'olimpbet');
    return {
      sourceId: this.id,
      displayName: this.displayName,
      kind: this.kind,
      status: response.ok ? 'connected' : 'degraded',
      statusReason: response.ok ? 'Olimpbet line API answered.' : `Olimpbet HTTP ${response.status}`,
      officiallyConnected: response.ok,
      lastFetchAt: new Date().toISOString(),
      lastSuccessAt: response.ok ? new Date().toISOString() : null,
      latencyMs: Date.now() - started,
      quotesLastRun: 0,
      errorCount: 0,
      lastError: null,
      isDemo: false,
      baseUrl: this.baseUrl,
      docsUrl: this.docsUrl,
    };
  }
}
