/** Run with `npx tsx src/collectors/snapshots.integration.ts` (Node >= 22.5). */
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import type { RawQuote } from '../domain/types.js';
import { config } from '../config.js';
import { acceptSnapshot, freshSnapshots, snapshotStatus, requestCollectorRefresh,
  pendingCollectorRefresh, acceptLiveSnapshot, freshLiveSnapshots,
  liveSnapshotStatus } from './snapshots.js';

const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE collector_snapshots (
  source_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, captured_at TEXT NOT NULL,
  received_at TEXT NOT NULL, quotes_json TEXT NOT NULL
)`);
db.exec(`CREATE TABLE collector_refresh_requests (
  source_id TEXT PRIMARY KEY, requested_at TEXT NOT NULL
)`);
db.exec(`CREATE TABLE live_snapshots (
  source_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, captured_at TEXT NOT NULL,
  received_at TEXT NOT NULL, quotes_json TEXT NOT NULL
)`);
const quote: RawQuote = {
  sourceId: 'roobet', externalEventId: 'event', externalMarketId: 'winner',
  externalOutcomeId: 'home', rawEventTitle: 'Alpha vs Beta',
  rawMarketTitle: 'Match Winner (12)', rawOutcomeLabel: 'Home', rawValue: 2.2,
  oddsType: 'decimal', metadata: { sport: 'esports', startTime: '2027-01-01T00:00:00Z' },
};
const capturedAt = new Date().toISOString();
const snapshot = { sourceId: 'roobet' as const, batchId: 'batch-1',
  capturedAt, quotes: [quote] };
assert.equal(acceptSnapshot(snapshot, db), 'accepted');
assert.equal(acceptSnapshot(snapshot, db), 'duplicate');
assert.equal(acceptSnapshot({ ...snapshot, batchId: 'old', capturedAt: new Date(Date.parse(capturedAt) - 60_000).toISOString() }, db), 'outdated');
const prematchMax = Math.min(config.collectors.maxSnapshotAgeMs, config.freshness.maxQuoteAgeMs);
assert.equal(freshSnapshots(new Date(Date.parse(capturedAt) + prematchMax), db).length, 1);
assert.equal(freshSnapshots(new Date(Date.parse(capturedAt) + prematchMax + 1_000), db).length, 0);
assert.equal(snapshotStatus(new Date(Date.parse(capturedAt) + prematchMax + 1_000), db)[0]?.fresh, false);
assert.throws(() => acceptSnapshot({ ...snapshot, batchId: 'mixed',
  quotes: [{ ...quote, sourceId: 'duel' }] }, db), /another source/);
requestCollectorRefresh(['roobet'], db);
assert.equal(pendingCollectorRefresh('roobet', new Date(Date.now() - 60_000).toISOString(), db), true);

/*
 * Live snapshots share the exact same lifecycle, but their own table and a
 * much shorter TTL: a live price is only usable for seconds.
 */
const liveMax = config.collectors.maxLiveSnapshotAgeMs;
const liveCapturedAt = new Date().toISOString();
const liveQuote: RawQuote = { ...quote, metadata: { ...quote.metadata, isLive: true } };
const liveSnapshot = { sourceId: 'roobet' as const, batchId: 'live-1',
  capturedAt: liveCapturedAt, quotes: [liveQuote] };
assert.equal(acceptLiveSnapshot(liveSnapshot, db), 'accepted');
assert.equal(acceptLiveSnapshot(liveSnapshot, db), 'duplicate');
assert.equal(acceptLiveSnapshot({ ...liveSnapshot, batchId: 'live-old',
  capturedAt: new Date(Date.parse(liveCapturedAt) - liveMax - 1_000).toISOString() }, db), 'outdated');
assert.equal(freshLiveSnapshots(new Date(Date.parse(liveCapturedAt) + liveMax), db).length, 1);
assert.equal(freshLiveSnapshots(new Date(Date.parse(liveCapturedAt) + liveMax + 1_000), db).length, 0);
assert.equal(liveSnapshotStatus(new Date(Date.parse(liveCapturedAt) + liveMax + 1_000), db)[0]?.fresh, false);
assert.throws(() => acceptLiveSnapshot({ ...liveSnapshot, batchId: 'live-mixed',
  quotes: [{ ...liveQuote, sourceId: 'duel' }] }, db), /another source/);

db.close();
console.log('collector snapshot integration OK');
