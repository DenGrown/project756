import type { RawQuote, SourceId } from '../domain/types.js';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/index.js';
import { config } from '../config.js';

// A snapshot cannot remain "connected" after its quotes become too old for
// the arbitrage engine, even if its configured retention window is longer.
const MAX_AGE_MS = Math.min(config.collectors.maxSnapshotAgeMs, config.freshness.maxQuoteAgeMs);
// Live snapshots are deliberately much shorter lived than prematch ones.
const LIVE_MAX_AGE_MS = config.collectors.maxLiveSnapshotAgeMs;
export const SNAPSHOT_SOURCES: readonly SourceId[] = [
  '1win', 'polymarket', 'kalshi', 'riobet', 'duel', 'bcgame', 'betboom', 'roobet', '500casino',
  'cloudbet', 'melbet', 'olimpbet', 'pari', 'fonbet', 'shuffle', 'stake', 'winline', 'zenit',
];

export interface SourceSnapshot {
  sourceId: SourceId;
  batchId: string;
  capturedAt: string;
  quotes: RawQuote[];
}

export interface SnapshotStatusEntry {
  sourceId: SourceId;
  capturedAt: string;
  receivedAt: string;
  count: number;
  fresh: boolean;
}

export type SnapshotKind = 'prematch' | 'live';

interface PushedSnapshot {
  snapshot: SourceSnapshot;
  receivedAt: string;
}

/*
 * Local worker -> hub fast path. The workers still write SQLite (durable
 * fallback), but the supervisor also receives the same snapshot over Node IPC
 * immediately. This avoids waiting for the hub's periodic SQLite read and for a
 * busy-lock retry inside the worker.
 */
const pushedSnapshots: Record<SnapshotKind, Map<SourceId, PushedSnapshot>> = {
  prematch: new Map(),
  live: new Map(),
};

/** Accept a snapshot received over IPC. Invalid/out-of-order pushes are ignored. */
export function acceptPushedSnapshot(
  kind: SnapshotKind,
  snapshot: SourceSnapshot,
  nowMs = Date.now(),
): 'accepted' | 'duplicate' | 'outdated' {
  const capturedTime = Date.parse(snapshot.capturedAt);
  if (!Number.isFinite(capturedTime) || capturedTime > nowMs + 30_000) {
    return 'outdated';
  }
  if (snapshot.quotes.some((quote) => quote.sourceId !== snapshot.sourceId)) {
    return 'outdated';
  }
  const cache = pushedSnapshots[kind];
  const current = cache.get(snapshot.sourceId);
  if (current?.snapshot.batchId === snapshot.batchId) return 'duplicate';
  if (current && Date.parse(current.snapshot.capturedAt) >= capturedTime) return 'outdated';
  cache.set(snapshot.sourceId, {
    snapshot,
    receivedAt: new Date(nowMs).toISOString(),
  });
  return 'accepted';
}

/** Testing/operator cleanup. */
export function clearPushedSnapshots(kind?: SnapshotKind): void {
  if (kind) {
    pushedSnapshots[kind].clear();
    return;
  }
  pushedSnapshots.prematch.clear();
  pushedSnapshots.live.clear();
}

/*
 * Prematch and live snapshots share one row shape and one lifecycle, so the
 * SQL lives here exactly once and every exported function only selects a table
 * plus its own age limit. Keeping the two in separate tables lets the hub treat
 * a short-lived live price independently of a long-lived prematch one.
 */
type SnapshotTable = 'collector_snapshots' | 'live_snapshots';

