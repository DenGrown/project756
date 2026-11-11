import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { fetchJson, delay, HttpError } from './http.js';
import { matchParticipant, splitParticipants } from '../normalization/normalize.js';
import { sportEnabled } from '../normalization/sports.js';
import { config } from '../config.js';
import { log } from '../monitoring/logger.js';

/**
 * Kalshi - CFTC-regulated event contract exchange.
 *
 * Verified against the official OpenAPI (docs.kalshi.com):
 *   GET https://api.elections.kalshi.com/trade-api/v2/events?series_ticker=...
 *   GET https://api.elections.kalshi.com/trade-api/v2/markets?series_ticker=...
 *       security: []  (market data is public, no credentials needed)
 *
 * Economics: a YES contract on outcome O costs `yes_ask_dollars` and settles at
 * $notional_value_dollars (normally $1) if O happens, else $0. Binary contract,
 * not decimal odds.
 *
 * Why we query by SERIES and not the bare /markets feed: the default feed is
 * dominated by MVE "cross-category" combination products whose `title` is a
 * comma-joined list of legs ("yes Cleveland,yes Chicago,..."). Those are not
 * comparable single events and used to poison every event title. Sports game
 * series give one clean event per fixture ("Everton vs Chelsea") with one
 * binary market per outcome ("Everton wins", "Tie is the result", "Chelsea
 * wins"), which maps directly onto a home / draw / away basket.
 *
 * Reachability caveat: from some networks every documented endpoint answers
 * HTTP 403. That is reported honestly as `degraded` rather than papered over.
 */

const BASE = 'https://api.elections.kalshi.com/trade-api/v2';

/**
 * Curated game series. Each is a single real-world fixture with one binary
 * market per possible outcome. The broad sport tag is the common denominator we
 * share with the other prediction-market venue so the same fixture can be
 * matched across venues.
 */
const SERIES_SPORT: Readonly<Record<string, string>> = {
  // Soccer — majors
  KXUCLGAME: 'soccer',
  KXUELGAME: 'soccer',
  KXUECLGAME: 'soccer',
  KXUEFAGAME: 'soccer',
  KXEPLGAME: 'soccer',
  KXLALIGAGAME: 'soccer',
  KXSERIEAGAME: 'soccer',
  KXBUNDESLIGAGAME: 'soccer',
  KXLIGUE1GAME: 'soccer',
  KXEREDIVISIEGAME: 'soccer',
  KXLIGAPORTUGALGAME: 'soccer',
  KXMLSGAME: 'soccer',
  KXBRASILEIROGAME: 'soccer',
  KXLIGAMXGAME: 'soccer',
  KXARGPREMDIVGAME: 'soccer',
  // Soccer — cups and second tiers (more fixtures, more cross-venue overlap)
  KXCOPPAITALIAGAME: 'soccer',
  KXDFBPOKALGAME: 'soccer',
  KXEFLCUPGAME: 'soccer',
  KXEFLL1GAME: 'soccer',
  KXEFLCHAMPIONSHIPGAME: 'soccer',
  KXLIGUE2GAME: 'soccer',
  KXSERIEBGAME: 'soccer',
  KXGER3LGAME: 'soccer',
  // Soccer — other European leagues
  KXSCOTTISHPREMGAME: 'soccer',
  KXEKSTRAKLASAGAME: 'soccer',
  KXALLSVENSKANGAME: 'soccer',
  KXELITESERIENGAME: 'soccer',
  KXDANISHSUPERLIGAGAME: 'soccer',
  KXHNLGAME: 'soccer',
  KXSVNPLGAME: 'soccer',
  KXCZEFLGAME: 'soccer',
  KXROML1GAME: 'soccer',
  // Soccer — rest of the world
  KXQSTARSGAME: 'soccer',
  KXINDSLGAME: 'soccer',
  KXJ2LEAGUEGAME: 'soccer',
  KXK2LEAGUEGAME: 'soccer',
  // Basketball
  KXNBAGAME: 'basketball',
  KXWNBAGAME: 'basketball',
  KXEUROLEAGUEGAME: 'basketball',
  KXNCAAMBGAME: 'basketball',
  KXCBAGAME: 'basketball',
  KXNBLGAME: 'basketball',
  KXBBLGAME: 'basketball',
  KXACBGAME: 'basketball',
  KXLNBELITEGAME: 'basketball',
  KXBSLGAME: 'basketball',
  KXKBLGAME: 'basketball',
  KXVTBGAME: 'basketball',
  KXEUROCUPGAME: 'basketball',
  // Baseball / hockey / american football
  KXMLBGAME: 'baseball',
  KXKBOGAME: 'baseball',
  KXNPBGAME: 'baseball',
  KXNCAABBGAME: 'baseball',
  KXNHLGAME: 'hockey',
  KXKHLGAME: 'hockey',
  KXAHLGAME: 'hockey',
  KXDELGAME: 'hockey',
  KXEUCHLGAME: 'hockey',
  KXNFLGAME: 'american_football',
  KXNCAAFGAME: 'american_football',
  // Cricket
  KXIPLGAME: 'cricket',
  KXPSLGAME: 'cricket',
  KXWPLGAME: 'cricket',
  // Esports - real fixtures, matched against Polymarket's esports books
  KXLOLGAME: 'esports',
  KXDOTA2GAME: 'esports',
  KXCS2GAME: 'esports',
  KXVALORANTGAME: 'esports',
  KXROCKETLEAGUEGAME: 'esports',
  KXMLBBGAME: 'esports',
  KXR6GAME: 'esports',
};

