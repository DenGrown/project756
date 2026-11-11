import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { canonicalSport } from '../normalization/sports.js';
import { log } from '../monitoring/logger.js';
import { minimizeScraperWindow, scraperWindowArgs } from '../session/window.js';
import {
  BETBOOM_MATCH_WINNER_GROUP,
  BetBoomTreeState,
  betBoomMatchQuotes,
  buildBetBoomAllSubscription,
  buildBetBoomCatalogRequest,
  buildBetBoomSportTreeRequest,
  buildBetBoomTournamentRequest,
  decodeBetBoomFrame,
  type BetBoomDecodedFrame,
} from './betboom-protobuf.js';
import {
  BetBoomWebSocket,
  BetBoomWebSocketError,
  type BetBoomWebSocketOptions,
} from './betboom-ws.js';

/**
 * BetBoom (betboom.ru) — Sporthub white-label sportsbook, esports line.
 *
 * The odds are not a JSON API. The page opens one persistent Sporthub socket:
 *
 *   wss://ru-ws.sporthub.bet/api/tree_ws/v1?uuid=...
 *
 * and receives protobuf tree snapshots. The socket needs
 * `Origin: https://betboom.ru`; without it the server closes with
 * `3003 Access rejected`. It does not require cookies or an account.
 *
 * QRATOR protects the HTML/JSON surface, not the WebSocket. We still need the
 * HTML once to discover the tournament ids that the lazy widget has not
 * subscribed to yet, so catalog discovery uses a short-lived visible Chromium
 * (a human can clear the challenge if it appears). The odds themselves are then
 * read over the native Node TLS/WebSocket transport, with no browser and no
 * cookie replay.
 *
 * Only the full-match winner group 8489 is mapped. Map handicaps (8490), map
 * totals (8491), exact scores and kill props are deliberately ignored: their
 * settlement rules are not machine-readable and mixing them with a match
 * winner would manufacture false arbitrage.
 */

export const BETBOOM_WS_URL =
  'wss://ru-ws.sporthub.bet/api/tree_ws/v1?uuid=01a0d23a-f305-719c-bb3d-11c5bed388f1';
export const BETBOOM_ORIGIN = 'https://betboom.ru';
export const BETBOOM_BASE_URL = 'https://betboom.ru';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

export interface BetBoomSportDefinition {
  /** Sporthub sport id: 2 = Dota 2, 3 = CS2. */
  id: number;
  slug: string;
  game: string;
}

export const BETBOOM_SPORTS: readonly BetBoomSportDefinition[] = [
  { id: 3, slug: 'counter-strike-2', game: 'cs2' },
  { id: 2, slug: 'dota-2', game: 'dota-2' },
] as const;

/**
 * A dedicated profile keeps the QRATOR clearance after the first human check.
 * It is never the shared/stake/profile used by other venues. The live worker can
 * point at a separate copy with BETBOOM_LIVE_PROFILE_DIR when the prematch and
 * live processes run at the same time.
 */
function defaultCatalogProfileDir(profileDir?: string): string {
  if (profileDir) return resolve(profileDir);
  if (process.env.BETBOOM_PROFILE_DIR) return resolve(process.env.BETBOOM_PROFILE_DIR);
  const root = process.env.SCRAPE_PROFILE_DIR ?? './data/profiles';
  return resolve(join(root, 'betboom-en'));
}

export interface BetBoomCatalog {
  fetchedAt: string;
  source: 'browser' | 'env' | 'injected';
  /** sport id -> tournament ids. */
  tournaments: Map<number, number[]>;
  /** tournament id -> sport page slug. */
  sportByTournament: Map<number, string>;
}