/** Atomic per-source replacement. */
function acceptSnapshotInto(
  table: SnapshotTable,
  snapshot: SourceSnapshot,
  db: DatabaseSync,
): 'accepted' | 'duplicate' | 'outdated' {
  const capturedTime = Date.parse(snapshot.capturedAt);
  if (!Number.isFinite(capturedTime) || capturedTime > Date.now() + 30_000) {
    throw new Error('Invalid or future collector snapshot timestamp');
  }
  if (snapshot.quotes.some((quote) => quote.sourceId !== snapshot.sourceId)) {
    throw new Error('Collector snapshot contains quotes from another source');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = db.prepare(`SELECT batch_id, captured_at FROM ${table} WHERE source_id = ?`)
      .get(snapshot.sourceId) as { batch_id: string; captured_at: string } | undefined;
    if (current?.batch_id === snapshot.batchId) {
      db.exec('COMMIT');
      return 'duplicate';
    }
    if (current && current.captured_at >= snapshot.capturedAt) {
      db.exec('COMMIT');
      return 'outdated';
    }
    db.prepare(`INSERT INTO ${table} (source_id, batch_id, captured_at, received_at, quotes_json)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(source_id) DO UPDATE SET
        batch_id=excluded.batch_id, captured_at=excluded.captured_at,
        received_at=excluded.received_at, quotes_json=excluded.quotes_json`)
      .run(snapshot.sourceId, snapshot.batchId, snapshot.capturedAt,
        new Date().toISOString(), JSON.stringify(snapshot.quotes));
    db.exec('COMMIT');
    return 'accepted';
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Ignore expired snapshots; never treat persisted history as a current price. */
function freshSnapshotsFrom(
  table: SnapshotTable,
  now: Date,
  maxAgeMs: number,
  db: DatabaseSync,
): SourceSnapshot[] {
  const rows = db.prepare(`SELECT source_id, batch_id, captured_at, quotes_json FROM ${table}`)
    .all() as Array<{ source_id: SourceId; batch_id: string; captured_at: string; quotes_json: string }>;
  return rows.flatMap((row) => {
    const age = now.getTime() - Date.parse(row.captured_at);
    if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) return [];
    try {
      const quotes: unknown = JSON.parse(row.quotes_json);
      if (!Array.isArray(quotes)) return [];
      return [{ sourceId: row.source_id, batchId: row.batch_id,
        capturedAt: row.captured_at, quotes: quotes as RawQuote[] }];
    } catch { return []; }
  });
}

function snapshotStatusFrom(
  table: SnapshotTable,
  now: Date,
  maxAgeMs: number,
  db: DatabaseSync,
): SnapshotStatusEntry[] {
  const rows = db.prepare(`SELECT source_id, captured_at, received_at, quotes_json FROM ${table}`)
    .all() as Array<{ source_id: SourceId; captured_at: string; received_at: string; quotes_json: string }>;
  return rows.map((row) => {
    const age = now.getTime() - Date.parse(row.captured_at);
    let count = 0;
    try { const q: unknown = JSON.parse(row.quotes_json); count = Array.isArray(q) ? q.length : 0; } catch { /* invalid snapshot */ }
    return { sourceId: row.source_id, capturedAt: row.captured_at, receivedAt: row.received_at, count,
      fresh: Number.isFinite(age) && age >= 0 && age <= maxAgeMs };
  });
}

/** Atomic per-source prematch replacement in the local SQLite database. */
export function acceptSnapshot(snapshot: SourceSnapshot, db: DatabaseSync = getDb()): 'accepted' | 'duplicate' | 'outdated' {
  return withBusyRetry(() => acceptSnapshotInto('collector_snapshots', snapshot, db));
}

/** Atomic per-source live replacement, kept apart from the prematch table. */
export function acceptLiveSnapshot(snapshot: SourceSnapshot, db: DatabaseSync = getDb()): 'accepted' | 'duplicate' | 'outdated' {
  return withBusyRetry(() => acceptSnapshotInto('live_snapshots', snapshot, db));
}

/**
 * A worker can lose the write lock to the hub's periodic persist, which writes
 * ~20k quotes in one transaction and can hold the lock for longer than the
 * 5 s busy timeout (seen live: "shuffle: fetch failed: database is locked",
 * leaving that source degraded for a whole cycle). Retry briefly instead of
 * dropping an entire scrape.
 */
function withBusyRetry<T>(write: () => T, attempts = 4): T {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return write();
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!/locked|busy/i.test(message)) throw error;
      const until = Date.now() + 400 * (attempt + 1);
      while (Date.now() < until) {
        // Synchronous sleep: this function is called from a worker's own loop,
        // and a blocking pause is preferable to discarding the snapshot.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, until - Date.now());
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Overlay a newer snapshot received over IPC on top of the durable SQLite row. */
function mergePushedSnapshots(
  kind: SnapshotKind,
  rows: SourceSnapshot[],
  now: Date,
  maxAgeMs: number,
): SourceSnapshot[] {
  const bySource = new Map(rows.map((row) => [row.sourceId, row]));
  for (const [sourceId, entry] of pushedSnapshots[kind]) {
    const age = now.getTime() - Date.parse(entry.snapshot.capturedAt);
    if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) continue;
    const current = bySource.get(sourceId);
    if (current && Date.parse(current.capturedAt) >= Date.parse(entry.snapshot.capturedAt)) continue;
    bySource.set(sourceId, entry.snapshot);
  }
  return [...bySource.values()];
}

function mergePushedStatus(
  kind: SnapshotKind,
  rows: SnapshotStatusEntry[],
  now: Date,
  maxAgeMs: number,
): SnapshotStatusEntry[] {
  const bySource = new Map(rows.map((row) => [row.sourceId, row]));
  for (const [sourceId, entry] of pushedSnapshots[kind]) {
    const age = now.getTime() - Date.parse(entry.snapshot.capturedAt);
    if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) continue;
    const current = bySource.get(sourceId);
    if (current && Date.parse(current.capturedAt) >= Date.parse(entry.snapshot.capturedAt)) continue;
    bySource.set(sourceId, {
      sourceId,
      capturedAt: entry.snapshot.capturedAt,
      receivedAt: entry.receivedAt,
      count: entry.snapshot.quotes.length,
      fresh: true,
    });
  }
  return [...bySource.values()];
}

