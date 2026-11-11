#!/usr/bin/env node
/**
 * Read-only production-log baseline for the browser-method benchmarks.
 *
 * Usage:
 *   node tools/bench/log-baseline.mjs [hours] [logPath]
 *
 * It never opens the production DB and never touches running workers.
 */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';

const hours = Number(process.argv[2] ?? 2);
const logPath = resolve(process.argv[3] ?? 'logs/backend.log');
const since = Date.now() - Math.max(0.1, hours) * 3600_000;

const durations = new Map();
const timestamps = new Map();
const extraStats = new Map();
let parsed = 0;
let inWindow = 0;
let firstTs = null;
let lastTs = null;

function bucketFor(message) {
  if (message === '1win: accepted') return '1win prematch';
  if (message === '1win live: accepted') return '1win live';
  if (message === 'betboom: accepted') return 'betboom prematch';
  if (message === 'betboom: prematch read') return 'betboom prematch read';
  if (message === 'betboom live: accepted') return 'betboom live';
  if (message === 'stake: accepted') return 'stake prematch';
  if (message === 'stake live: accepted') return 'stake live';
  if (message === 'winline: accepted') return 'winline prematch';
  if (message === 'winline live: accepted') return 'winline live';
  return null;
}

function add(map, key, value) {
  const list = map.get(key) ?? [];
  list.push(value);
  map.set(key, list);
}

const rl = createInterface({ input: createReadStream(logPath, { encoding: 'utf8' }), crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.startsWith('{')) continue;
  parsed += 1;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    continue;
  }
  const ts = Date.parse(entry.ts ?? '');
  if (!Number.isFinite(ts)) continue;
  if (entry.scope !== 'collector' && entry.scope !== 'pipeline') continue;
  const bucket = bucketFor(entry.message);
  if (!bucket) continue;
  if (ts < since) continue;
  inWindow += 1;
  if (firstTs === null) firstTs = ts;
  lastTs = ts;

  add(timestamps, bucket, ts);
  const extra = entry.extra ?? {};
  if (typeof extra.durationMs === 'number') add(durations, bucket, extra.durationMs);
  if (bucket === 'betboom prematch read') {
    add(extraStats, 'betboom quotes', extra.quotes ?? 0);
    add(extraStats, 'betboom matches', extra.matches ?? 0);
    add(extraStats, 'betboom frames', extra.frames ?? 0);
    add(extraStats, 'betboom tournaments', extra.tournaments ?? 0);
  }
}

function quantile(values, q) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function round(value) {
  return value === null ? null : Math.round(value * 10) / 10;
}

const lines = [];
lines.push(`log=${logPath}`);
lines.push(`windowHours=${hours} parsedLines=${parsed} windowEvents=${inWindow}`);
lines.push(`window=${firstTs ? new Date(firstTs).toISOString() : '-'} .. ${lastTs ? new Date(lastTs).toISOString() : '-'}`);
lines.push('');
lines.push('bucket\tcount\tduration_p50_ms\tduration_p90_ms\tduration_p95_ms\tduration_p99_ms\tduration_max_ms\tinterval_p50_ms\tinterval_p90_ms');
for (const [bucket, tsList] of [...timestamps.entries()].sort()) {
  const ds = durations.get(bucket) ?? [];
  const gaps = tsList.slice(1).map((t, i) => t - tsList[i]);
  lines.push([
    bucket,
    tsList.length,
    round(quantile(ds, 0.5)) ?? '-',
    round(quantile(ds, 0.9)) ?? '-',
    round(quantile(ds, 0.95)) ?? '-',
    round(quantile(ds, 0.99)) ?? '-',
    round(ds.length ? Math.max(...ds) : null) ?? '-',
    round(quantile(gaps, 0.5)) ?? '-',
    round(quantile(gaps, 0.9)) ?? '-',
  ].join('\t'));
}
for (const [bucket, values] of [...extraStats.entries()].sort()) {
  lines.push(`${bucket}: p50=${round(quantile(values, 0.5))} p90=${round(quantile(values, 0.9))} min=${Math.min(...values)} max=${Math.max(...values)} n=${values.length}`);
}
console.log(lines.join('\n'));