export function buildBetBoomCatalog(
  entries: ReadonlyArray<{ sportId: number; sportSlug: string; tournamentIds: readonly number[] }>,
  source: BetBoomCatalog['source'] = 'injected',
  fetchedAt = new Date().toISOString(),
): BetBoomCatalog {
  const tournaments = new Map<number, number[]>();
  const sportByTournament = new Map<number, string>();
  for (const entry of entries) {
    const ids = [...new Set(entry.tournamentIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    tournaments.set(entry.sportId, ids);
    for (const id of ids) sportByTournament.set(id, entry.sportSlug);
  }
  return { fetchedAt, source, tournaments, sportByTournament };
}

/** The lazy widget exposes tournament ids in the server-rendered sidebar. */
export function extractTournamentIdsFromHtml(html: string): number[] {
  const ids = new Set<number>();
  for (const match of html.matchAll(/tournament-trigger-(\d+)/g)) {
    const id = Number(match[1]);
    if (Number.isSafeInteger(id) && id > 0) ids.add(id);
  }
  for (const match of html.matchAll(/tournament-content-(\d+)/g)) {
    const id = Number(match[1]);
    if (Number.isSafeInteger(id) && id > 0) ids.add(id);
  }
  return [...ids];
}

function tournamentIdsFromEnv(): BetBoomCatalog | null {
  const entries: Array<{ sportId: number; sportSlug: string; tournamentIds: number[] }> = [];
  for (const sport of BETBOOM_SPORTS) {
    const envName = sport.game === 'cs2' ? 'BETBOOM_TOURNAMENTS_CS2' : 'BETBOOM_TOURNAMENTS_DOTA2';
    const raw = process.env[envName];
    if (!raw) continue;
    const ids = raw
      .split(/[,\s;]+/)
      .map((value) => Number(value.trim()))
      .filter((value) => Number.isSafeInteger(value) && value > 0);
    if (ids.length > 0) entries.push({ sportId: sport.id, sportSlug: sport.slug, tournamentIds: ids });
  }
  return entries.length > 0 ? buildBetBoomCatalog(entries, 'env') : null;
}

async function waitForTournamentList(page: import('playwright').Page, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let lastCount = 0;
  while (Date.now() < deadline) {
    lastCount = await page.locator('[id^="tournament-trigger-"]').count().catch(() => 0);
    if (lastCount > 0) return lastCount;
    await page.waitForTimeout(1_000).catch(() => undefined);
  }
  return lastCount;
}

async function switchToAllTournaments(page: import('playwright').Page): Promise<void> {
  // The live route is selected automatically when a live match exists. The
  // "Все" link next to "Лайв" switches the same sport page to the full line,
  // which is where the server renders every tournament id.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const all = page.getByText('Все', { exact: true });
    if ((await all.count().catch(() => 0)) === 0) return;
    await all.first().click({ force: true, timeout: 10_000 }).catch(() => undefined);
    await page.waitForTimeout(5_000).catch(() => undefined);
    if (!page.url().includes('/live/')) return;
  }
}

async function readTournamentIds(page: import('playwright').Page): Promise<number[]> {
  const fromDom = await page
    .evaluate(() => [...document.querySelectorAll('[id^="tournament-trigger-"]')]
      .map((element) => element.id.replace('tournament-trigger-', '')))
    .catch(() => [] as string[]);
  const html = await page.content().catch(() => '');
  const ids = new Set<number>(extractTournamentIdsFromHtml(html));
  for (const value of fromDom) {
    const id = Number(value);
    if (Number.isSafeInteger(id) && id > 0) ids.add(id);
  }
  return [...ids];
}

export interface DiscoverBetBoomCatalogOptions {
  /** Defaults to visible Chromium; headless is often stopped by QRATOR. */
  headed?: boolean;
  timeoutMs?: number;
  perSportSettleMs?: number;
  /** Dedicated persistent profile; defaults to data/profiles/betboom-en. */
  profileDir?: string;
}

/**
 * Load the two esports pages in a dedicated Chromium profile and read every
 * tournament id the server rendered. The profile is only used by this adapter
 * (never the shared venue profiles), keeps a QRATOR clearance after the first
 * human check, and the browser is closed immediately after the ids are read.
 */
export async function discoverBetBoomCatalog(
  options: DiscoverBetBoomCatalogOptions = {},
): Promise<BetBoomCatalog> {
  const timeoutMs = Math.max(10_000, options.timeoutMs ?? 90_000);
  const settleMs = Math.max(2_000, options.perSportSettleMs ?? 7_000);
  const headed = options.headed ?? process.env.BETBOOM_HEADLESS !== 'true';
  const profileDir = defaultCatalogProfileDir(options.profileDir);
  mkdirSync(profileDir, { recursive: true });
  const { chromium } = await import('playwright');
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: !headed,
    viewport: { width: 1440, height: 900 },
    locale: 'ru-RU',
    timezoneId: 'Europe/Moscow',
    userAgent: USER_AGENT,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      ...scraperWindowArgs(),
    ],
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `BetBoom catalog: could not open profile ${profileDir} (${message}). ` +
        'Another BetBoom browser may be using it; set BETBOOM_PROFILE_DIR to another directory.',
    );
  });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await minimizeScraperWindow(page);
    const entries: Array<{ sportId: number; sportSlug: string; tournamentIds: number[] }> = [];
    for (const sport of BETBOOM_SPORTS) {
      const url = `${BETBOOM_BASE_URL}/esport/${sport.slug}`;
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 70_000 });
      const visible = await waitForTournamentList(page, timeoutMs);
      if (visible > 0) await switchToAllTournaments(page);
      await page.waitForTimeout(settleMs);
      const ids = await readTournamentIds(page);
      if (ids.length === 0) {
        throw new Error(
          `BetBoom catalog: no tournament ids on ${sport.slug}; ` +
            'the page may be showing a QRATOR challenge. A visible browser can clear it once ' +
            `and the clearance is kept in ${profileDir}.`,
        );
      }
      entries.push({ sportId: sport.id, sportSlug: sport.slug, tournamentIds: ids });
      log.info('collector', 'betboom: catalog discovered', {
        sport: sport.slug,
        tournaments: ids.length,
        url: page.url(),
      });
    }
    return buildBetBoomCatalog(entries, 'browser');
  } finally {
    await context.close().catch(() => undefined);
  }
}

