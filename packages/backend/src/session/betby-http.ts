/**
 * BetBy books over plain HTTP, with no browser in the loop.
 *
 * Verified 18.10.2026 against all four white-label books: the endpoints below
 * answer a plain request with no cookie and no token. The page itself sends
 * only `origin`, `referer`, `accept-language` and the user agent, so a browser
 * adds nothing except memory:
 *
 *   GET /api/v4/prematch/brand/<brand>/<lang>/0          -> tiny, version list
 *   GET /api/v4/prematch/brand/<brand>/<lang>/<version>  -> one book chunk
 *   GET /api/v3/descriptions/brand/<brand>/markets/<lang> -> market descriptions
 *   GET /api/v4/live/brand/<brand>/<lang>/0              -> same, for in-play
 *
 * The flow is exactly the one the page performs: read the version list, read
 * each chunk, then follow the `version` cursor each chunk advertises (the page
 * keeps that chain open and applies the deltas). Nothing is guessed: these are
 * the URLs the rendered page requested, with the same headers, no geo spoofing
 * and no challenge solving.
 */
import type { VenueKey } from './venues.js';
import { emptyCapture, absorbSports, type BetbyCapture } from './betby-collect.js';
import { fetchWithProxy } from '../sources/http.js';

export interface BetbyEndpoint {
  venue: VenueKey;
  /** Origin the page's own book requests go to (no trailing slash). */
  apiOrigin: string;
  /** BetBy brand id used in every path. */
  brandId: string;
  /** Locale segment; our profiles are English. */
  lang: string;
  /** Sportsbook page origin, used for `origin`/`referer`. */
  pageOrigin: string;
}

/**
 * Discovered from the live pages with `session-probe.ts` (18.10.2026). A brand
 * that changes host or id is re-discovered the same way; the reader reports it
 * instead of silently returning nothing.
 */
export const BETBY_ENDPOINTS: Readonly<Partial<Record<VenueKey, BetbyEndpoint>>> = {
  riobet: {
    venue: 'riobet',
    apiOrigin: 'https://rbt-sprt-400.com',
    brandId: '2446333828839645188',
    lang: 'en',
    pageOrigin: 'https://riobet.com',
  },
  roobet: {
    venue: 'roobet',
    apiOrigin: 'https://api-g-c7818b61-607.sptpub.com',
    brandId: '2186449803775455232',
    lang: 'en',
    pageOrigin: 'https://roobet.com',
  },
  bcgame: {
    venue: 'bcgame',
    // BC.Game moved off cocoesports.com; this is the current BetBy API host
    // used by the live bc.game/sports page (discovered 21.11.2026).
    apiOrigin: 'https://api-k-c7818b61-623.sptpub.com',
    brandId: '2103509236163162112',
    lang: 'en',
    pageOrigin: 'https://bc.game',
  },
  duel: {
    venue: 'duel',
    apiOrigin: 'https://api-a-c7818b61-600.sptpub.com',
    brandId: '2482975601191952386',
    lang: 'en',
    pageOrigin: 'https://duel.com',
  },
  '500casino': {
    venue: '500casino',
    apiOrigin: 'https://api-h-c7818b61-608.sptpub.com',
    brandId: '2195256717934206976',
    lang: 'en',
    pageOrigin: 'https://500.casino',
  },
};

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

export interface BookFetchOptions {
  /** Politeness gap between chunk requests. */
  gapMs?: number;
  /** Hard budget for the whole book; whatever arrived is returned after it. */
  budgetMs?: number;
  /** Cap on followed chunks, so a runaway version list cannot hammer the brand. */
  maxChunks?: number;
  /**
   * How many delta hops to follow after the snapshot. Each chunk advertises the
   * next cursor in its `version` field; the page follows that chain to pick up
   * changes. Measured on Riobet: three hops closed the gap between a one-shot
   * read and a rendered page from 38-59 missing quotes to 10 (0.18%).
   */
  deltaHops?: number;
  /** Per-request timeout. */
  timeoutMs?: number;
  /**
   * Pre-fetched market descriptions. The live poller reads them once and passes
   * them on every cycle, instead of downloading ~650 KB every few seconds.
   */
  descriptions?: unknown;
  /**
   * Version-list snapshot from the previous live read. If the venue has not
   * published a new version, the poller can reuse its last quotes without
   * downloading the chunks again.
   */
  knownVersions?: ReadonlySet<number>;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  /** Injectable sleep, so tests do not wait. */
  sleep?: (ms: number) => Promise<void>;
}

const sleepDefault = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function headersFor(endpoint: BetbyEndpoint): Record<string, string> {
  return {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'en-US,en;q=0.9',
    origin: endpoint.pageOrigin,
    referer: `${endpoint.pageOrigin}/`,
    'user-agent': UA,
  };
}

