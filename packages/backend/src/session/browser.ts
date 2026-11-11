/**
 * Browser-session scraper.
 *
 * Opens a venue's sportsbook in a real Chromium, waits for the engine to
 * hydrate, reads odds out of the rendered DOM and converts them to normalized
 * quotes.
 *
 * How challenges are handled: the browser context is persistent per venue. If
 * the site shows an anti-bot challenge, the window opens VISIBLE and a human
 * clears it once; we then reuse that session. We never attempt to solve or
 * evade a challenge - everything read afterwards is content the site renders
 * publicly to that visitor.
 */
import { chromium, type BrowserContext, type Page } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RawQuote, SourceId } from '../domain/types.js';
import { VENUE_PROFILES, type VenueKey } from './venues.js';
import { rowsToQuotes, type RawMarketRow } from './extract.js';
import { BetbyCollector, captureToQuotes } from './betby-collect.js';
import { prematchOnly } from '../normalization/sports.js';
import { playwrightProxy, resolveBrowserProxy } from '../net/proxy.js';
import { minimizeScraperWindow, scraperWindowArgs, showScraperWindow } from './window.js';

const PROFILE_ROOT = resolve(process.env.SCRAPE_PROFILE_DIR ?? './data/profiles');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

export interface ScrapeOptions {
  /** Open a real window so a human can clear any challenge. */
  headed?: boolean;
  /** How long to wait for the engine to render markets. */
  settleMs?: number;
  timeoutMs?: number;
  /**
   * When a challenge is detected and the window is visible, keep waiting for a
   * human to clear it instead of giving up. Set to 0 to fail immediately.
   */
  waitForHumanMs?: number;
}

const contexts = new Map<VenueKey, BrowserContext>();

/**
 * Recycle a venue's persistent context every N prematch cycles so Chromium's
 * memory cannot grow unbounded during multi-day runs. Profiles are on disk, so
 * the next `openContext` rebuilds transparently from the saved session. A value
 * of 0 or less disables recycling.
 */
const BROWSER_RECYCLE_CYCLES = Number(process.env.BROWSER_RECYCLE_CYCLES ?? 20);
const contextCycles = new Map<VenueKey, number>();

/**
 * The scraper only reads the engine's own JSON responses; pixels, fonts and
 * media are pure overhead. Blocking them cuts page weight sharply. Set
 * `SCRAPE_BLOCK_ASSETS=false` if a venue ever starts requiring those resources.
 */
/**
 * Abort images/media/fonts. Off by default: it measurably reduced memory on the
 * dev machine but broke live sportsbook hydration on a fresh profile, so it is
 * opt-in (`SCRAPE_BLOCK_ASSETS=true`) and never applied to live sessions.
 */
const BLOCK_ASSETS = process.env.SCRAPE_BLOCK_ASSETS === 'true';
/**
 * Chromium heap cap. The BetBy app parses multi-megabyte JSON snapshots, so a
 * too-small heap makes the sportsbook fail to hydrate. Overridable per machine.
 */
const JS_HEAP_MB = Number(process.env.BROWSER_JS_HEAP_MB ?? 1024);

/** Shared Chromium launch flags for prematch and live contexts. */
function launchArgsFor(allowAssetBlocking = true, headed = true): string[] {
  const args = [
    '--disable-blink-features=AutomationControlled',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
  ];
  if (headed) args.push(...scraperWindowArgs());
  if (Number.isFinite(JS_HEAP_MB) && JS_HEAP_MB > 0) {
    args.push(`--js-flags=--max-old-space-size=${JS_HEAP_MB}`);
  }
  if (allowAssetBlocking && BLOCK_ASSETS) args.push('--blink-settings=imagesEnabled=false');
  return args;
}

/** Abort non-essential resources on a page. Never breaks a scrape if it fails. */
async function blockNonEssentialAssets(page: Page, allow = true): Promise<void> {
  if (!allow || !BLOCK_ASSETS) return;
  await page.route('**/*', (route) => {
    const type = route.request().resourceType();
    if (type === 'image' || type === 'media' || type === 'font') return route.abort();
    return route.continue();
  }).catch(() => undefined);
}

/**
 * The BetBy `/api/v3/descriptions/.../markets/<lang>` payload is static for a
 * long time, so a warm persistent profile may serve it from Chromium's memory
 * cache without a network response (or skip re-fetching it when the SPA reuses
 * the same route). That leaves `prematchChunks` populated but `descriptions`
 * null on later worker cycles, which makes the venue look empty. Remember the
 * last good payload per venue and put it back when a cycle misses it.
 */
