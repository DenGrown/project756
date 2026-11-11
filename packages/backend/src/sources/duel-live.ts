/**
 * Duel.com in-play book over BetBy's public HTTP protocol.
 *
 * Duel is a BetBy white-label. The live book is the same version-list protocol
 * as prematch, served from the brand's own API host:
 *
 *   GET /api/v4/live/brand/<brand>/<lang>/0       -> version list
 *   GET /api/v4/live/brand/<brand>/<lang>/<ver>   -> live book chunk
 *   GET /api/v3/descriptions/brand/<brand>/markets/<lang>
 *       -> market definitions (read once and cached)
 *
 * Verified against the live brand 2482975601191952386 on 08.11.2026: two live
 * chunks, 650+ quotes, including Dota 2 and Counter-Strike in-play events.
 * No cookie, token or browser is required. Traffic is routed through
 * `SOURCE_PROXY_DUEL` when that variable is set, exactly like the other HTTP
 * BetBy readers.
 */
import type { RawQuote } from '../domain/types.js';
import {
  BETBY_ENDPOINTS,
  fetchBetbyDescriptions,
  fetchBetbyLiveHttp,
  type BetbyEndpoint,
  type BookFetchOptions,
} from '../session/betby-http.js';
import { captureToQuotes, type BetbyCapture } from '../session/betby-collect.js';
import { fetchWithProxy } from './http.js';

/** Descriptions describe the market catalogue, not the prices; a long TTL is safe. */
export const DUEL_DESCRIPTIONS_TTL_MS = 10 * 60_000;

let cachedDescriptions: { brandId: string; at: number; value: unknown } | null = null;

/** Tests and long-lived callers can drop the descriptions cache explicitly. */
export function clearDuelDescriptionsCache(): void {
  cachedDescriptions = null;
}

export interface DuelLiveOptions extends BookFetchOptions {
  /** Override the endpoint (tests / a re-discovered BetBy host). */
  endpoint?: BetbyEndpoint;
  /** Pre-fetched descriptions, as the live worker keeps them across cycles. */
  descriptions?: unknown;
  /** Ignore the cached descriptions and download them again. */
  refreshDescriptions?: boolean;
  /** Product scope: the runtime is esports-only, so this defaults to true. */
  esportsOnly?: boolean;
}

export interface DuelLiveReadResult {
  quotes: RawQuote[];
  /** True when BetBy's version list was unchanged and no chunks were read. */
  unchanged: boolean;
  partial: boolean;
  versions: number[];
  notes: string[];
}

/** A fetch bound to Duel's own proxy route (`SOURCE_PROXY_DUEL`). */
function proxyFetch(endpoint: BetbyEndpoint): typeof fetch {
  return (input, init) =>
    fetchWithProxy(
      typeof input === 'string' ? input : input instanceof URL ? input : input.url,
      init,
      endpoint.venue,
    );
}

async function resolveDescriptions(
  endpoint: BetbyEndpoint,
  opts: {
    descriptions?: unknown;
    refreshDescriptions?: boolean;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<unknown | null> {
  if (opts.descriptions !== undefined) return opts.descriptions;
  const now = Date.now();
  if (
    !opts.refreshDescriptions &&
    cachedDescriptions &&
    cachedDescriptions.brandId === endpoint.brandId &&
    now - cachedDescriptions.at < DUEL_DESCRIPTIONS_TTL_MS
  ) {
    return cachedDescriptions.value;
  }

  const value = await fetchBetbyDescriptions(endpoint, {
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.timeoutMs,
  });
  if (value !== null) {
    cachedDescriptions = { brandId: endpoint.brandId, at: Date.now(), value };
  }
  return value;
}

/**
 * Turn a BetBy capture into Duel live quotes.
 *
 * Only the live chunks are used (prematch quotes from a mixed capture are
 * dropped), every quote is tagged `metadata.isLive = true`, and `observedAt`
 * records when this wrapper read it. The event title still carries both teams,
 * `metadata.startTime` carries the scheduled start, and `eventUrl` is BetBy's
 * `?bt-path=` deep link when the capture carried the route segments.
 */
export function duelLiveQuotes(
  capture: BetbyCapture,
  now: Date,
  opts: { esportsOnly?: boolean } = {},
): RawQuote[] {
  const esportsOnly = opts.esportsOnly ?? true;
  const observedAt = now.toISOString();
  return captureToQuotes(capture, {
    sourceId: 'duel',
    currency: 'USD',
    commissionRate: 0,
  })
    .filter((quote) => quote.metadata?.isLive === true)
    .filter((quote) => !esportsOnly || quote.metadata?.sport === 'esports')
    .map((quote) => ({
      ...quote,
      metadata: {
        ...quote.metadata,
        isLive: true,
        observedAt,
        transport: 'betby-http',
      },
    }));
}

/**
 * Read the Duel live book and return its current quotes.
 *
 * `knownVersions` may be supplied by a poller; when BetBy has not published a
 * new version, `unchanged` is true and `quotes` is empty, so the caller can
 * republish its previous snapshot instead of downloading the same chunks.
 */
export async function readDuelLive(
  now: Date,
  opts: DuelLiveOptions = {},
): Promise<DuelLiveReadResult> {
  const {
    endpoint: endpointOverride,
    descriptions: suppliedDescriptions,
    refreshDescriptions,
    esportsOnly,
    ...bookOpts
  } = opts;
  const endpoint = endpointOverride ?? BETBY_ENDPOINTS.duel;
  if (!endpoint) throw new Error('Duel live: no BetBy HTTP endpoint configured');

  const fetchImpl = bookOpts.fetchImpl ?? proxyFetch(endpoint);
  const descriptions = await resolveDescriptions(endpoint, {
    descriptions: suppliedDescriptions,
    refreshDescriptions,
    fetchImpl,
    timeoutMs: bookOpts.timeoutMs,
  });
  if (descriptions === null) {
    throw new Error('Duel live: market descriptions did not answer');
  }

  const result = await fetchBetbyLiveHttp(endpoint, {
    ...bookOpts,
    fetchImpl,
    descriptions,
    deltaHops: bookOpts.deltaHops ?? 0,
    budgetMs: bookOpts.budgetMs ?? 20_000,
    timeoutMs: bookOpts.timeoutMs ?? 15_000,
  });

  if (result.networkFailure) {
    throw new Error(
      `Duel live: BetBy HTTP transport failed${result.notes.length ? ` (${result.notes.join('; ')})` : ''}`,
    );
  }
  if (
    result.capture.liveChunks.length === 0 &&
    result.versionsAvailable === 0 &&
    result.notes.some((note) => /did not answer/.test(note))
  ) {
    throw new Error(
      `Duel live: BetBy live book did not answer${result.notes.length ? ` (${result.notes.join('; ')})` : ''}`,
    );
  }
  if (
    !result.unchanged &&
    result.versionsAvailable > 0 &&
    result.versionsRead === 0 &&
    result.capture.liveChunks.length === 0
  ) {
    throw new Error(
      `Duel live: no live chunks answered${result.notes.length ? ` (${result.notes.join('; ')})` : ''}`,
    );
  }

  return {
    quotes: duelLiveQuotes(result.capture, now, { esportsOnly }),
    unchanged: result.unchanged,
    partial: result.partial,
    versions: result.versions,
    notes: result.notes,
  };
}

/** Convenience wrapper for callers that only need the current quotes. */
export async function fetchDuelLiveQuotes(
  now: Date,
  opts: DuelLiveOptions = {},
): Promise<RawQuote[]> {
  return (await readDuelLive(now, opts)).quotes;
}