const SERIES_LIST = Object.entries(SERIES_SPORT)
  .filter(([, sport]) => sportEnabled(sport, config.sports.enabled))
  .map(([series]) => series);
const MARKET_PAGE_LIMIT = 200;
const MARKET_MAX_PAGES = 3;
/** Series fetched in parallel. Kept modest so we stay polite to the exchange. */
const SERIES_CONCURRENCY = 3;
const KALSHI_REQUEST_GAP_MS = 600;
const KALSHI_MAX_RETRY_MS = 6_000;
/**
 * A hard per-cycle budget. A full sweep through a slow proxy can otherwise
 * take ~10 minutes and the snapshot expires before it is rewritten. Partial
 * quotes are far better than a stale source: stop and publish what we got.
 */
const KALSHI_CYCLE_BUDGET_MS = Number(process.env.KALSHI_CYCLE_BUDGET_MS ?? 110_000);
/** One nested /events page replaces the per-series events + markets pair. */
const NESTED_EVENTS_PAGE_LIMIT = 200;
/** Hard stop so a looping cursor cannot extend the cycle indefinitely. */
const NESTED_EVENTS_MAX_PAGES = 5;
let nextKalshiRequestAt = 0;
let kalshiRateLimitUntil = 0;

/**
 * `KALSHI_NESTED_REST` (default false) makes each series use one
 * `/events?with_nested_markets=true` request instead of the events+markets
 * sweep. Parsed per cycle so an operator can flip it without a rebuild; any
 * value other than an explicit truthy token keeps the conservative default.
 */
export function kalshiNestedRestEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.KALSHI_NESTED_REST;
  if (raw === undefined || raw.trim() === '') return false;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

/** Serialize requests to avoid multiplying 429s across concurrent series. */
async function kalshiJson<T>(url: string): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const slot = Math.max(Date.now(), nextKalshiRequestAt, kalshiRateLimitUntil);
    nextKalshiRequestAt = slot + KALSHI_REQUEST_GAP_MS;
    await delay(Math.max(0, slot - Date.now()));
    try {
      // A slow proxy must fail fast instead of hanging for the full poll
      // budget on every one of the ~70 series.
      return await fetchJson<T>(url, { timeoutMs: 8_000, source: 'kalshi' });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 429 || attempt > 0) throw error;
      // Respect the server's Retry-After. If it is longer than our bounded
      // retry window, skip this series rather than requesting too early again.
      if (error.retryAfterMs !== null && error.retryAfterMs > KALSHI_MAX_RETRY_MS) throw error;
      kalshiRateLimitUntil = Math.max(kalshiRateLimitUntil,
        Date.now() + (error.retryAfterMs ?? 2_000));
    }
  }
  throw new Error('Kalshi retry attempts exhausted');
}

