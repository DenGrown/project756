/**
 * BetBy book over plain HTTP, with no browser in the loop.
 *
 * Verified 18.10.2026 against all four white-label books: the endpoints below
 * answer a plain request with no cookie and no token. The page itself sends
 * only `origin`, `referer`, `accept-language` and the user agent, so a browser
 * adds nothing except memory:
 *
 *   GET /api/v4/prematch/brand/<brand>/<lang>/0          -> tiny, version list
 *   GET /api/v4/prematch/brand/<brand>/<lang>/<version>  -> one book chunk
 *   GET /api/v3/descriptions/brand/<brand>/markets/<lang> -> market descriptions
 *
 * The flow is exactly the one the page performs: read the version list, then
 * read each chunk. Nothing is guessed: these are the URLs the rendered page
 * requested, with the same headers, no geo spoofing and no challenge solving.
 *
 * In-play still needs the browser: this collector returns a prematch only
 * capture, so `liveChunks` stays empty.
 */
import type { VenueKey } from './venues.js';
import { emptyCapture, absorbSports, type BetbyCapture } from './betby-collect.js';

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
 * that changes host or id is re-discovered the same way; `assertEndpointAlive`
 * reports it instead of silently returning nothing.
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
    apiOrigin: 'https://cocoesports.com',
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
  /** Per-request timeout. */
  timeoutMs?: number;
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
    } catch {
      if (attempt === 0) {
        await opts.sleep(400);
        continue;
      }
      return null;
    }
  }
  return null;
}

function versionList(initial: unknown): number[] {
  if (!initial || typeof initial !== 'object') return [];
  const source = initial as Record<string, unknown>;
  const collect = (value: unknown): number[] =>
    Array.isArray(value) ? value.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)) : [];
  const versions = [
    ...collect(source.top_events_versions),
    ...collect(source.rest_events_versions),
  ];
  return [...new Set(versions)];
}

export interface BookFetchResult {
  capture: BetbyCapture;
  /** Chunks the version list advertised, and how many we actually read. */
  versionsAvailable: number;
  versionsRead: number;
  /** True when the budget or the cap cut the read short. */
  partial: boolean;
  /** Non-fatal problems, for the source health message. */
  notes: string[];
}

/**
 * Read one brand's whole prematch book over HTTP.
 *
 * A brand whose host or id is unknown returns an empty capture with a note,
 * rather than silently looking like an empty book.
 */
export async function fetchBetbyBookHttp(
  endpoint: BetbyEndpoint | undefined,
  opts: BookFetchOptions = {},
): Promise<BookFetchResult> {
  const capture = emptyCapture();
  const notes: string[] = [];
  if (!endpoint) {
    notes.push('no BetBy HTTP endpoint configured for this venue');
    return { capture, versionsAvailable: 0, versionsRead: 0, partial: false, notes };
  }

  const settings = {
    gapMs: opts.gapMs ?? 150,
    budgetMs: opts.budgetMs ?? 60_000,
    maxChunks: opts.maxChunks ?? 40,
    timeoutMs: opts.timeoutMs ?? 20_000,
    fetchImpl: opts.fetchImpl ?? fetch,
    sleep: opts.sleep ?? sleepDefault,
  };
  const deadline = Date.now() + settings.budgetMs;
  const origin = endpoint.apiOrigin.replace(/\/$/, '');
  const prematchBase = `${origin}/api/v4/prematch/brand/${endpoint.brandId}/${endpoint.lang}`;

  capture.brandId = endpoint.brandId;
  capture.lang = endpoint.lang;

  const initial = await getJson(`${prematchBase}/0`, endpoint, settings);
  if (!initial) {
    notes.push('the book version list did not answer');
    return { capture, versionsAvailable: 0, versionsRead: 0, partial: false, notes };
  }
  absorbSports(initial, capture);

  const versions = versionList(initial);
  const capped = versions.slice(0, settings.maxChunks);
  if (versions.length > capped.length) notes.push(`version list capped at ${settings.maxChunks}`);
  if (versions.length === 0) notes.push('the book version list was empty');

  let partial = versions.length > capped.length;
  for (const version of capped) {
    if (Date.now() >= deadline) {
      partial = true;
      notes.push('budget exhausted before the last chunk');
      break;
    }
    const chunk = await getJson(`${prematchBase}/${version}`, endpoint, settings);
    if (chunk === null) {
      partial = true;
      notes.push(`chunk ${version} did not answer`);
      continue;
    }
    capture.prematchChunks.push(chunk);
    capture.chunkCount += 1;
    absorbSports(chunk, capture);
    await settings.sleep(settings.gapMs);
  }

  const descriptions = await getJson(
    `${origin}/api/v3/descriptions/brand/${endpoint.brandId}/markets/${endpoint.lang}`,
    endpoint,
    settings,
  );
  if (descriptions === null) notes.push('market descriptions did not answer');
  capture.descriptions = descriptions;

  return {
    capture,
    versionsAvailable: versions.length,
    versionsRead: capture.prematchChunks.length,
    partial,
    notes,
  };
}