export interface BetBoomSocketLike {
  connect(): Promise<void>;
  send(payload: Buffer): void;
  ping?(): void;
  close(code?: number, reason?: string): void;
  readonly isOpen: boolean;
  readonly lastActivityAt: number;
}

export type BetBoomSocketFactory = (options: BetBoomWebSocketOptions) => BetBoomSocketLike;

export interface BetBoomTreeReadOptions {
  url?: string;
  origin?: string;
  userAgent?: string;
  connectTimeoutMs?: number;
  /** Hard deadline for the whole read. */
  waitMs?: number;
  /** Stop early after this much silence. */
  idleMs?: number;
  /** Gap between subscription frames. */
  subscribeGapMs?: number;
  socketFactory?: BetBoomSocketFactory;
}

const BETBOOM_LIVE_IDLE_DEFAULT_MS = 3_000;
const BETBOOM_LIVE_IDLE_MIN_MS = 500;

/**
 * `BETBOOM_LIVE_IDLE_MS` controls both the quiet-feed refresh and, unless
 * `BETBOOM_LIVE_REFRESH_MS` overrides it, the regular live refresh cadence.
 * A value below 500 ms is clamped; a missing/non-numeric value keeps 3000 ms.
 */
export function resolveBetBoomLiveIdleMs(
  raw: string | undefined = process.env.BETBOOM_LIVE_IDLE_MS,
): number {
  if (raw === undefined || raw.trim() === '') return BETBOOM_LIVE_IDLE_DEFAULT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return BETBOOM_LIVE_IDLE_DEFAULT_MS;
  return Math.max(BETBOOM_LIVE_IDLE_MIN_MS, value);
}

/** `BETBOOM_CATALOG_BACKGROUND=true` enables the non-blocking live catalogue. */
export function betBoomCatalogBackground(
  raw: string | undefined = process.env.BETBOOM_CATALOG_BACKGROUND,
): boolean {
  return /^(1|true|yes|on)$/i.test((raw ?? '').trim());
}