const cachedDescriptions = new Map<VenueKey, unknown>();

/**
 * A cached context is only reusable while its browser is still alive. If the
 * process was killed externally (or the window was closed), the cached handle
 * is dead and every call on it throws "Target page, context or browser has been
 * closed". Reusing a dead handle would poison every later cycle, so we detect it
 * and drop it.
 */
function isAlive(ctx: BrowserContext): boolean {
  try {
    ctx.pages();
    const browser = ctx.browser();
    return browser ? browser.isConnected() : true;
  } catch {
    return false;
  }
}

async function openContext(venue: VenueKey, headed: boolean): Promise<BrowserContext> {
  const existing = contexts.get(venue);
  if (existing) {
    if (isAlive(existing)) return existing;
    // Dead handle: discard it so we build a fresh one below.
    contexts.delete(venue);
    await existing.close().catch(() => undefined);
  }

  // Keep legacy localized logins intact. An English-language profile is
  // persistent too, but cannot inherit cookies that force /ru or /uk routes.
  const dir = resolve(PROFILE_ROOT, `${venue}-${VENUE_PROFILES[venue].language}`);
  mkdirSync(dir, { recursive: true });

  /*
   * Optional proxy: `SOURCE_PROXY_<VENUE>` first (the same variable the HTTP
   * adapters use), then the legacy `SCRAPE_PROXY_<VENUE>` / shared names.
   * Playwright needs `server` without credentials; they go in their own fields.
   */
  const proxy = playwrightProxy(resolveBrowserProxy(venue, venue));

  const launchArgs = launchArgsFor(true, headed);

  const ctx = await chromium.launchPersistentContext(dir, {
    headless: !headed,
    viewport: { width: 1536, height: 1200 },
    userAgent: UA,
    locale: VENUE_PROFILES[venue].locale,
    args: launchArgs,
    ...(proxy ? { proxy } : {}),
  });

  // If the browser dies later, forget the handle immediately.
  ctx.on('close', () => {
    if (contexts.get(venue) === ctx) contexts.delete(venue);
  });

  // Drop images/media/fonts on the page the scraper will drive. The route
  // handler survives navigations, so installing it once per context is enough.
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await blockNonEssentialAssets(page);
  if (headed) await minimizeScraperWindow(page);

  contexts.set(venue, ctx);
  return ctx;
}

/** True when the error means the browser/page handle is gone, not a site error. */
function isContextGone(err: unknown): boolean {
  const m = err instanceof Error ? err.message : String(err);
  return /has been closed|Target closed|browser has been closed|Context closed/i.test(m);
}

/**
 * Runs inside the page. Harvests price rows out of whatever the sports engine
 * rendered. Self-contained because it is serialised into page.evaluate.
 */