/** Ignore expired prematch snapshots; never treat persisted history as a current price. */
export function freshSnapshots(now: Date, db: DatabaseSync = getDb()): SourceSnapshot[] {
  return mergePushedSnapshots(
    'prematch',
    freshSnapshotsFrom('collector_snapshots', now, MAX_AGE_MS, db),
    now,
    MAX_AGE_MS,
  );
}

/** Live prices expire in seconds, far sooner than prematch ones. */
export function freshLiveSnapshots(now: Date, db: DatabaseSync = getDb()): SourceSnapshot[] {
  return mergePushedSnapshots(
    'live',
    freshSnapshotsFrom('live_snapshots', now, LIVE_MAX_AGE_MS, db),
    now,
    LIVE_MAX_AGE_MS,
  );
}

export function snapshotStatus(now: Date, db: DatabaseSync = getDb()): SnapshotStatusEntry[] {
  return mergePushedStatus(
    'prematch',
    snapshotStatusFrom('collector_snapshots', now, MAX_AGE_MS, db),
    now,
    MAX_AGE_MS,
  );
}

export function liveSnapshotStatus(now: Date, db: DatabaseSync = getDb()): SnapshotStatusEntry[] {
  return mergePushedStatus(
    'live',
    snapshotStatusFrom('live_snapshots', now, LIVE_MAX_AGE_MS, db),
    now,
    LIVE_MAX_AGE_MS,
  );
}

/** Durable refresh signal: workers check it between scrapes; no network listener. */
export function requestCollectorRefresh(sources: readonly SourceId[], db: DatabaseSync = getDb()): void {
  const requestedAt = new Date().toISOString();
  const upsert = db.prepare(`INSERT INTO collector_refresh_requests (source_id, requested_at)
    VALUES (?, ?) ON CONFLICT(source_id) DO UPDATE SET requested_at = excluded.requested_at`);
  for (const source of sources) upsert.run(source, requestedAt);
}

export function pendingCollectorRefresh(source: SourceId, lastStartedAt: string,
  db: DatabaseSync = getDb()): boolean {
  const row = db.prepare('SELECT requested_at FROM collector_refresh_requests WHERE source_id = ?')
    .get(source) as { requested_at: string } | undefined;
  return !!row && row.requested_at > lastStartedAt;
}