/** Read a JSON endpoint, retrying once on a transient failure. */
async function getJson(
  url: string,
  endpoint: BetbyEndpoint,
  opts: Required<Pick<BookFetchOptions, 'timeoutMs' | 'fetchImpl' | 'sleep'>>,
  state?: { networkFailure: boolean },
): Promise<unknown | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await opts.fetchImpl(url, {
        headers: headersFor(endpoint),
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
      if (response.status === 429 || response.status >= 500) {
        if (attempt === 0) {
          await opts.sleep(500);
          continue;
        }
        return null;
      }
      if (!response.ok) return null;
      const text = await response.text();
      return text ? (JSON.parse(text) as unknown) : null;
    } catch (error) {
      // A connection-level failure (DNS, refused, timeout) is not something a
      // browser would survive either; remember it so the caller can avoid a
      // pointless and expensive fallback.
      if (state) state.networkFailure = true;
      if (attempt === 0) {
        await opts.sleep(400);
        continue;
      }
      return null;
    }
  }
  return null;
}

/** `top_events_versions` + `rest_events_versions`, de-duplicated. */
function versionList(initial: unknown): number[] {
  if (!initial || typeof initial !== 'object') return [];
  const source = initial as Record<string, unknown>;
  const collect = (value: unknown): number[] =>
    Array.isArray(value) ? value.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)) : [];
  return [...new Set([...collect(source.top_events_versions), ...collect(source.rest_events_versions)])];
}

/** The next cursor advertised by the newest chunk in the list. */
function lastVersion(chunks: readonly unknown[]): number | null {
  for (let i = chunks.length - 1; i >= 0; i -= 1) {
    const chunk = chunks[i];
    if (!chunk || typeof chunk !== 'object') continue;
    const version = (chunk as Record<string, unknown>).version;
    if (typeof version === 'number' && Number.isFinite(version)) return version;
  }
  return null;
}

export interface BookFetchResult {
  capture: BetbyCapture;
  /** Chunks the version list advertised, and how many we actually read. */
  versionsAvailable: number;
  versionsRead: number;
  /** Version-list IDs seen on this read; use them as `knownVersions` next time. */
  versions: number[];
  /** True when the version list was unchanged and no chunks were downloaded. */
  unchanged: boolean;
  /** True when the budget or the cap cut the read short. */
  partial: boolean;
  /**
   * True when the venue could not be reached at all (DNS, connect, timeout).
   * The browser would fail the same way for these, so falling back to it only
   * costs memory and hides the real cause.
   */
  networkFailure: boolean;
  /** Non-fatal problems, for the source health message. */
  notes: string[];
}