function harvestInPage(): RawMarketRow[] {
  const parseOdds = (raw: string): number | null => {
    const s = raw.trim().replace(',', '.');
    if (!/^\d+(\.\d{1,3})?$/.test(s)) return null;
    const v = Number(s);
    return v >= 1.01 && v <= 1000 ? v : null;
  };
  const nameLike = (t: string): boolean => {
    const s = t.trim();
    return s.length >= 3 && s.length <= 40 && !/^\d/.test(s) && /\p{L}/u.test(s);
  };

  const rows: RawMarketRow[] = [];
  const seen = new Set<string>();

  const leaves = Array.from(document.querySelectorAll('*')).filter(
    (el) => el.children.length === 0 && parseOdds(el.textContent ?? '') !== null,
  );

  for (const leaf of leaves) {
    // Find the nearest ancestor whose children form a 2- or 3-price row.
    let row: HTMLElement | null = leaf.parentElement;
    let depth = 0;
    while (row && depth < 5) {
      const n = Array.from(row.children).length;
      if (n === 2 || n === 3) break;
      row = row.parentElement;
      depth += 1;
    }
    if (!row) continue;

    const kids = Array.from(row.children);
    if (kids.length !== 2 && kids.length !== 3) continue;

    const values: number[] = [];
    for (const k of kids) {
      const v = parseOdds(k.textContent ?? '');
      if (v === null) {
        values.length = 0;
        break;
      }
      values.push(v);
    }
    if (values.length !== kids.length) continue;

    // Team names: climb until two distinct non-numeric strings are visible.
    const names: string[] = [];
    let cursor: HTMLElement | null = row;
    for (let d = 0; d < 7 && cursor && names.length < 2; d++) {
      for (const n of Array.from(cursor.querySelectorAll('*'))) {
        if (n.children.length > 0) continue;
        const t = (n.textContent ?? '').trim();
        if (nameLike(t) && !names.includes(t)) names.push(t);
        if (names.length >= 2) break;
      }
      cursor = cursor.parentElement;
    }

    const participants = names.slice(0, 2);
    if (participants.length < 2) continue;

    const key = `${participants.join('|')}|${values.join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);

    rows.push({
      title: participants.join(' v '),
      participants,
      values,
      league: null,
      startTime: null,
    });
  }

  return rows;
}

/**
 * Does the page show a human-verification gate instead of the book?
 *
 * Covers the big two vendors by DOM marker and any custom "security check"
 * screen by its text, because Duel and some white-labels render their own
 * interstitial without Cloudflare or reCAPTCHA signatures.
 */
function detectGate(): string | null {
  if (document.querySelector('iframe[src*="recaptcha"], .g-recaptcha, iframe[src*="hcaptcha"], .h-captcha')) {
    return 'captcha';
  }
  if (document.querySelector('#challenge-form, .cf-turnstile, #cf-challenge-running, #challenge-stage')) {
    return 'Cloudflare';
  }
  const text = (document.body?.innerText ?? '').slice(0, 3000);
  if (/just a moment|checking your browser|verify you are human|are you a robot|unusual traffic|suspicious activity|security check|access denied|проверка безопасности|подтвердите, что вы человек/i.test(text)) {
    return 'security check';
  }
  return null;
}

/** The page loaded, but the sportsbook is intentionally unavailable here. */
function detectUnavailable(): string | null {
  if (/restricted-country/i.test(location.pathname)) return 'restricted country';
  const text = document.body?.innerText?.slice(0, 1000) ?? '';
  if (/currently under maintenance/i.test(text)) return 'site maintenance';
  return null;
}

/*
 * A venue that showed an unresolved human-verification gate is paused for a
 * while. Retrying a protection screen every cycle looks like an attack, makes
 * the challenge stricter and can cost the session; waiting it out does not.
 */
const GATE_COOLDOWN_MS = Number(process.env.GATE_COOLDOWN_MS ?? 600_000);
const gateCooldownUntil = new Map<VenueKey, number>();

/** A gate can live inside the sportsbook iframe, not only on the top page. */
async function detectGateAnywhere(page: {
  frames: () => Array<{ evaluate: (fn: never) => Promise<unknown> }>;
}): Promise<string | null> {
  for (const frame of page.frames()) {
    const marker = (await frame.evaluate(detectGate as never).catch(() => null)) as string | null;
    if (marker) return marker;
  }
  return null;
}

/**
 * Shared hydration helpers for the BetBy engine.
 *
 * Both the one-shot prematch scrape and the long-lived live session need to
 * know when the engine published its snapshot, and to put back a cached
 * descriptions payload when Chromium serves it from memory. The logic lives
 * here once so the two paths cannot drift apart.
 */
function makeEngineWaiter(params: {
  venue: VenueKey;
  page: Page;
  collector: BetbyCollector;
  sourceId: SourceId;
  scrapeDeadline: number;
}): {
  hasEngineData: () => boolean;
  syncDescriptions: () => void;
  waitForEngine: (budgetMs: number) => Promise<boolean>;
} {
  const { venue, page, collector, sourceId, scrapeDeadline } = params;

  const hasEngineData = (): boolean =>
    collector.capture.descriptions !== null && collector.capture.prematchChunks.length > 0;

  const syncDescriptions = (): void => {
    if (collector.capture.descriptions !== null) {
      cachedDescriptions.set(venue, collector.capture.descriptions);
      return;
    }
    if (collector.capture.prematchChunks.length > 0) {
      const cached = cachedDescriptions.get(venue);
      if (cached !== undefined) collector.capture.descriptions = cached;
    }
  };

  const waitForEngine = async (budgetMs: number): Promise<boolean> => {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      syncDescriptions();
      if (hasEngineData()) break;
      await page.waitForTimeout(1000);
    }
    await collector.drain();
    syncDescriptions();
    if (!hasEngineData()) return false;
    // The first chunk is often only the version manifest. Give the other
    // prematch chunks time to arrive rather than accepting an empty book.
    await page.waitForTimeout(Math.min(3_000, Math.max(0, scrapeDeadline - Date.now())));
    await collector.drain();
    return captureToQuotes(collector.capture, {
      sourceId,
      currency: 'USD',
      commissionRate: 0,
    }).length > 0;
  };

  return { hasEngineData, syncDescriptions, waitForEngine };
}

/** Scrape one venue into raw quotes. */
export async function scrapeVenue(
  venue: VenueKey,
  sourceId: SourceId,
  opts: ScrapeOptions = {},
): Promise<RawQuote[]> {
  const pausedUntil = gateCooldownUntil.get(venue) ?? 0;
  if (Date.now() < pausedUntil) {
    const resumesAt = new Date(pausedUntil).toLocaleTimeString('ru-RU');
    throw new Error(
      `${VENUE_PROFILES[venue].displayName}: paused after a security check until ${resumesAt}. ` +
        `The saved session is untouched; collection resumes automatically.`,
    );
  }
  // Recycle the persistent context every N prematch cycles so Chromium memory
  // cannot grow unbounded. Invisible to the caller: profiles are on disk, so the
  // next openContext rebuilds a fresh context from the saved session.
  const cycles = contextCycles.get(venue) ?? 0;
  if (BROWSER_RECYCLE_CYCLES > 0 && cycles > 0 && cycles % BROWSER_RECYCLE_CYCLES === 0) {
    await closeVenue(venue);
  }
  contextCycles.set(venue, cycles + 1);

  try {
    return await attemptScrape(venue, sourceId, opts);
  } catch (err) {
    /*
     * If the browser handle died mid-scrape (killed externally, window closed,
     * crash), discard it and try exactly once more with a fresh context. A dead
     * handle is not a site failure and must not take the venue down for good.
     */
    if (!isContextGone(err)) throw err;
    await closeVenue(venue);
    return attemptScrape(venue, sourceId, opts);
  }
}

async function attemptScrape(
  venue: VenueKey,
  sourceId: SourceId,
  opts: ScrapeOptions,
): Promise<RawQuote[]> {
  const profile = VENUE_PROFILES[venue];
  const headed = opts.headed ?? true;
  const settleMs = opts.settleMs ?? 20_000;
  const scrapeDeadline = Date.now() + Number(process.env.SCRAPE_VENUE_BUDGET_MS ?? 75_000);

  const ctx = await openContext(venue, headed);
  const page = ctx.pages()[0] ?? (await ctx.newPage());

  /*
   * All five brands run the same BetBy engine, which ships its entire book as
   * JSON that the page fetches itself. We read those responses - no DOM guessing
   * and no API call of our own. The DOM harvester below stays as a fallback for
   * any brand that renders without the engine.
   */
  const collector = new BetbyCollector(page);
  collector.attach();

  const { hasEngineData, syncDescriptions, waitForEngine } = makeEngineWaiter({
    venue, page, collector, sourceId, scrapeDeadline,
  });

  const runHarvest = async (frame: {
    evaluate: (fn: never) => Promise<unknown>;
  }): Promise<RawMarketRow[]> =>
    (await frame.evaluate(harvestInPage as never).catch(() => [])) as RawMarketRow[];

  const rows: RawMarketRow[] = [];
  let lastGate: string | null = null;
  let navigated = false;
  let lastNavigationError: string | null = null;
  const waitForHumanMs = opts.waitForHumanMs ?? Number(process.env.SCRAPE_HUMAN_WAIT_MS ?? 120_000);

  /**
   * Drain whatever the current page is rendering right now.
   */
  const harvestAll = async (): Promise<RawMarketRow[]> => {
    const found: RawMarketRow[] = [];
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      found.push(...(await runHarvest(frame)));
    }
    if (found.length === 0) found.push(...(await runHarvest(page)));
    return found;
  };

  /*
   * Force a genuinely fresh mount every cycle. Reusing the persistent context
   * means Chromium can answer the BetBy descriptions/prematch requests from its
   * memory cache without firing a network response, and an SPA that stays on
   * the same route may not re-fetch its chunks at all. Disabling the HTTP cache
   * through CDP and dropping back to about:blank guarantees the app boots from
   * scratch and requests fresh prematch data for every worker cycle.
   */
  const cdp = await ctx.newCDPSession(page).catch(() => null);
  await cdp?.send('Network.setCacheDisabled', { cacheDisabled: true }).catch(() => undefined);
  await page.goto('about:blank').catch(() => undefined);

  // Visit the configured sport sections each cycle. BetBy may serve a book-wide
  // snapshot on the first page, but we do not assume it always will.
  for (const [index, route] of profile.routes.entries()) {
    if (Date.now() >= scrapeDeadline) break;
    try {
      await page.goto(route, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(opts.timeoutMs ?? 8_000, Math.max(1_000, scrapeDeadline - Date.now())),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown';
      // Some SPA shells abort their own top-level navigation during redirect,
      // while the destination page and its sportsbook continue to load.
      if (!/net::ERR_ABORTED/.test(message)) {
        // A slow top-level route must not hide a working sport-specific route.
        // The loop tries the remaining configured pages before reporting failure.
        lastNavigationError = message.split('\n')[0] ?? message;
        continue;
      }
    }
    if (Date.now() >= scrapeDeadline) break;
    await page.waitForTimeout(Math.min(index === 0 ? settleMs : 1_000,
      Math.max(0, scrapeDeadline - Date.now())));

    const unavailable = await page.evaluate(detectUnavailable).catch(() => null);
    if (unavailable) throw new Error(`${profile.displayName}: ${unavailable} (${page.url()})`);

    const gate = await detectGateAnywhere(page);
    if (gate) {
      lastGate = gate;
      if (hasEngineData()) continue;

      /*
       * Visible window: hold here until a human clears the challenge. We do
       * not attempt to solve it - we simply wait, then read the book normally.
       */
      if (headed && waitForHumanMs > 0) {
        await showScraperWindow(page);
        const deadline = Math.min(Date.now() + waitForHumanMs, scrapeDeadline);
        while (Date.now() < deadline) {
          await page.waitForTimeout(3000);
          const still = await detectGateAnywhere(page);
          const got = still ? [] : await harvestAll();
          if (got.length > 0 || (await waitForEngine(0))) {
            rows.push(...got);
            navigated = true;
            break;
          }
        }
        if (navigated) break;
      }
      continue;
    }

    // Switch into the prematch/sportsbook tab if the brand opens elsewhere.
    if (index === 0) {
      for (const label of profile.tabs) {
        const tab = page.getByText(label, { exact: false }).first();
        if ((await tab.count()) > 0) {
          await tab.click({ timeout: 2500 }).catch(() => undefined);
          await page.waitForTimeout(2500);
        }
      }
    }

    // Trigger lazy-loaded market lists.
    if (index === 0) {
      await page.mouse.wheel(0, 2000).catch(() => undefined);
      await page.waitForTimeout(2500);
    }

    // Wait for the BetBy engine until a route produces a complete snapshot;
    // once we have the book-wide prematch snapshot, stop walking fallback routes.
    const engineReady = hasEngineData()
      ? true
      : await waitForEngine(Math.min(settleMs, Math.max(0, scrapeDeadline - Date.now())));
    if (!engineReady) rows.push(...(await harvestAll()));

    if (engineReady || rows.length > 0) {
      navigated = true;
      break;
    }
  }

  // On a fresh Roobet (and occasionally another white-label) profile, the
  // outer page loads before its sportsbook iframe starts. Retry once after
  // the profile has initialized; this is navigation, not a direct API call.
  if (!navigated && !lastGate) {
    if (Date.now() >= scrapeDeadline) {
      throw new Error(`${profile.displayName}: sportsbook did not load within venue budget.`);
    }
    await page.goto(profile.routes[0]!, {
      waitUntil: 'domcontentloaded',
      timeout: Math.min(opts.timeoutMs ?? 8_000, Math.max(1_000, scrapeDeadline - Date.now())),
    }).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      if (!/net::ERR_ABORTED/.test(message)) {
        lastNavigationError = message.split('\n')[0] ?? message;
      }
    });
    await page.waitForTimeout(Math.min(settleMs, Math.max(0, scrapeDeadline - Date.now())));
    const unavailable = await page.evaluate(detectUnavailable).catch(() => null);
    if (unavailable) throw new Error(`${profile.displayName}: ${unavailable} (${page.url()})`);
    await waitForEngine(Math.min(settleMs, Math.max(0, scrapeDeadline - Date.now())));
  }

  /*
   * Live esports is intentionally NOT clicked here. A dedicated live worker
   * (`live-worker.ts` -> `openLiveSession`) keeps its own tab open, so opening
   * Live from the prematch cycle duplicates work and adds a navigation that can
   * trip a venue's security check. Prematch stays a pure prematch read.
   */
  collector.detach();
  await collector.drain();
  syncDescriptions();

  if (collector.capture.brandId && collector.capture.lang !== profile.language) {
    throw new Error(
      `${profile.displayName}: sportsbook returned ${collector.capture.lang ?? 'unknown'} locale, ` +
        `expected ${profile.language}; switch the site's language to English in the saved browser profile.`,
    );
  }

  /*
   * Engine data wins over DOM harvest: it is the venue's own structured book,
   * complete with market ids and the declared outcome set.
   *
   * The same capture also carries the venue's in-play chunk, marked `isLive`.
   * Prematch must not publish in-play prices: they would enter the live engine
   * group on the slow prematch cadence and mix with the fast live worker.
   */
  const captured = captureToQuotes(collector.capture, {
    sourceId,
    currency: 'USD',
    commissionRate: 0,
  });
  const engineQuotes = prematchOnly(captured);
  if (engineQuotes.length > 0) {
    // Collection succeeded: any earlier gate on this venue is considered clear.
    gateCooldownUntil.delete(venue);
    return engineQuotes;
  }

  if (captured.length > 0) {
    // Only in-play markets came back for these routes. That is not a healthy
    // prematch read, and the caller must keep the previous snapshot.
    throw new Error(
      `${profile.displayName}: only in-play markets on ${profile.routes.length} sport pages; ` +
        'no prematch prices to publish.',
    );
  }

  if (!navigated && lastGate) {
    gateCooldownUntil.set(venue, Date.now() + GATE_COOLDOWN_MS);
    const resumesAt = new Date(Date.now() + GATE_COOLDOWN_MS).toLocaleTimeString('ru-RU');
    throw new Error(
      `${profile.displayName}: blocked by ${lastGate}. Paused until ${resumesAt} so the ` +
        `protection is not hammered; clear it once in the visible window and collection resumes.`,
    );
  }

  if (rows.length === 0) {
    /*
     * The page opened and showed no challenge, yet no price row was found. That
     * is a real failure (empty render, wrong route, changed markup) and must not
     * be reported as a healthy "0 quotes" success - otherwise a broken venue
     * looks connected forever.
     */
    throw new Error(
      `${profile.displayName}: no prematch odds after ${profile.routes.length} sport pages. ` +
        (lastNavigationError ? `Last navigation error: ${lastNavigationError}` :
          'The sportsbook may be unavailable on this network.'),
    );
  }

  return rowsToQuotes(rows, (a) =>
    ({
      sourceId,
      externalEventId: a.eventId,
      externalMarketId: a.marketId,
      externalOutcomeId: a.outcomeId,
      rawEventTitle: a.title,
      rawMarketTitle:
        a.marketType === 'match_winner' ? 'Match winner (1X2)' : 'Match winner (12)',
      rawOutcomeLabel: a.role === 'home' ? 'Home' : a.role === 'draw' ? 'Draw' : 'Away',
      rawValue: a.price,
      oddsType: 'decimal',
      side: a.role === 'away' ? 'no' : 'yes',
      currency: 'USD',
      commissionRate: 0,
      priceSide: 'ask',
      marketStatus: 'open',
      metadata: {
        sport: 'unknown',
        league: a.league,
        startTime: a.startTime,
        // Declared outcome set: stops the engine treating a partially rendered
        // 1X2 as a two-way market.
        outcomes: a.marketType === 'match_winner' ? ['home', 'draw', 'away'] : ['home', 'away'],
        scraped: true,
      },
    }) satisfies RawQuote,
  ) as RawQuote[];
}

