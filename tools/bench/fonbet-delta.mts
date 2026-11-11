/**
 * Fonbet live delta endpoint.
 *
 * One full /ma/events/listBase packet, then one
 * /ma/events/list?lang=en&version=<packetVersion>&scopeMarket=1600 delta.
 * The script records bytes, TTFB/latency, status, top-level shape and the
 * fields that matter for merge/delete. No full state is built here.
 *
 * Run:
 *   npx tsx tools/bench/fonbet-delta.mts
 */
import { loadLocalProxies, nowIso, printResult, round, timedFetch } from './lib.mts';

loadLocalProxies();

const HOSTS = [
  'https://line-lb54-w.bk6bba-resources.com',
  'https://line-lb61-w.bk6bba-resources.com',
  'https://line-vk-w.bk6bba-resources.ru',
];
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const HEADERS = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  origin: 'https://fon.bet',
  referer: 'https://fon.bet/live',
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

function sample(json: unknown, key: string, limit = 2): unknown[] {
  if (!json || typeof json !== 'object') return [];
  const value = (json as Record<string, unknown>)[key];
  return Array.isArray(value) ? value.slice(0, limit) : [];
}

const results: Record<string, unknown> = {
  testedAt: nowIso(),
  method: 'full listBase + one delta /ma/events/list?version=<packetVersion>&scopeMarket=1600',
};

try {
  let full: Awaited<ReturnType<typeof timedFetch>> | null = null;
  let hostUsed: string | null = null;
  const attempts: Array<{ host: string; status?: number; error?: string }> = [];
  for (const host of HOSTS) {
    try {
      const response = await timedFetch(
        `${host}/ma/events/listBase?lang=en&scopeMarket=1600`,
        { headers: HEADERS, signal: AbortSignal.timeout(90_000) },
        'fonbet',
      );
      attempts.push({ host, status: response.status });
      if (response.ok && response.text) {
        full = response;
        hostUsed = host;
        break;
      }
    } catch (error) {
      attempts.push({ host, error: error instanceof Error ? error.message : String(error) });
    }
  }
  results.hostAttempts = attempts;
  if (!full || !hostUsed) throw new Error('Fonbet listBase did not answer');

  const fullJson = JSON.parse(full.text) as unknown;
  const fullShape = shape(fullJson);
  const packetVersion = fullShape.packetVersion;
  results.full = {
    host: hostUsed,
    status: full.status,
    ttfbMs: full.ttfbMs,
    totalMs: full.totalMs,
    bytes: full.bytes,
    contentEncoding: full.contentEncoding,
    contentLength: full.contentLength,
    ...fullShape,
    sampleEvent: sample(fullJson, 'events', 1),
    sampleEventBlock: sample(fullJson, 'eventBlocks', 2),
    sampleCustomFactor: sample(fullJson, 'customFactors', 1),
    sampleLiveInfo: sample(fullJson, 'liveEventInfos', 1),
    parseMs: null as number | null,
  };

  if (packetVersion === null) throw new Error('listBase carried no packetVersion');
  results.packetVersion = packetVersion;

  const deltaStarted = performance.now();
  const delta = await timedFetch(
    `${hostUsed}/ma/events/list?lang=en&version=${encodeURIComponent(String(packetVersion))}&scopeMarket=1600`,
    { headers: HEADERS, signal: AbortSignal.timeout(60_000) },
    'fonbet',
  );
  const deltaParseStarted = performance.now();
  const deltaJson = JSON.parse(delta.text) as unknown;
  const deltaParseMs = performance.now() - deltaParseStarted;
  const deltaShape = shape(deltaJson);

  results.delta = {
    status: delta.status,
    ttfbMs: delta.ttfbMs,
    totalMs: delta.totalMs,
    bytes: delta.bytes,
    contentEncoding: delta.contentEncoding,
    contentLength: delta.contentLength,
    ...deltaShape,
    requestedVersion: packetVersion,
    versionLag: deltaShape.fromVersion === null ? null : packetVersion - deltaShape.fromVersion,
    parseMs: round(deltaParseMs),
    sampleEvent: sample(deltaJson, 'events', 2),
    sampleEventBlock: sample(deltaJson, 'eventBlocks', 2),
    sampleCustomFactor: sample(deltaJson, 'customFactors', 1),
    sampleLiveInfo: sample(deltaJson, 'liveEventInfos', 1),
    sampleEventMisc: sample(deltaJson, 'eventMiscs', 1),
  };
  results.comparison = {
    bytesRatio: round(full.bytes / Math.max(1, delta.bytes), 1),
    latencyRatio: round(full.totalMs / Math.max(1, delta.totalMs), 1),
    fullBytes: full.bytes,
    deltaBytes: delta.bytes,
    fullMs: full.totalMs,
    deltaMs: delta.totalMs,
    deltaWallMs: round(performance.now() - deltaStarted),
  };
  results.mergeNotes = {
    observedPatchKeys: Object.keys(deltaShape.counts),
    semantics:
      'Delta is an array patch by object id, not a whole-packet replacement. Merge events/eventMiscs/customFactors/liveEventInfos by id (customFactors is a per-factor patch, not a full list); apply eventBlocks states; keep packetVersion from the delta response. A finished/removed event arrives with place:"notActive" (tombstone); a periodic full listBase resync remains the backstop for anything omitted without a tombstone.',
  };
} catch (error) {
  results.error = error instanceof Error ? error.stack ?? error.message : String(error);
}

printResult('fonbet-delta', results);
