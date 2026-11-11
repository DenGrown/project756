/**
 * PARI delta cursor: full /events/listBase, then /events/list?version=...
 *
 * Measures the full baseline, one delta after it and one immediate follow-up
 * (baseline / no-change). Records bytes, TTFB/total latency and the payload
 * fields needed for a merge/delete decision.
 *
 * Run:
 *   npx tsx tools/bench/pari-delta.mts
 */
import { loadLocalProxies, nowIso, printResult, round, timedFetch } from './lib.mts';

loadLocalProxies();

const HOSTS = [
  'https://line-vk01-w.pb06e2-resources.ru',
  'https://line-lb51-w.pb06e2-resources.ru',
  'https://line-lb01-w.pb06e2-resources.com',
];
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const HEADERS = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  origin: 'https://pari.ru',
  referer: 'https://pari.ru/',
  'user-agent': UA,
};

function shape(json: unknown) {
  if (!json || typeof json !== 'object') return { topKeys: [], counts: {} };
  const record = json as Record<string, unknown>;
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(record)) {
    if (Array.isArray(value)) counts[key] = value.length;
  }
  return {
    topKeys: Object.keys(record).slice(0, 40),
    counts,
    packetVersion: typeof record.packetVersion === 'number' ? record.packetVersion : null,
    fromVersion: typeof record.fromVersion === 'number' ? record.fromVersion : null,
  };
}

async function get(host: string, path: string) {
  const started = performance.now();
  const response = await timedFetch(`${host}${path}`, { headers: HEADERS, signal: AbortSignal.timeout(90_000) }, 'pari');
  const parseStarted = performance.now();
  const json = JSON.parse(response.text) as unknown;
  const parseMs = performance.now() - parseStarted;
  const { text, ...meta } = response;
  return {
    ...meta,
    json,
    shape: shape(json),
    parseMs: round(parseMs),
    wallMs: round(performance.now() - started),
  };
}

const results: Record<string, unknown> = {
  testedAt: nowIso(),
  method: 'full listBase + delta /events/list?version=<packetVersion>&scopeMarket=2300 + immediate no-change probe',
};

try {
  let full: Awaited<ReturnType<typeof get>> | null = null;
  let hostUsed: string | null = null;
  const attempts: Array<{ host: string; status?: number; error?: string }> = [];
  for (const host of HOSTS) {
    try {
      const response = await get(host, '/events/listBase?lang=en&scopeMarket=2300');
      attempts.push({ host, status: response.status });
      if (response.ok) {
        full = response;
        hostUsed = host;
        break;
      }
    } catch (error) {
      attempts.push({ host, error: error instanceof Error ? error.message : String(error) });
    }
  }
  results.hostAttempts = attempts;
  if (!full || !hostUsed) throw new Error('PARI listBase did not answer');

  results.full = {
    host: hostUsed,
    status: full.status,
    ttfbMs: full.ttfbMs,
    totalMs: full.totalMs,
    bytes: full.bytes,
    contentEncoding: full.contentEncoding,
    contentLength: full.contentLength,
    ...full.shape,
    parseMs: full.parseMs,
    eventsSample: Array.isArray((full.json as Record<string, unknown>).events)
      ? ((full.json as Record<string, unknown>).events as unknown[]).slice(0, 1)
      : [],
  };
  const packetVersion = full.shape.packetVersion;
  if (packetVersion === null) throw new Error('listBase carried no packetVersion');

  const delta = await get(
    hostUsed,
    `/events/list?lang=en&version=${encodeURIComponent(String(packetVersion))}&scopeMarket=2300`,
  );
  results.delta = {
    status: delta.status,
    ttfbMs: delta.ttfbMs,
    totalMs: delta.totalMs,
    bytes: delta.bytes,
    contentEncoding: delta.contentEncoding,
    contentLength: delta.contentLength,
    ...delta.shape,
    requestedVersion: packetVersion,
    versionLag: delta.shape.fromVersion === null ? null : packetVersion - delta.shape.fromVersion,
    parseMs: delta.parseMs,
    eventsSample: Array.isArray((delta.json as Record<string, unknown>).events)
      ? ((delta.json as Record<string, unknown>).events as unknown[]).slice(0, 2)
      : [],
    eventBlocksSample: Array.isArray((delta.json as Record<string, unknown>).eventBlocks)
      ? ((delta.json as Record<string, unknown>).eventBlocks as unknown[]).slice(0, 2)
      : [],
    customFactorsSample: Array.isArray((delta.json as Record<string, unknown>).customFactors)
      ? ((delta.json as Record<string, unknown>).customFactors as unknown[]).slice(0, 1)
      : [],
  };

  // Immediate second call from the delta's own packetVersion: the "no change" case.
  const nextVersion = delta.shape.packetVersion;
  if (nextVersion !== null) {
    const noChange = await get(
      hostUsed,
      `/events/list?lang=en&version=${encodeURIComponent(String(nextVersion))}&scopeMarket=2300`,
    );
    results.noChange = {
      status: noChange.status,
      ttfbMs: noChange.ttfbMs,
      totalMs: noChange.totalMs,
      bytes: noChange.bytes,
      contentEncoding: noChange.contentEncoding,
      ...noChange.shape,
      requestedVersion: nextVersion,
      versionLag:
        noChange.shape.fromVersion === null ? null : nextVersion - noChange.shape.fromVersion,
      parseMs: noChange.parseMs,
    };
  } else {
    results.noChange = { error: 'delta carried no packetVersion' };
  }

  results.comparison = {
    fullBytes: full.bytes,
    deltaBytes: delta.bytes,
    noChangeBytes: (results.noChange as { bytes?: number } | undefined)?.bytes ?? null,
    fullMs: full.totalMs,
    deltaMs: delta.totalMs,
    noChangeMs: (results.noChange as { totalMs?: number } | undefined)?.totalMs ?? null,
    bytesRatioDelta: round(full.bytes / Math.max(1, delta.bytes), 1),
  };
  results.mergeNotes = {
    observedPatchKeys: Object.keys(delta.shape.counts),
    semantics:
      'The delta is a patch of changed objects, not a full replacement: merge events and customFactors by id, process eventBlocks/eventMiscs, and advance the cursor to the response packetVersion. fromVersion may be older than requested. Deletions cannot be proven from a delta alone; a full baseline resync is required.',
  };
} catch (error) {
  results.error = error instanceof Error ? error.stack ?? error.message : String(error);
}

printResult('pari-delta', results);