export interface BetBoomTreeReadResult {
  state: BetBoomTreeState;
  frames: number;
  bytes: number;
  matches: number;
  tournaments: number;
  errors: string[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function allTournamentIds(catalog: BetBoomCatalog): number[] {
  const ids = new Set<number>();
  for (const list of catalog.tournaments.values()) {
    for (const id of list) ids.add(id);
  }
  return [...ids];
}

/** Open one socket, subscribe to every known tournament and collect frames. */
export async function readBetBoomTree(
  catalog: BetBoomCatalog,
  options: BetBoomTreeReadOptions = {},
): Promise<BetBoomTreeReadResult> {
  const waitMs = Math.max(1_000, options.waitMs ?? 18_000);
  const idleMs = Math.max(500, options.idleMs ?? 3_000);
  const gapMs = Math.max(20, options.subscribeGapMs ?? 90);
  const state = new BetBoomTreeState();
  const errors: string[] = [];
  let frames = 0;
  let bytes = 0;
  let lastFrameAt = Date.now();
  let closed = false;

  const socket = (options.socketFactory ?? ((socketOptions) => new BetBoomWebSocket(socketOptions)))({
    url: options.url ?? BETBOOM_WS_URL,
    origin: options.origin ?? BETBOOM_ORIGIN,
    userAgent: options.userAgent ?? USER_AGENT,
    connectTimeoutMs: options.connectTimeoutMs ?? 15_000,
    onMessage: (payload) => {
      frames += 1;
      bytes += payload.length;
      lastFrameAt = Date.now();
      try {
        const decoded = decodeBetBoomFrame(payload, {
          receivedAt: new Date(),
          tournamentSports: catalog.sportByTournament,
        });
        state.apply(decoded);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    },
    onError: (error) => {
      if (!closed) errors.push(error.message);
    },
    onClose: () => {
      closed = true;
    },
  });

  try {
    await socket.connect();
    socket.send(buildBetBoomAllSubscription());
    await sleep(gapMs);
    socket.send(buildBetBoomAllSubscription());
    await sleep(gapMs);
    socket.send(buildBetBoomCatalogRequest());
    await sleep(Math.max(120, gapMs * 2));

    const tournamentIds = allTournamentIds(catalog);
    for (const tournamentId of tournamentIds) {
      socket.send(buildBetBoomTournamentRequest({ tournamentId }));
      await sleep(gapMs);
    }

    const started = Date.now();
    while (Date.now() - started < waitMs) {
      if (closed) break;
      if (Date.now() - lastFrameAt >= idleMs && frames > 0) break;
      await sleep(100);
    }
  } finally {
    closed = true;
    socket.close();
  }

  return {
    state,
    frames,
    bytes,
    matches: state.size,
    tournaments: allTournamentIds(catalog).length,
    errors,
  };
}

/* ------------------------------------------------------------------ */
/* Shared catalog cache                                                */
/* ------------------------------------------------------------------ */

let sharedCatalog: BetBoomCatalog | null = null;
let sharedCatalogAt = 0;

function envNumber(name: string, fallback: number, minimum: number): number {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) && value >= minimum ? value : fallback;
}

function catalogTtlMs(): number {
  return envNumber('BETBOOM_CATALOG_TTL_MS', 600_000, 30_000);
}

export async function loadBetBoomCatalog(
  force = false,
  profileDir?: string,
): Promise<BetBoomCatalog> {
  const now = Date.now();
  if (!force && sharedCatalog && now - sharedCatalogAt < catalogTtlMs()) return sharedCatalog;
  const fromEnv = tournamentIdsFromEnv();
  if (fromEnv) {
    sharedCatalog = fromEnv;
    sharedCatalogAt = now;
    return fromEnv;
  }
  const catalog = await discoverBetBoomCatalog({ profileDir });
  sharedCatalog = catalog;
  sharedCatalogAt = now;
  return catalog;
}

export function resetBetBoomCatalogCache(): void {
  sharedCatalog = null;
  sharedCatalogAt = 0;
}

/* ------------------------------------------------------------------ */
/* Live feed                                                           */
/* ------------------------------------------------------------------ */

export interface BetBoomLiveFeedOptions {
  catalog?: BetBoomCatalog;
  catalogProvider?: () => Promise<BetBoomCatalog>;
  /** Separate profile from the prematch process, when set. */
  catalogProfileDir?: string;
  /** Do not reopen Chromium more often than this after a catalog failure. */
  catalogRetryMs?: number;
  url?: string;
  origin?: string;
  userAgent?: string;
  connectTimeoutMs?: number;
  /** Re-request every tournament tree at this cadence. */
  refreshMs?: number;
  /** Refresh a quiet feed after this much silence (min 500 ms). */
  idleMs?: number;
  /**
   * Serve the cached catalogue (or an empty one) immediately and refresh it in
   * the background. Off by default: the cold catalogue may wait for Chromium.
   */
  catalogBackground?: boolean;
  /** Return no quotes if the last frame is older than this. */
  maxStaleMs?: number;
  /** Reject a venue-side quote older than this, even if the feed still holds it. */
  maxQuoteAgeMs?: number;
  /** First frame wait when a new socket has just been opened. */
  firstFrameTimeoutMs?: number;
  socketFactory?: BetBoomSocketFactory;
  subscribeGapMs?: number;
}

export interface BetBoomLiveFeedStats {
  connected: boolean;
  subscribedTournaments: number;
  frames: number;
  matches: number;
  /** Matches the feed itself marks in-play (non-empty score). */
  liveMatches: number;
  lastFrameAt: string | null;
  lastMatchAt: string | null;
  lastRefreshAt: string | null;
  reconnects: number;
}

/**
 * Final live-quote guard. `BetBoomTreeState` already requires a venue score
 * and both match-winner sides, but the feed repeats the checks at its boundary:
 * a quote is publishable only as a complete two-sided pair with a non-empty
 * live score, decimal odds > 1 and no venue-side lock flag. This never changes
 * market mapping; it only refuses a malformed/incomplete/locked pair.
 */
export function validBetBoomLiveQuotes(
  quotes: readonly RawQuote[],
  now?: Date,
  maxQuoteAgeMs = 20_000,
): RawQuote[] {
  const byEvent = new Map<string, RawQuote[]>();
  for (const quote of quotes) {
    const list = byEvent.get(quote.externalEventId);
    if (list) list.push(quote);
    else byEvent.set(quote.externalEventId, [quote]);
  }
  const out: RawQuote[] = [];
  for (const list of byEvent.values()) {
    if (list.length !== 2) continue;
    const roles = new Set(list.map((quote) => quote.metadata?.role));
    if (!roles.has('home') || !roles.has('away')) continue;
    const valid = list.every((quote) => {
      const score = quote.metadata?.liveScore;
      const value = Number(quote.rawValue);
      /*
       * A closed/suspended market stops sending odds updates but the feed
       * retains the last pair. `observedAt` is rewritten by the worker on
       * every poll, so it cannot prove freshness. The venue-side timestamp is
       * the only safe age marker; reject the pair when it is older than the
       * live quote horizon.
       */
      const sourceUpdated = Date.parse(quote.sourceUpdatedAt ?? '');
      const fresh = now === undefined
        || (Number.isFinite(sourceUpdated)
          && now.getTime() - sourceUpdated <= Math.max(1_000, maxQuoteAgeMs));
      return quote.metadata?.isLive === true
        && quote.metadata?.betboomAvailable !== false
        && typeof score === 'string'
        && score.trim() !== ''
        && Number.isFinite(value)
        && value > 1
        && fresh;
    });
    if (valid) out.push(...list);
  }
  return out;
}

/**
 * Persistent live feed. The live worker polls `quotes()` frequently; each call
 * is cheap and only re-requests the tournament trees every `refreshMs`.
 */
export class BetBoomLiveFeed {
  private catalog: BetBoomCatalog | null;
  private catalogAt: number;
  private catalogFailureAt = 0;
  private catalogFailure: Error | null = null;
  private catalogRefresh: Promise<void> | null = null;
  private emptyCatalog: BetBoomCatalog | null = null;
  private socket: BetBoomSocketLike | null = null;
  private readonly state = new BetBoomTreeState();
  private readonly idleMs: number;
  private readonly refreshMs: number;
  private readonly maxQuoteAgeMs: number;
  private readonly catalogBackground: boolean;
  private connecting: Promise<void> | null = null;
  private firstFrameWaiters: Array<() => void> = [];
  private lastFrameAt = 0;
  private lastMatchAt = 0;
  private lastRefreshAt = 0;
  private frames = 0;
  private reconnects = 0;
  private disposed = false;

  constructor(private readonly options: BetBoomLiveFeedOptions = {}) {
    this.catalog = options.catalog ?? null;
    this.catalogAt = this.catalog ? Date.now() : 0;
    const idle = options.idleMs ?? resolveBetBoomLiveIdleMs();
    this.idleMs = Math.max(500, Number.isFinite(idle) ? idle : resolveBetBoomLiveIdleMs());
    const refresh = options.refreshMs ?? this.idleMs;
    this.refreshMs = Math.max(500, Number.isFinite(refresh) ? refresh : this.idleMs);
    this.maxQuoteAgeMs = Math.max(
      2_000,
      Number(options.maxQuoteAgeMs ?? envNumber('BETBOOM_LIVE_MAX_QUOTE_AGE_MS', 20_000, 2_000)),
    );
    this.catalogBackground = options.catalogBackground ?? betBoomCatalogBackground();
  }

  private async getCatalog(): Promise<BetBoomCatalog> {
    if (this.catalog && Date.now() - this.catalogAt < catalogTtlMs()) return this.catalog;
    if (this.catalogBackground) {
      this.refreshCatalogInBackground();
      /*
       * The sport-tree request (sent by `ensureSocket`) carries the live block
       * without the HTML catalogue. Returning the last catalogue or an empty
       * one here keeps the live loop moving while Chromium discovers ids.
       */
      return this.catalog ?? this.catalogFallback();
    }
    const retryMs = Math.max(10_000, this.options.catalogRetryMs ?? 60_000);
    if (this.catalogFailure && Date.now() - this.catalogFailureAt < retryMs) {
      return this.catalog ?? this.catalogFallback();
    }
    try {
      this.catalog = this.options.catalogProvider
        ? await this.options.catalogProvider()
        : await loadBetBoomCatalog(false, this.options.catalogProfileDir);
      this.catalogAt = Date.now();
      this.catalogFailure = null;
      this.catalogFailureAt = 0;
      return this.catalog;
    } catch (error) {
      this.catalogFailure = error instanceof Error ? error : new Error(String(error));
      this.catalogFailureAt = Date.now();
      /*
       * The live feed itself does not need the HTML catalogue: the sport-tree
       * request returns the in-play block over the WebSocket, which QRATOR does
       * not protect. Keep the last known catalogue when one exists and fall
       * back to an empty one otherwise, instead of killing the live contour
       * because a browser profile could not be opened.
       */
      log.warn('collector', 'betboom live: catalogue unavailable, using sport-tree feed', {
        error: this.catalogFailure.message,
      });
      return this.catalog ?? this.catalogFallback();
    }
  }

  private catalogFallback(): BetBoomCatalog {
    this.emptyCatalog ??= buildBetBoomCatalog([], 'injected');
    return this.emptyCatalog;
  }

  /**
   * Kick off at most one catalogue discovery. The promise is deliberately not
   * awaited by `getCatalog()`: Chromium may take ~30 s on a cold profile and
   * the socket's sport-tree request already provides the live matches.
   */
  private refreshCatalogInBackground(): void {
    if (this.catalogRefresh || this.disposed) return;
    const retryMs = Math.max(10_000, this.options.catalogRetryMs ?? 60_000);
    if (this.catalogFailure && Date.now() - this.catalogFailureAt < retryMs) return;
    const startedAt = Date.now();
    this.catalogRefresh = (async () => {
      try {
        const catalog = this.options.catalogProvider
          ? await this.options.catalogProvider()
          : await loadBetBoomCatalog(false, this.options.catalogProfileDir);
        if (this.disposed) return;
        this.catalog = catalog;
        this.catalogAt = Date.now();
        this.catalogFailure = null;
        this.catalogFailureAt = 0;
        log.info('collector', 'betboom live: catalogue refreshed in background', {
          tournaments: allTournamentIds(catalog).length,
          elapsedMs: Date.now() - startedAt,
        });
        // The socket may already be live on sport trees only. Add the
        // tournament subscriptions now that their ids are known.
        if (this.socket?.isOpen) this.refresh(catalog);
      } catch (error) {
        this.catalogFailure = error instanceof Error ? error : new Error(String(error));
        this.catalogFailureAt = Date.now();
        log.warn('collector', 'betboom live: background catalogue failed, using sport-tree feed', {
          error: this.catalogFailure.message,
        });
      } finally {
        this.catalogRefresh = null;
      }
    })();
  }

  /** Decode one frame; also the deterministic seam used by tests. */
  ingest(payload: Buffer, receivedAt: Date = new Date()): BetBoomDecodedFrame {
    const catalog = this.catalog;
    const decoded = decodeBetBoomFrame(payload, {
      receivedAt,
      tournamentSports: catalog?.sportByTournament,
    });
    this.state.apply(decoded, receivedAt);
    this.frames += 1;
    this.lastFrameAt = receivedAt.getTime();
    if (decoded.matches.length > 0) {
      this.lastMatchAt = receivedAt.getTime();
      const waiters = this.firstFrameWaiters;
      this.firstFrameWaiters = [];
      for (const resolveFirst of waiters) resolveFirst();
    }
    return decoded;
  }

  async quotes(now: Date): Promise<RawQuote[]> {
    const catalog = await this.getCatalog();
    await this.ensureSocket(catalog);
    if (this.lastMatchAt === 0) {
      await this.waitForFirstFrame(Math.max(500, this.options.firstFrameTimeoutMs ?? 4_000));
    }
    const maxStaleMs = Math.max(2_000, this.options.maxStaleMs ?? 20_000);
    if (this.lastMatchAt === 0 || now.getTime() - this.lastMatchAt > maxStaleMs) {
      if (this.socket) {
        this.reconnects += 1;
        this.socket.close();
        this.socket = null;
        this.connecting = null;
        this.state.clear();
        this.lastFrameAt = 0;
        this.lastMatchAt = 0;
      }
      return [];
    }
    const quiet = this.lastFrameAt > 0 && now.getTime() - this.lastFrameAt >= this.idleMs;
    if (quiet || now.getTime() - this.lastRefreshAt >= this.refreshMs) this.refresh(catalog);
    return validBetBoomLiveQuotes(
      this.state.quotes(now, {
        live: true,
        tournamentSports: catalog.sportByTournament,
      }),
      now,
      this.maxQuoteAgeMs,
    );
  }

  stats(): BetBoomLiveFeedStats {
    return {
      connected: this.socket?.isOpen === true,
      subscribedTournaments: this.catalog ? allTournamentIds(this.catalog).length : 0,
      frames: this.frames,
      matches: this.state.size,
      liveMatches: this.state.all().filter((match) => match.score.trim() !== '').length,
      lastFrameAt: this.lastFrameAt > 0 ? new Date(this.lastFrameAt).toISOString() : null,
      lastMatchAt: this.lastMatchAt > 0 ? new Date(this.lastMatchAt).toISOString() : null,
      lastRefreshAt: this.lastRefreshAt > 0 ? new Date(this.lastRefreshAt).toISOString() : null,
      reconnects: this.reconnects,
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.socket?.close();
    this.socket = null;
    this.connecting = null;
    this.state.clear();
    this.lastFrameAt = 0;
    this.lastMatchAt = 0;
  }

  private waitForFirstFrame(timeoutMs: number): Promise<void> {
    return new Promise((resolveFirst) => {
      const timer = setTimeout(() => {
        this.firstFrameWaiters = this.firstFrameWaiters.filter((waiter) => waiter !== done);
        resolveFirst();
      }, timeoutMs);
      const done = (): void => {
        clearTimeout(timer);
        resolveFirst();
      };
      if (this.lastMatchAt > 0) {
        done();
        return;
      }
      this.firstFrameWaiters.push(done);
    });
  }

  private async ensureSocket(catalog: BetBoomCatalog): Promise<void> {
    if (this.socket?.isOpen) return;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const factory = this.options.socketFactory ??
        ((socketOptions) => new BetBoomWebSocket(socketOptions));
      const socket = factory({
        url: this.options.url ?? BETBOOM_WS_URL,
        origin: this.options.origin ?? BETBOOM_ORIGIN,
        userAgent: this.options.userAgent ?? USER_AGENT,
        connectTimeoutMs: this.options.connectTimeoutMs ?? 15_000,
        onMessage: (payload) => {
          this.ingest(payload);
        },
        onClose: () => {
          if (this.socket === socket) this.socket = null;
        },
        onError: (error) => {
          log.warn('collector', 'betboom live: socket error', { error: error.message });
        },
      });
      await socket.connect();
      this.socket = socket;
      this.state.clear();
      this.lastFrameAt = 0;
      this.lastMatchAt = 0;
      await this.sendSubscriptions(catalog);
      // Start the refresh clock after the initial burst; otherwise a cold
      // subscription can immediately look "idle" and duplicate every request.
      this.lastRefreshAt = Date.now();
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async sendSubscriptions(catalog: BetBoomCatalog): Promise<void> {
    const socket = this.socket;
    if (!socket?.isOpen) return;
    const gap = Math.max(20, this.options.subscribeGapMs ?? 90);
    const tournamentIds = allTournamentIds(catalog);
    try {
      socket.send(buildBetBoomAllSubscription());
      await sleep(gap);
      socket.send(buildBetBoomCatalogRequest());
      await sleep(gap);
      /*
       * The line catalogue only names tournaments that exist in the line. A
       * live match can start in a tournament that is absent from it (observed:
       * 39714, 39574 and 39704 while the line catalogue had 39700/39668/39620).
       * The sport-tree request (root 7, mode 1) is what the site itself sends
       * for the esport page and it returns the current in-play block with
       * scores. Without it the socket can stay healthy for hours, receive only
       * prematch tournament snapshots and publish zero live quotes.
       */
      await this.sendSportTrees(socket, gap);
      for (const tournamentId of tournamentIds) {
        if (this.socket !== socket || !socket.isOpen) return;
        socket.send(buildBetBoomTournamentRequest({ tournamentId }));
        await sleep(gap);
      }
    } catch (error) {
      log.warn('collector', 'betboom live: subscription failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async sendSportTrees(socket: BetBoomSocketLike, gap: number): Promise<void> {
    for (const sport of BETBOOM_SPORTS) {
      if (this.socket !== socket || !socket.isOpen) return;
      socket.send(buildBetBoomSportTreeRequest({
        mode: 1,
        sportId: sport.id,
        page: 1,
      }));
      await sleep(gap);
    }
  }

  private refresh(catalog: BetBoomCatalog): void {
    this.lastRefreshAt = Date.now();
    const socket = this.socket;
    if (!socket?.isOpen) return;
    /*
     * Re-request the sport tree on every tick: new live matches appear in it
     * without a reconnect, and the tournament subscriptions are refreshed for
     * the line catalogue ids at the same time.
     */
    for (const sport of BETBOOM_SPORTS) {
      try {
        socket.send(buildBetBoomSportTreeRequest({ mode: 1, sportId: sport.id, page: 1 }));
      } catch {
        return;
      }
    }
    for (const tournamentId of allTournamentIds(catalog)) {
      try {
        socket.send(buildBetBoomTournamentRequest({ tournamentId }));
      } catch {
        return;
      }
    }
  }
}

let defaultLiveFeed: BetBoomLiveFeed | null = null;

function liveFeed(): BetBoomLiveFeed {
  if (!defaultLiveFeed) {
    const idleMs = resolveBetBoomLiveIdleMs();
    defaultLiveFeed = new BetBoomLiveFeed({
      catalogProvider: () => loadBetBoomCatalog(
        false,
        process.env.BETBOOM_LIVE_PROFILE_DIR,
      ),
      catalogProfileDir: process.env.BETBOOM_LIVE_PROFILE_DIR,
      idleMs,
      // `BETBOOM_LIVE_REFRESH_MS` remains the legacy explicit override; when it
      // is absent the new idle knob is also the regular refresh cadence.
      refreshMs: envNumber('BETBOOM_LIVE_REFRESH_MS', idleMs, 500),
      maxStaleMs: envNumber('BETBOOM_LIVE_MAX_STALE_MS', 20_000, 2_000),
      catalogBackground: betBoomCatalogBackground(),
    });
  }
  return defaultLiveFeed;
}

/** All currently live esports full-match-winner quotes, or [] when none. */
export async function fetchBetBoomLiveQuotes(now: Date): Promise<RawQuote[]> {
  return liveFeed().quotes(now);
}

export async function disposeBetBoomLiveFeed(): Promise<void> {
  await defaultLiveFeed?.dispose();
  defaultLiveFeed = null;
}

/* ------------------------------------------------------------------ */
/* Prematch adapter                                                    */
/* ------------------------------------------------------------------ */

export interface BetBoomAdapterOptions {
  catalogProvider?: () => Promise<BetBoomCatalog>;
  readTree?: (catalog: BetBoomCatalog, now: Date) => Promise<BetBoomTreeReadResult>;
  catalogTtlMs?: number;
}

export class BetBoomAdapter implements SourceAdapter {
  readonly id = 'betboom' as const;
  readonly displayName = 'BetBoom';
  readonly kind = 'browser_session' as const;
  /**
   * The odds feed is the venue's own page socket but is undocumented proto, so
   * this is not claimed as an official API integration.
   */
  readonly officiallySupported = false;
  readonly accessNote =
    'Sporthub tree_ws protobuf used by betboom.ru; Origin header required. ' +
    'Tournament ids come from a short-lived visible Chromium because QRATOR protects the HTML; no cookie replay.';
  readonly docsUrl = null;
  readonly baseUrl = BETBOOM_BASE_URL;
  readonly currency = 'RUB';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;
  readonly probeable = false;

  private catalog: BetBoomCatalog | null = null;
  private catalogAt = 0;

  constructor(private readonly options: BetBoomAdapterOptions = {}) {}

  private async getCatalog(): Promise<BetBoomCatalog> {
    const ttl = Math.max(30_000, this.options.catalogTtlMs ?? catalogTtlMs());
    if (this.catalog && Date.now() - this.catalogAt < ttl) return this.catalog;
    const catalog = this.options.catalogProvider
      ? await this.options.catalogProvider()
      : await loadBetBoomCatalog();
    this.catalog = catalog;
    this.catalogAt = Date.now();
    return catalog;
  }

  private readTree(catalog: BetBoomCatalog, now: Date): Promise<BetBoomTreeReadResult> {
    return this.options.readTree
      ? this.options.readTree(catalog, now)
      : readBetBoomTree(catalog);
  }

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    const catalog = await this.getCatalog();
    const result = await this.readTree(catalog, now);
    const quotes = result.state
      .quotes(now, { live: false, tournamentSports: catalog.sportByTournament })
      .filter((quote) => {
        const sport = canonicalSport(quote.metadata?.sport);
        const value = Number(quote.rawValue);
        return sport === 'esports' && Number.isFinite(value) && value > 1;
      });
    if (quotes.length === 0) {
      throw new Error(
        `BetBoom: no prematch match-winner quotes ` +
          `(frames=${result.frames}, matches=${result.matches}, tournaments=${result.tournaments}` +
          `${result.errors.length ? `, errors=${result.errors.slice(0, 2).join('; ')}` : ''})`,
      );
    }
    log.info('collector', 'betboom: prematch read', {
      quotes: quotes.length,
      matches: result.matches,
      tournaments: result.tournaments,
      frames: result.frames,
      bytes: result.bytes,
    });
    return quotes;
  }

  async checkConnection(now: Date): Promise<SourceHealth> {
    /*
     * Browser-session sources are deliberately not probeable: the only honest
     * signal is a full read (catalog + WS). A handshake probe would report a
     * connected source even when QRATOR blocks the catalog, so it must not
     * claim health it did not observe.
     */
    return {
      sourceId: this.id,
      displayName: this.displayName,
      kind: this.kind,
      status: 'degraded',
      statusReason: 'BetBoom browser/WS source; health is decided by the next scrape.',
      officiallyConnected: false,
      lastFetchAt: now.toISOString(),
      lastSuccessAt: null,
      latencyMs: null,
      quotesLastRun: 0,
      errorCount: 0,
      lastError: null,
      isDemo: false,
      baseUrl: this.baseUrl,
      docsUrl: null,
    };
  }

  async dispose(): Promise<void> {
    this.catalog = null;
  }
}

/**
 * The adapter is intentionally not registered in the shared registry by this
 * change. The integration owner must add `betboom` to `SourceId`, the registry,
 * onboarding and the live-worker's native branch.
 */
export const BETBOOM_SOURCE_ID = 'betboom' as const;

/** Exposed for the integration tests and for the live worker's diagnostics. */
export const BETBOOM_QUOTE_SCOPE = {
  groupId: BETBOOM_MATCH_WINNER_GROUP,
  market: 'match_winner',
  outcomes: ['home', 'away'] as const,
};

/** Re-exported so a caller does not need two imports. */
export { BetBoomWebSocketError };
export type { BetBoomDecodedFrame };
export { betBoomMatchQuotes };
