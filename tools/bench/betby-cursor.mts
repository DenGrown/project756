/**
 * BetBy live cursor / delta: readDuelLive with knownVersions and deltaHops.
 *
 * Measures:
 *   1. cold read, deltaHops=0 (the current live-worker setting);
 *   2. cold read, deltaHops=3 (follow the chunk cursor);
 *   3. warm read with knownVersions (version-list heartbeat, no chunks);
 *   4. one direct cursor request from the newest chunk.
 *
 * The Duel live book is small, so this is a handful of normal page requests.
 * Run:
 *   npx tsx tools/bench/betby-cursor.mts
 */
import { performance } from 'node:perf_hooks';
import { loadLocalProxies, nowIso, printResult, round } from './lib.mts';

loadLocalProxies();

const { fetchWithProxy } = await import('../../packages/backend/src/sources/http.ts');
const { BETBY_ENDPOINTS } = await import('../../packages/backend/src/session/betby-http.ts');
const { readDuelLive, clearDuelDescriptionsCache } = await import(
  '../../packages/backend/src/sources/duel-live.ts'
);

const endpoint = BETBY_ENDPOINTS.duel;
if (!endpoint) throw new Error('no Duel BetBy endpoint');

const HEADERS = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  origin: endpoint.pageOrigin,
  referer: `${endpoint.pageOrigin}/`,
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
};
const BASE = `${endpoint.apiOrigin}/api/v4/live/brand/${endpoint.brandId}/${endpoint.lang}`;

interface CallLog {
  path: string;
  status: number;
  ttfbMs: number;
  totalMs: number;
  bytes: number;
  encoding: string | null;
  version: number | null;
  arrays: Record<string, number>;
}

interface Instrumented {
  calls: CallLog[];
  fetchImpl: typeof fetch;
  lastCursor: () => number | null;
}

/** Wrap fetch, log every request and keep the `version` of each chunk. */
function instrument(): Instrumented {
  const calls: CallLog[] = [];
  let cursor: number | null = null;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.url : input.url;
    const started = performance.now();
    const response = await fetchWithProxy(url, init ?? {}, 'duel');
    const headersAt = performance.now();
    const clone = response.clone();
    const buffer = await clone.arrayBuffer();
    const doneAt = performance.now();
    const text = new TextDecoder().decode(buffer);
    let version: number | null = null;
    const arrays: Record<string, number> = {};
    if (text && !url.endsWith('/0')) {
      try {
        const json = JSON.parse(text) as Record<string, unknown>;
        if (typeof json.version === 'number' && Number.isFinite(json.version)) version = json.version;
        for (const [key, value] of Object.entries(json)) {
          if (Array.isArray(value)) arrays[key] = value.length;
        }
        if (version !== null) cursor = version;
      } catch {
        // A non-JSON error page is still reported through status/bytes.
      }
    }
    calls.push({
      path: url.replace(endpoint!.apiOrigin, ''),
      status: response.status,
      ttfbMs: round(headersAt - started),
      totalMs: round(doneAt - started),
      bytes: buffer.byteLength,
      encoding: response.headers.get('content-encoding'),
      version,
      arrays,
    });
    return response;
  };
  return { calls, fetchImpl, lastCursor: () => cursor };
}

function totals(calls: CallLog[]) {
  const bytes = calls.reduce((sum, call) => sum + call.bytes, 0);
  const wall = calls.reduce((sum, call) => sum + call.totalMs, 0);
  return { requests: calls.length, bytes, sumRequestMs: round(wall) };
}

async function read(label: string, deltaHops: number, knownVersions?: Set<number>) {
  const ink = instrument();
  const started = performance.now();
  const result = await readDuelLive(new Date(), {
    fetchImpl: ink.fetchImpl,
    deltaHops,
    budgetMs: 20_000,
    timeoutMs: 15_000,
    ...(knownVersions ? { knownVersions } : {}),
  });
  const totalMs = performance.now() - started;
  return {
    label,
    deltaHops,
    totalMs: round(totalMs),
    ...totals(ink.calls),
    quotes: result.quotes.length,
    unchanged: result.unchanged,
    partial: result.partial,
    versions: result.versions,
    notes: result.notes,
    cursor: ink.lastCursor(),
    callLog: ink.calls,
  };
}

const results: Record<string, unknown> = {
  testedAt: nowIso(),
  endpoint: { apiOrigin: endpoint.apiOrigin, brandId: endpoint.brandId },
  method: 'readDuelLive: cold deltaHops 0 vs 3, warm knownVersions, direct cursor GET',
};

try {
  clearDuelDescriptionsCache();
  const cold0 = await read('cold deltaHops=0', 0);
  results.coldDeltaHops0 = cold0;

  const cold3 = await read('cold deltaHops=3', 3);
  results.coldDeltaHops3 = cold3;

  const known = new Set(cold3.versions);
  const warm = await read('warm knownVersions heartbeat', 3, known);
  results.warmHeartbeat = warm;

  // One direct cursor request: the newest cursor advertised by the last chunk.
  const cursor = (warm.cursor ?? cold3.cursor ?? cold0.cursor) as number | null;
  if (cursor !== null) {
    const { timedFetch } = await import('./lib.mts');
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const response = await timedFetch(`${BASE}/${cursor}`, { headers: HEADERS }, 'duel');
    const { text, ...rest } = response;
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
    const arrays: Record<string, number> = {};
    if (json) {
      for (const [key, value] of Object.entries(json)) {
        if (Array.isArray(value)) arrays[key] = value.length;
      }
    }
    results.cursorRequest = {
      requestedCursor: cursor,
      waitedMs: 1_200,
      ...rest,
      version: typeof json?.version === 'number' ? json.version : null,
      arrays,
      changed: !!(json && (Object.keys(arrays).length > 0 || json.version !== cursor)),
    };
  } else {
    results.cursorRequest = { error: 'no cursor advertised by any live chunk' };
  }
} catch (error) {
  results.error = error instanceof Error ? error.stack ?? error.message : String(error);
}

printResult('betby-cursor', results);
