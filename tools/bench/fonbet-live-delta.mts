/**
 * Read-only Fonbet live delta benchmark.
 *
 * Starts the real FonbetLiveReader (one listBase, then version deltas), polls
 * it on the production cadence and reports publication interval, latency,
 * payload bytes, quote counts and fallback/tombstone counters.
 *
 * It never opens SQLite and never writes a snapshot, so it cannot touch the
 * production live_snapshots table.
 *
 * Run:
 *   npx tsx tools/bench/fonbet-live-delta.mts [seconds] [intervalMs]
 */
import { performance } from 'node:perf_hooks';
import { loadLocalProxies, printResult, round, summary } from './lib.mts';

loadLocalProxies();

const seconds = Math.max(5, Number(process.argv[2] ?? 120) || 120);
const intervalMs = Math.max(250, Number(process.argv[3] ?? 1_000) || 1_000);
const fullSnapshotMs = Math.max(
  10_000,
  Number(process.env.FONBET_LIVE_FULL_SNAPSHOT_MS ?? 60_000) || 60_000,
);

const { FonbetLiveReader } = await import('../../packages/backend/src/sources/fonbet-live.ts');

const reader = new FonbetLiveReader({ fullSnapshotMs });
const intervals: number[] = [];
const latencies: number[] = [];
const quoteCounts: number[] = [];
const modes: Record<string, number> = {};
const versions: Array<{ at: number; packetVersion: number | null; fromVersion: number | null; lag: number | null }> = [];
let errors = 0;
let tombstones = 0;
let bytesTotal = 0;
let bytesFull = 0;
let bytesDelta = 0;
let fullReads = 0;
let deltaReads = 0;
let fallbacks = 0;
let lastPublishedAt: number | null = null;
const started = Date.now();
const deadline = started + seconds * 1000;

while (Date.now() < deadline) {
  const cycleStarted = performance.now();
  try {
    const read = await reader.poll(new Date());
    const publishedAt = Date.now();
    const latency = round(performance.now() - cycleStarted);
    latencies.push(latency);
    quoteCounts.push(read.quotes.length);
    modes[read.mode] = (modes[read.mode] ?? 0) + 1;
    if (lastPublishedAt !== null) intervals.push(publishedAt - lastPublishedAt);
    lastPublishedAt = publishedAt;
    tombstones += read.tombstones;
    bytesTotal += read.bytes;
    if (read.mode === 'delta') {
      deltaReads += 1;
      bytesDelta += read.bytes;
    } else {
      fullReads += 1;
      bytesFull += read.bytes;
    }
    if (read.mode === 'full-fallback') fallbacks += 1;
    versions.push({
      at: publishedAt - started,
      packetVersion: read.packetVersion,
      fromVersion: read.fromVersion,
      lag: read.fromVersion === null || read.packetVersion === null
        ? null
        : read.packetVersion - read.fromVersion,
    });
  } catch (error) {
    errors += 1;
    console.error('poll failed', error instanceof Error ? error.message : String(error));
  }
  const elapsed = performance.now() - cycleStarted;
  await new Promise((resolve) => setTimeout(resolve, Math.max(100, intervalMs - elapsed)));
}

const result = {
  testedAt: new Date().toISOString(),
  windowSeconds: Math.round((Date.now() - started) / 1000),
  intervalMs,
  fullSnapshotMs,
  polls: intervals.length + (lastPublishedAt === null ? 0 : 1),
  errors,
  modes,
  fullReads,
  deltaReads,
  fallbacks,
  tombstones,
  interval: summary(intervals),
  latency: summary(latencies),
  quotes: summary(quoteCounts),
  bytes: {
    total: bytesTotal,
    full: bytesFull,
    delta: bytesDelta,
    avgPerPoll: intervals.length === 0 ? null : round(bytesTotal / (intervals.length + 1), 0),
  },
  versionLag: summary(versions.map((entry) => entry.lag).filter((lag): lag is number => lag !== null)),
  samples: versions.slice(0, 8),
  lastSample: versions.at(-1) ?? null,
};

printResult('fonbet-live-delta', result);