/**
 * Run tasks with at most `limit` in flight, preserving result order. Used to
 * cover the whole series list inside the per-source poll budget without firing
 * every request at once.
 */
async function mapLimit<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= tasks.length) return;
      results[index] = await tasks[index]!();
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(limit, tasks.length)) }, worker);
  await Promise.all(workers);
  return results;
}

interface KalshiMarket {
  ticker: string;
  event_ticker: string;
  market_type: 'binary' | 'scalar' | string;
  title?: string;
  subtitle?: string;
  yes_sub_title?: string;
  no_sub_title?: string;
  status: string;
  open_time?: string;
  close_time?: string;
  expected_expiration_time?: string;
  yes_ask_dollars?: string;
  no_ask_dollars?: string;
  yes_ask_size_fp?: string;
  notional_value_dollars?: string;
  volume_24h_fp?: string;
  volume_fp?: string;
  liquidity_dollars?: string;
  open_interest_fp?: string;
  /** Present only on MVE combination products; those are not real fixtures. */
  mve_collection_ticker?: string;
  /** Actual occurrence/kickoff time when the venue publishes one. */
  occurrence_datetime?: string;
}

interface KalshiEvent {
  event_ticker: string;
  series_ticker?: string;
  title?: string;
  sub_title?: string;
  category?: string;
  mutually_exclusive?: boolean;
  /** Game/event date as published by the venue. */
  strike_date?: string;
  product_metadata?: { competition?: string; competition_scope?: string };
}

interface MarketsResponse {
  markets: KalshiMarket[];
  cursor?: string;
}
interface EventsResponse {
  events: KalshiEvent[];
  cursor?: string;
}
/** Same event object plus the child markets returned by with_nested_markets. */
interface NestedKalshiEvent extends KalshiEvent {
  markets?: KalshiMarket[];
}
interface NestedEventsResponse {
  events?: NestedKalshiEvent[];
  cursor?: string;
}

interface SeriesSnapshot {
  events: KalshiEvent[];
  markets: KalshiMarket[];
}

interface NestedCycleState {
  enabled: boolean;
  attempted: number;
  succeeded: number;
  fallback: number;
  skipped: number;
  firstReason: string | null;
}

/** A nested response that omits a required field must not be trusted. */
class IncompleteNestedResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IncompleteNestedResponseError';
  }
}

export interface KalshiAdapterOptions {
  /** Test/bench override; omitted means read KALSHI_NESTED_REST per cycle. */
  nestedRest?: boolean;
  /** Test hook; production keeps the shared throttled kalshiJson helper. */
  requestJson?: <T>(url: string) => Promise<T>;
}