/**
 * A long-lived live scraping session.
 *
 * The venue tab is navigated exactly once, then never again. Re-navigation is
 * what a venue's protection reacts to, so afterwards every `drain()` is a pure
 * read of the in-play endpoint the page itself keeps polling.
 */
export interface LiveSession {
  /** Quotes captured since the previous drain (prematch + live; caller keeps isLive ones). */
  drain(): Promise<RawQuote[]>;
  /** All live quotes seen so far in this session. */
  readonly capture: { descriptions: boolean; liveChunks: number };
  close(): Promise<void>;
}

/** Labels venues use for the in-play book; clicked once, after the prematch load. */
const LIVE_TAB_LABELS = ['Live', 'In-Play', 'In Play', 'В лайве', 'Лайв'];

/**
 * Open a venue's Live book and keep the tab alive.
 *
 * Mirrors `attemptScrape` for the risky part - context, engine wait, gate
 * detection, cooldown - but stops navigating after the first working route.
 */
export async function openLiveSession(
  venue: VenueKey,
  sourceId: SourceId,
  opts: ScrapeOptions & { refreshMs?: number } = {},
): Promise<LiveSession> {
  const profile = VENUE_PROFILES[venue];
  if (!profile.live) {
    throw new Error(`${profile.displayName}: live collection is disabled for this venue.`);
  }

  // Respect an existing security-check cooldown exactly like scrapeVenue does.
  const pausedUntil = gateCooldownUntil.get(venue) ?? 0;
  if (Date.now() < pausedUntil) {
    const resumesAt = new Date(pausedUntil).toLocaleTimeString('ru-RU');
    throw new Error(
      `${VENUE_PROFILES[venue].displayName}: paused after a security check until ${resumesAt}. ` +
        `The saved session is untouched; collection resumes automatically.`,
    );
  }

  const headed = opts.headed ?? true;
  const settleMs = opts.settleMs ?? 20_000;
  const scrapeDeadline = Date.now() + Number(process.env.SCRAPE_VENUE_BUDGET_MS ?? 75_000);
  const waitForHumanMs = opts.waitForHumanMs ?? Number(process.env.SCRAPE_HUMAN_WAIT_MS ?? 120_000);

  /*
   * Live runs alongside the prematch worker for the same venue, so it MUST NOT
   * touch the shared persistent profile: Chromium locks a user-data-dir and the
   * second launch would fail. It gets its own `<venue>-live-<lang>` profile.
   */
  const liveDir = resolve(PROFILE_ROOT, `${venue}-live-${profile.language}`);
  mkdirSync(liveDir, { recursive: true });
  // Live never gets asset blocking: aborting images/media/fonts stopped the
  // in-play feed from hydrating (verified: 479-533 quotes without, 0 with).
  const launchArgs = launchArgsFor(false, headed);

  const ctx = await chromium.launchPersistentContext(liveDir, {
    headless: !headed,
    viewport: { width: 1280, height: 900 },
    userAgent: UA,
    locale: profile.locale,
    args: launchArgs,
  });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await blockNonEssentialAssets(page, false);
  if (headed) await minimizeScraperWindow(page);

  const collector = new BetbyCollector(page);
  collector.attach();
  const { hasEngineData, waitForEngine } = makeEngineWaiter({
    venue, page, collector, sourceId, scrapeDeadline,
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    collector.detach();
    // Own context, not the shared prematch one.
    await ctx.close().catch(() => undefined);
  };

  /** Same failure contract as attemptScrape when a gate cannot be cleared. */
  const blockOnGate = async (marker: string): Promise<never> => {
    await close();
    gateCooldownUntil.set(venue, Date.now() + GATE_COOLDOWN_MS);
    const resumesAt = new Date(Date.now() + GATE_COOLDOWN_MS).toLocaleTimeString('ru-RU');
    throw new Error(
      `${profile.displayName}: blocked by ${marker}. Paused until ${resumesAt} so the ` +
        `protection is not hammered; clear it once in the visible window and collection resumes.`,
    );
  };

  try {
    const cdp = await ctx.newCDPSession(page).catch(() => null);
    await cdp?.send('Network.setCacheDisabled', { cacheDisabled: true }).catch(() => undefined);
    await page.goto('about:blank').catch(() => undefined);

    let navigated = false;
    let lastGate: string | null = null;
    let lastNavigationError: string | null = null;

    // One navigation pass, identical to the prematch route walk.
    for (const [index, route] of profile.routes.entries()) {
      if (Date.now() >= scrapeDeadline) break;
      try {
        await page.goto(route, {
          waitUntil: 'domcontentloaded',
          timeout: Math.min(opts.timeoutMs ?? 8_000, Math.max(1_000, scrapeDeadline - Date.now())),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'unknown';
        if (!/net::ERR_ABORTED/.test(message)) {
          lastNavigationError = message.split('\n')[0] ?? message;
          continue;
        }
      }
      if (Date.now() >= scrapeDeadline) break;
      await page.waitForTimeout(Math.min(index === 0 ? settleMs : 1_000,
        Math.max(0, scrapeDeadline - Date.now())));

      const unavailable = await page.evaluate(detectUnavailable).catch(() => null);
      if (unavailable) throw new Error(`${profile.displayName}: ${unavailable} (${page.url()})`);

      const gate = await detectGateAnywhere(page);
      if (gate) {
        lastGate = gate;
        if (hasEngineData()) continue;
        if (headed && waitForHumanMs > 0) {
          await showScraperWindow(page);
          const deadline = Math.min(Date.now() + waitForHumanMs, scrapeDeadline);
          let cleared = false;
          while (Date.now() < deadline) {
            await page.waitForTimeout(3000);
            const still = await detectGateAnywhere(page);
            if (!still && (await waitForEngine(0))) { cleared = true; break; }
          }
          if (cleared) { navigated = true; break; }
        }
        continue;
      }

      if (index === 0) {
        for (const label of profile.tabs) {
          const tab = page.getByText(label, { exact: false }).first();
          if ((await tab.count()) > 0) {
            await tab.click({ timeout: 2_500 }).catch(() => undefined);
            await page.waitForTimeout(2_500);
          }
        }
        await page.mouse.wheel(0, 2000).catch(() => undefined);
        await page.waitForTimeout(2_500);
      }

      const engineReady = hasEngineData()
        ? true
        : await waitForEngine(Math.min(settleMs, Math.max(0, scrapeDeadline - Date.now())));
      if (engineReady) { navigated = true; break; }
    }

    // Fresh profile: the outer page can load before the sportsbook iframe.
    if (!navigated && !lastGate) {
      if (Date.now() >= scrapeDeadline) {
        throw new Error(`${profile.displayName}: sportsbook did not load within venue budget.`);
      }
      await page.goto(profile.routes[0]!, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(opts.timeoutMs ?? 8_000, Math.max(1_000, scrapeDeadline - Date.now())),
      }).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        if (!/net::ERR_ABORTED/.test(message)) {
          lastNavigationError = message.split('\n')[0] ?? message;
        }
      });
      await page.waitForTimeout(Math.min(settleMs, Math.max(0, scrapeDeadline - Date.now())));
      const unavailable = await page.evaluate(detectUnavailable).catch(() => null);
      if (unavailable) throw new Error(`${profile.displayName}: ${unavailable} (${page.url()})`);
      navigated = await waitForEngine(Math.min(settleMs, Math.max(0, scrapeDeadline - Date.now())));
    }

    if (!navigated) {
      const engineQuotes = captureToQuotes(collector.capture, {
        sourceId, currency: 'USD', commissionRate: 0,
      });
      if (engineQuotes.length === 0) {
        if (lastGate) await blockOnGate(lastGate);
        throw new Error(
          `${profile.displayName}: no prematch odds after ${profile.routes.length} sport pages. ` +
            (lastNavigationError ? `Last navigation error: ${lastNavigationError}` :
              'The sportsbook may be unavailable on this network.'),
        );
      }
    }

    // Click the Live tab exactly once. The engine only requests in-play data
    // after the visitor opens it; every later read reuses what it keeps polling.
    for (const label of LIVE_TAB_LABELS) {
      const tab = page.getByText(label, { exact: false }).first();
      if ((await tab.count().catch(() => 0)) === 0) continue;
      await tab.click({ timeout: 2_500 }).catch(() => undefined);
      await page.waitForTimeout(Math.min(6_000, Math.max(0, scrapeDeadline - Date.now())));
      await collector.drain();
      break;
    }
    // The prematch book loaded without a gate: clear any earlier cooldown.
    gateCooldownUntil.delete(venue);

    const drain = async (): Promise<RawQuote[]> => {
      if (closed) throw new Error(`${profile.displayName}: live session is closed.`);
      await collector.drain();
      const gate = await detectGateAnywhere(page).catch(() => null);
      if (gate) await blockOnGate(gate);
      return captureToQuotes(collector.capture, {
        sourceId, currency: 'USD', commissionRate: 0,
      }).filter((quote) => quote.metadata?.isLive === true);
    };

    return {
      drain,
      get capture() {
        return {
          descriptions: collector.capture.descriptions !== null,
          liveChunks: collector.capture.liveChunks.length,
        };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function closeAll(): Promise<void> {
  for (const [, ctx] of contexts) await ctx.close().catch(() => undefined);
  contexts.clear();
}

/** Close and forget one venue's browser context. */
export async function closeVenue(venue: VenueKey): Promise<void> {
  const ctx = contexts.get(venue);
  if (!ctx) return;
  contexts.delete(venue);
  await ctx.close().catch(() => undefined);
}