interface Settings {
  gapMs: number;
  budgetMs: number;
  maxChunks: number;
  deltaHops: number;
  timeoutMs: number;
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Read one BetBy stream (prematch or live) over HTTP.
 *
 * A brand whose host or id is unknown returns an empty capture with a note,
 * rather than silently looking like an empty book.
 */
async function readStream(
  endpoint: BetbyEndpoint | undefined,
  kind: 'prematch' | 'live',
  opts: BookFetchOptions,
): Promise<BookFetchResult> {
  const capture = emptyCapture();
  const notes: string[] = [];
  const state = { networkFailure: false };
  if (!endpoint) {
    notes.push('no BetBy HTTP endpoint configured for this venue');
    return {
      capture, versionsAvailable: 0, versionsRead: 0, versions: [], unchanged: false,
      partial: false, networkFailure: false, notes,
    };
  }

  /*
   * Route the book through its own tunnel when `SOURCE_PROXY_<VENUE>` is set.
   * Each white-label has a different host and a different blocklist, so the
   * proxy is resolved per venue rather than once for the whole reader.
   */
  const fetchImpl: typeof fetch =
    opts.fetchImpl ??
    ((input, init) =>
      fetchWithProxy(
        typeof input === 'string' ? input : input instanceof URL ? input : input.url,
        init,
        endpoint.venue,
      ));

  const settings: Settings = {
    gapMs: opts.gapMs ?? 150,
    budgetMs: opts.budgetMs ?? 60_000,
    maxChunks: opts.maxChunks ?? 40,
    deltaHops: opts.deltaHops ?? 3,
    timeoutMs: opts.timeoutMs ?? 20_000,
    fetchImpl,
    sleep: opts.sleep ?? sleepDefault,
  };
  const deadline = Date.now() + settings.budgetMs;
  const origin = endpoint.apiOrigin.replace(/\/$/, '');
  const base = `${origin}/api/v4/${kind}/brand/${endpoint.brandId}/${endpoint.lang}`;
  const chunks = kind === 'live' ? capture.liveChunks : capture.prematchChunks;

  capture.brandId = endpoint.brandId;
  capture.lang = endpoint.lang;

  const initial = await getJson(`${base}/0`, endpoint, settings, state);
  if (!initial) {
    notes.push('the book version list did not answer');
    return {
      capture, versionsAvailable: 0, versionsRead: 0, versions: [], unchanged: false,
      partial: false, networkFailure: state.networkFailure, notes,
    };
  }
  absorbSports(initial, capture);

  const versions = versionList(initial);
  const known = opts.knownVersions;
  const unchanged = !!known && versions.length > 0
    && versions.length === known.size
    && versions.every((version) => known.has(version));
  if (unchanged) {
    return {
      capture, versionsAvailable: versions.length, versionsRead: 0, versions,
      unchanged: true, partial: false, networkFailure: false, notes: ['version list unchanged'],
    };
  }
  const capped = versions.slice(0, settings.maxChunks);
  if (versions.length > capped.length) notes.push(`version list capped at ${settings.maxChunks}`);
  if (versions.length === 0) notes.push('the book version list was empty');

  let partial = versions.length > capped.length;
  let versionsRead = 0;
  for (const version of capped) {
    if (Date.now() >= deadline) {
      partial = true;
      notes.push('budget exhausted before the last chunk');
      break;
    }
    const chunk = await getJson(`${base}/${version}`, endpoint, settings, state);
    if (chunk === null) {
      partial = true;
      notes.push(`chunk ${version} did not answer`);
      continue;
    }
    chunks.push(chunk);
    capture.chunkCount += 1;
    versionsRead += 1;
    absorbSports(chunk, capture);
    await settings.sleep(settings.gapMs);
  }

  /*
   * Follow the delta chain: every chunk carries the next cursor in `version`,
   * and the page keeps following it while the tab is open. A few hops make the
   * one-shot read as current as a rendered page.
   */
  const seenVersions = new Set<number>(capped);
  let cursor = lastVersion(chunks);
  let hops = 0;
  while (cursor !== null && hops < settings.deltaHops && Date.now() < deadline) {
    if (seenVersions.has(cursor)) break;
    seenVersions.add(cursor);
    const delta = await getJson(`${base}/${cursor}`, endpoint, settings, state);
    if (delta === null) {
      partial = true;
      notes.push(`delta ${cursor} did not answer`);
      break;
    }
    chunks.push(delta);
    capture.chunkCount += 1;
    absorbSports(delta, capture);
    hops += 1;
    const next = lastVersion([delta]);
    cursor = next !== null && next !== cursor ? next : null;
    await settings.sleep(settings.gapMs);
  }
  if (hops > 0) notes.push(`followed ${hops} delta hop(s)`);

  // Descriptions describe the markets, not the stream. Prematch reads them
  // itself; the live poller passes a cached copy on every cycle.
  if (opts.descriptions !== undefined) {
    capture.descriptions = opts.descriptions;
  } else if (kind === 'prematch') {
    const descriptions = await getJson(
      `${origin}/api/v3/descriptions/brand/${endpoint.brandId}/markets/${endpoint.lang}`,
      endpoint,
      settings,
    );
    if (descriptions === null) notes.push('market descriptions did not answer');
    capture.descriptions = descriptions;
  } else {
    notes.push('live read without descriptions');
  }

  return {
    capture,
    versionsAvailable: versions.length,
    versionsRead,
    versions,
    unchanged: false,
    partial,
    networkFailure: state.networkFailure,
    notes,
  };
}

/** The whole prematch book of one brand. */
export async function fetchBetbyBookHttp(
  endpoint: BetbyEndpoint | undefined,
  opts: BookFetchOptions = {},
): Promise<BookFetchResult> {
  return readStream(endpoint, 'prematch', opts);
}

/**
 * Market descriptions alone. They change rarely, so a long-lived live poller
 * reads them once and reuses them.
 */
export async function fetchBetbyDescriptions(
  endpoint: BetbyEndpoint,
  opts: BookFetchOptions = {},
): Promise<unknown | null> {
  const origin = endpoint.apiOrigin.replace(/\/$/, '');
  return getJson(
    `${origin}/api/v3/descriptions/brand/${endpoint.brandId}/markets/${endpoint.lang}`,
    endpoint,
    {
      timeoutMs: opts.timeoutMs ?? 20_000,
      fetchImpl: opts.fetchImpl ?? fetch,
      sleep: opts.sleep ?? sleepDefault,
    },
  );
}

/**
 * The in-play book of one brand.
 *
 * The live payload uses the same version-list protocol, so a live contour can
 * poll it every few seconds without a rendered page and without a Chromium.
 */
export async function fetchBetbyLiveHttp(
  endpoint: BetbyEndpoint | undefined,
  opts: BookFetchOptions = {},
): Promise<BookFetchResult> {
  return readStream(endpoint, 'live', opts);
}