/** Kalshi emits fixed-point strings such as "0.5600", or zeroes for "no book". */
function fp(value: string | undefined): number | null {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Lifecycle states whose books may still be taken. */
const TRADEABLE = new Set(['active', 'open', 'initialized']);

/** Strip the leading "Game 3: " style prefix so "Tampa Bay vs Cleveland" remains. */
function cleanEventTitle(title: string): string {
  return title.replace(/^\s*(?:game|g)\s*\d+\s*[:\-]\s*/i, '').trim();
}

/**
 * Kalshi encodes the fixture's start in the event ticker, e.g.
 * `KXMLBGAME-26OCT172000TBCLE` = 2026-10-17 20:00 America/New_York.
 * `occurrence_datetime`/`expected_expiration_time` describe settlement and can
 * be hours late, which previously merged different games of one series.
 */
const TICKER_TIME_RE = /(\d{2})([A-Z]{3})(\d{2})(\d{4})/;
const MONTHS: Record<string, number> = {
  JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
  JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
};

/**
 * Event windows, when Kalshi's timestamp is the end of one.
 *
 * Soccer tickers carry no time and `occurrence_datetime` is the end of the
 * event window (kickoff + 3h), not the kickoff. Verified on UCL, UEL, Ligue 1
 * and Eliteserien; without this shift every soccer fixture landed three hours
 * after the bookmaker's kickoff and never matched.
 */
const EVENT_WINDOW_MS: Readonly<Record<string, number>> = {
  soccer: 3 * 3_600_000,
};

export function shiftFromEventWindow(iso: string | undefined, sport: string): string | null {
  const window = EVENT_WINDOW_MS[sport];
  if (!iso || window === undefined) return null;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? new Date(at - window).toISOString() : null;
}

export function tickerStartTime(ticker: string | undefined): string | null {
  if (!ticker) return null;
  const m = TICKER_TIME_RE.exec(ticker);
  if (!m) return null;
  const year = 2000 + Number(m[1]);
  const month = MONTHS[m[2]!];
  const day = Number(m[3]);
  const hour = Number(m[4]!.slice(0, 2));
  const minute = Number(m[4]!.slice(2));
  if (month === undefined || hour > 23 || minute > 59) return null;

  // Interpret the wall clock as America/New_York and convert to UTC.
  const naive = Date.UTC(year, month, day, hour, minute);
  let ms = naive;
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  for (let i = 0; i < 3; i += 1) {
    const parts = fmt.formatToParts(new Date(ms));
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    const asIfUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'));
    const diff = naive - asIfUtc;
    if (diff === 0) break;
    ms += diff;
  }
  return new Date(ms).toISOString();
}

export class KalshiAdapter implements SourceAdapter {
  readonly id = 'kalshi' as const;
  readonly displayName = 'Kalshi';
  readonly kind = 'exchange' as const;

  readonly officiallySupported = true;
  readonly accessNote =
    'Official public REST API (market data is unauthenticated per the OpenAPI spec). Sports game series are read as one binary contract per outcome. May answer HTTP 403 from restricted networks.';
  readonly docsUrl = 'https://docs.kalshi.com/';
  readonly baseUrl = BASE;

  readonly currency = 'USD';
  readonly commissionRate = 0;
  /** Must lift the ask to take a position. */
  readonly priceSide = 'ask' as const;

  /** Rescheduled Kalshi games keep the original ticker date. The public
   * sports milestone carries the real, current start_date; resolve it for a
   * stale ticker so a postponed game is not rejected as "already started". */
  private readonly milestoneStarts = new Map<string, { value: string | null; at: number }>();
  private milestoneLookups = 0;
  private readonly nestedRestOverride: boolean | undefined;
  private readonly requestJson: <T>(url: string) => Promise<T>;

  constructor(options: KalshiAdapterOptions = {}) {
    this.nestedRestOverride = options.nestedRest;
    this.requestJson = options.requestJson ?? kalshiJson;
  }

  private async milestoneStart(eventTicker: string, now: Date): Promise<string | null> {
    const cached = this.milestoneStarts.get(eventTicker);
    if (cached && Date.now() - cached.at < 10 * 60_000) return cached.value;
    if (this.milestoneLookups >= 12) return null;
    this.milestoneLookups += 1;
    try {
      const url = new URL('https://api.elections.kalshi.com/v1/milestones');
      url.searchParams.set('type', 'esports_match');
      url.searchParams.set('related_event_ticker', eventTicker);
      url.searchParams.set('page_size', '100');
      const payload = await this.requestJson<{
        milestones?: Array<{ start_date?: string; related_event_tickers?: string[] }>;
      }>(url.toString());
      const milestone = (payload.milestones ?? []).find((entry) =>
        entry.start_date && (entry.related_event_tickers ?? []).includes(eventTicker),
      );
      const value = milestone?.start_date && Number.isFinite(Date.parse(milestone.start_date))
        ? milestone.start_date
        : null;
      this.milestoneStarts.set(eventTicker, { value, at: Date.now() });
      return value;
    } catch {
      this.milestoneStarts.set(eventTicker, { value: null, at: Date.now() });
      return null;
    }
  }

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    let succeeded = 0;
    let failed = 0;
    let skipped = 0;
    this.milestoneLookups = 0;
    const failures = new Map<string, number>();
    const deadline = Date.now() + KALSHI_CYCLE_BUDGET_MS;
    const nestedRequested = this.nestedRestOverride ?? kalshiNestedRestEnabled();
    const nested: NestedCycleState = {
      enabled: nestedRequested,
      attempted: 0,
      succeeded: 0,
      fallback: 0,
      skipped: 0,
      firstReason: null,
    };

    const tasks = SERIES_LIST.map((series) => async (): Promise<RawQuote[]> => {
      const sport = SERIES_SPORT[series]!;
      // Publish a partial but fresh snapshot instead of overrunning the TTL.
      if (Date.now() >= deadline) {
        skipped += 1;
        return [];
      }
      try {
        const snapshot = await this.fetchSeries(series, nested, nestedRequested);
        succeeded += 1;
        return await this.buildQuotes(snapshot.events, snapshot.markets, sport, series, now);
      } catch (error) {
        failed += 1;
        const message = error instanceof Error ? error.message : String(error);
        const kind = /HTTP (\d+)/.exec(message)?.[0] ??
          (/timed out|abort/i.test(message) ? 'timeout' : message.slice(0, 100));
        failures.set(kind, (failures.get(kind) ?? 0) + 1);
        return [];
      }
    });

    const batches = await mapLimit(tasks, SERIES_CONCURRENCY);
    const quotes = batches.flat();

    const reasons = [...failures].sort((a, b) => b[1] - a[1])
      .slice(0, 3).map(([kind, count]) => `${kind}: ${count}`).join(', ');
    if ((failed > 0 || skipped > 0) && succeeded > 0) {
      log.warn('kalshi', 'partial sports sweep; returning what completed',
        { succeeded, failed, skipped, reasons });
    }

    if (nestedRequested) {
      const summary = {
        nestedAttempted: nested.attempted,
        nestedSucceeded: nested.succeeded,
        fellBack: nested.fallback,
        classicOnly: Math.max(0, succeeded - nested.succeeded),
        nestedSkipped: nested.skipped,
      };
      if (nested.fallback > 0) {
        // One warning per cycle: the per-series reason is enough to diagnose
        // the endpoint without seven identical lines every 15 seconds.
        log.warn('kalshi', 'nested REST fell back to the classic sweep',
          { ...summary, reason: nested.firstReason });
      } else {
        log.debug('kalshi', 'nested REST sweep completed', summary);
      }
    }

    // Every series failing means we never reached the venue; say so rather than
    // reporting a healthy "0 quotes".
    if (succeeded === 0 && failed > 0) {
      throw new Error(`Kalshi: none of the ${failed} sports series could be read (${reasons}).`);
    }

    return quotes;
  }

  /**
   * Read one series either through the nested endpoint or the classic pair.
   *
   * A nested failure is contained to the series being read: its partial result
   * (if any) is discarded and the exact previous sweep replaces it, so the two
   * shapes can never be merged into duplicate quotes.
   */
  private async fetchSeries(
    series: string,
    nested: NestedCycleState,
    nestedRequested: boolean,
  ): Promise<SeriesSnapshot> {
    if (nestedRequested) {
      if (!nested.enabled) {
        nested.skipped += 1;
      } else {
        nested.attempted += 1;
        try {
          const snapshot = await this.fetchNestedEvents(series);
          nested.succeeded += 1;
          return snapshot;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          nested.fallback += 1;
          nested.firstReason ??= `${series}: ${reason}`;
          // One endpoint-level failure is enough for this cycle: do not make
          // every remaining series pay the same timeout before its fallback.
          nested.enabled = false;
          const [events, markets] = await Promise.all([
            this.fetchEvents(series),
            this.fetchMarkets(series),
          ]);
          return { events, markets };
        }
      }
    }

    const [events, markets] = await Promise.all([
      this.fetchEvents(series),
      this.fetchMarkets(series),
    ]);
    return { events, markets };
  }

  /**
   * One `/events` request per page with the venue's child markets embedded.
   * Every event must carry a real `markets` array: a missing field means the
   * flag was ignored or the response was truncated, which must fall back
   * rather than be reported as a healthy source with zero quotes.
   */
  private async fetchNestedEvents(
    series: string,
  ): Promise<{ events: KalshiEvent[]; markets: KalshiMarket[] }> {
    const events: KalshiEvent[] = [];
    const markets: KalshiMarket[] = [];
    const seenEvents = new Set<string>();
    const seenMarkets = new Set<string>();
    let cursor: string | undefined;

    for (let pageNumber = 0; pageNumber < NESTED_EVENTS_MAX_PAGES; pageNumber += 1) {
      const params = new URLSearchParams({
        series_ticker: series,
        status: 'open',
        limit: String(NESTED_EVENTS_PAGE_LIMIT),
        with_nested_markets: 'true',
      });
      if (cursor) params.set('cursor', cursor);
      const page = await this.requestJson<NestedEventsResponse>(
        `${BASE}/events?${params.toString()}`,
      );
      if (!page || !Array.isArray(page.events)) {
        throw new IncompleteNestedResponseError(`nested events for ${series} had no events array`);
      }

      for (const event of page.events) {
        if (!event || typeof event.event_ticker !== 'string' || event.event_ticker === '') {
          throw new IncompleteNestedResponseError(`nested events for ${series} had a malformed event`);
        }
        if (!Array.isArray(event.markets)) {
          throw new IncompleteNestedResponseError(
            `nested event ${event.event_ticker} had no markets array`,
          );
        }
        if (!seenEvents.has(event.event_ticker)) {
          seenEvents.add(event.event_ticker);
          events.push(event);
        }
        for (const market of event.markets) {
          if (!market || typeof market.ticker !== 'string' || market.ticker === '') {
            throw new IncompleteNestedResponseError(
              `nested event ${event.event_ticker} had a malformed market`,
            );
          }
          // A repeated cursor page must not duplicate a market.
          if (seenMarkets.has(market.ticker)) continue;
          seenMarkets.add(market.ticker);
          markets.push(market);
        }
      }

      cursor = page.cursor === undefined || page.cursor === '' ? undefined : page.cursor;
      if (!cursor) return { events, markets };
    }

    throw new IncompleteNestedResponseError(
      `nested events for ${series} still paginated after ${NESTED_EVENTS_MAX_PAGES} pages`,
    );
  }

  private async fetchEvents(series: string): Promise<KalshiEvent[]> {
    const params = new URLSearchParams({ series_ticker: series, status: 'open', limit: '200' });
    const page = await this.requestJson<EventsResponse>(`${BASE}/events?${params.toString()}`);
    return Array.isArray(page.events) ? page.events : [];
  }

  private async fetchMarkets(series: string): Promise<KalshiMarket[]> {
    const out: KalshiMarket[] = [];
    let cursor: string | undefined;
    let pages = 0;
    while (pages < MARKET_MAX_PAGES) {
      const params = new URLSearchParams({
        series_ticker: series,
        status: 'open',
        limit: String(MARKET_PAGE_LIMIT),
      });
      if (cursor) params.set('cursor', cursor);
      const page = await this.requestJson<MarketsResponse>(`${BASE}/markets?${params.toString()}`);
      const markets = Array.isArray(page.markets) ? page.markets : [];
      out.push(...markets);
      pages += 1;
      cursor = page.cursor;
      if (!cursor || markets.length === 0) break;
      await delay(config.http.politenessDelayMs);
    }
    return out;
  }

  /**
   * Turn one series' events + markets into role-tagged contract quotes.
   *
   * A fixture can be 2-way (home/away) or 3-way (home/draw/away). The declared
   * outcome set is derived from the markets that actually exist, so the engine
   * can require full coverage instead of guessing from whichever quotes arrived.
   */
  private async buildQuotes(
    events: KalshiEvent[],
    markets: KalshiMarket[],
    sport: string,
    series: string,
    now: Date,
  ): Promise<RawQuote[]> {
    const eventByTicker = new Map<string, KalshiEvent>();
    for (const event of events) {
      if (event.event_ticker) eventByTicker.set(event.event_ticker, event);
    }

    const marketsByEvent = new Map<string, KalshiMarket[]>();
    for (const market of markets) {
      if (!market.event_ticker) continue;
      if (market.mve_collection_ticker) continue; // combination product, not a fixture
      if (market.market_type !== 'binary') continue;
      if (!TRADEABLE.has(market.status)) continue;
      const list = marketsByEvent.get(market.event_ticker) ?? [];
      list.push(market);
      marketsByEvent.set(market.event_ticker, list);
    }

    const out: RawQuote[] = [];

    for (const [eventTicker, eventMarkets] of marketsByEvent) {
      // Volume guard: dead/near-zero books must not surface as tradeable
      // prediction-market legs. Synthetic fixtures that carry no volume field
      // at all are left untouched; a live Kalshi response always includes
      // volume_24h_fp (often "0.00" on brand new dead markets), so live dead
      // books are filtered while unit tests stay deterministic.
      const hasVolumeData = eventMarkets.some(
        (m) => m.volume_24h_fp !== undefined || m.yes_ask_size_fp !== undefined,
      );
      const eventVolumeUsd = eventMarkets.reduce((total, m) => total + Math.max(
        fp(m.volume_24h_fp) ?? 0,
        fp(m.volume_fp) ?? 0,
        fp(m.open_interest_fp) ?? 0,
        (fp(m.yes_ask_size_fp) ?? 0) * (fp(m.yes_ask_dollars) ?? 0),
      ), 0);
      if (hasVolumeData && eventVolumeUsd < config.engine.minKalshiNotionalUsd) continue;

      const event = eventByTicker.get(eventTicker);
      const title = cleanEventTitle(event?.title ?? eventTicker);
      const participants = splitParticipants(title);
      if (participants.length !== 2) continue;

      /*
       * A postponed game keeps its original ticker timestamp. If the ticker
       * start is already in the past, ask Kalshi's sports milestone for the
       * actual current start_date. This is what makes a rescheduled CS2 match
       * comparable to the bookmaker lines instead of being dropped as stale.
       */
      const firstTicker = eventMarkets[0]?.ticker;
      const tickerStart = firstTicker ? tickerStartTime(firstTicker) : null;
      const tickerStartMs = tickerStart ? Date.parse(tickerStart) : Number.NaN;
      const startOverride = sport === 'esports' &&
        (!Number.isFinite(tickerStartMs) || tickerStartMs <= now.getTime())
        ? await this.milestoneStart(eventTicker, now)
        : null;

      // Resolve each market's outcome to a home / draw / away role.
      interface Resolved {
        market: KalshiMarket;
        role: 'home' | 'draw' | 'away';
        ask: number;
      }
      const resolved: Resolved[] = [];

      for (const market of eventMarkets) {
        const ask = fp(market.yes_ask_dollars);
        if (ask === null) continue;

        const label = (market.yes_sub_title ?? market.title ?? '').trim();
        let role: 'home' | 'draw' | 'away' | null = null;

        if (/\b(tie|draw)\b/i.test(label) || /\b(tie|draw)\b/i.test(market.title ?? '')) {
          role = 'draw';
        } else {
          const index = matchParticipant(label, participants);
          if (index === 0) role = 'home';
          else if (index === 1) role = 'away';
        }
        // A market we cannot place is skipped rather than guessed, so the
        // outcome set stays honest (an unplaced leg makes it incomplete).
        if (!role) continue;
        resolved.push({ market, role, ask });
      }

      if (resolved.length < 2) continue;

      const roles = [...new Set(resolved.map((r) => r.role))];
      if (roles.length !== resolved.length) continue; // duplicate role mapping, ambiguous
      const declared = roles.includes('draw') ? ['home', 'draw', 'away'] : ['home', 'away'];
      // Only publish a fixture when the outcome set is complete; a partial 1X2
      // would be indistinguishable from a 2-way market to the engine.
      if (declared.some((r) => !roles.includes(r as 'home' | 'draw' | 'away'))) continue;

      const hasDraw = roles.includes('draw');
      const marketTitle = hasDraw ? 'Match Winner (1X2)' : 'Match Winner (12)';
      const competition = event?.product_metadata?.competition ?? null;
      const eventUrl =
        `https://kalshi.com/markets/${series.toLowerCase()}/${eventTicker.toLowerCase()}`;

      for (const entry of resolved) {
        const { market, role, ask } = entry;
        const payout = fp(market.notional_value_dollars) ?? 1;
        if (ask >= payout) continue;
        /*
         * Kickoff. The ticker is authoritative when it carries a time. Soccer
         * tickers do not (`KXUCLGAME-26OCT21LILGAL` has only a date), and there
         * `occurrence_datetime` is the END of the event window, not the start:
         * verified against UCL, UEL, Ligue 1 and Eliteserien, all exactly three
         * hours late. Using it as the kickoff silently killed every cross-venue
         * soccer match (a 3h gap never passes the 30-minute window).
         */
        const startTime =
          startOverride ??
          tickerStartTime(market.ticker) ??
          shiftFromEventWindow(market.occurrence_datetime, sport) ??
          shiftFromEventWindow(market.expected_expiration_time, sport) ??
          event?.strike_date ??
          market.occurrence_datetime ??
          market.expected_expiration_time ??
          market.close_time ??
          market.open_time;

        out.push({
          sourceId: this.id,
          externalEventId: eventTicker,
          externalMarketId: market.ticker,
          externalOutcomeId: `${market.ticker}:${role}`,
          rawEventTitle: title,
          rawMarketTitle: marketTitle,
          rawOutcomeLabel: role,
          rawValue: ask,
          oddsType: 'contract_price',
          side: 'yes',
          currency: 'USD',
          commissionRate: 0,
          liquidity: fp(market.yes_ask_size_fp) ?? undefined,
          eventUrl,
          sourceUpdatedAt: undefined,
          marketStatus: 'open',
          priceSide: 'ask',
          metadata: {
            venue: 'kalshi',
            ticker: market.ticker,
            payout,
            role,
            startTime,
            closeTime: market.close_time,
            openTime: market.open_time,
            sport,
            league: competition,
            eventUrl,
            /*
             * The venue's own wording, kept for the engine's market-scope guard:
             * Kalshi titles a playoff game "Game 5: Tampa Bay vs Cleveland", and
             * a series market would say so only in these fields. rawMarketTitle
             * is normalised to "Match Winner (12)", so without them the guard
             * would be blind for this source.
             */
            title: event?.title ?? undefined,
            subTitle: event?.sub_title ?? undefined,
            yesSubTitle: market.yes_sub_title ?? undefined,
            noSubTitle: market.no_sub_title ?? undefined,
            volume24h: fp(market.volume_24h_fp),
            /*
             * Traded volume of THIS market in USD. Kalshi reports contracts
             * (each worth `payout`, normally $1), so contracts x payout is the
             * dollar figure. Lifetime volume is the better proxy for "has this
             * market ever traded"; the 24h figure is often 0.00 on a market that
             * is quiet today but real.
             */
            volumeUsd: Math.max(
              fp(market.volume_24h_fp) ?? 0,
              fp(market.volume_fp) ?? 0,
            ) * payout,
            // Kalshi's taker fee is the 7c quadratic 0.07 * p * (1 - p), now
            // modelled explicitly by the engine, so it is not flagged unknown.
            feesEnabled: false,
            feeModeled: true,
            // Kalshi's published taker factor for standard markets. The order
            // fee is rounded up to the micro-dollar; that per-order rounding is
            // not modelled here, so very small orders can cost slightly more.
            takerFeeRate: 0.07,
            takerFeeExponent: 1,
            outcomes: declared,
            // Real participant for this role, used to detect inverted
            // home/away ordering between venues.
            competitorName:
              role === 'draw' ? null
                : role === 'home' ? participants[0]
                  : participants[1],
          },
        });
      }
    }

    return out;
  }

  async checkConnection(now: Date): Promise<SourceHealth> {
    const started = Date.now();
    try {
      await fetchJson<MarketsResponse>(`${BASE}/markets?limit=1`, { source: 'kalshi' });
      return {
        sourceId: this.id,
        displayName: this.displayName,
        kind: this.kind,
        status: 'connected',
        statusReason: 'Official Kalshi API reachable.',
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
      const message = err instanceof Error ? err.message : 'unknown error';
      return {
        sourceId: this.id,
        displayName: this.displayName,
        kind: this.kind,
        status: 'degraded',
        statusReason: `Official endpoint not reachable from this host: ${message}`,
        officiallyConnected: false,
        lastFetchAt: now.toISOString(),
        lastSuccessAt: null,
        latencyMs: Date.now() - started,
        quotesLastRun: 0,
        errorCount: 1,
        lastError: message,
        isDemo: false,
        baseUrl: this.baseUrl,
        docsUrl: this.docsUrl,
      };
    }
  }
}
