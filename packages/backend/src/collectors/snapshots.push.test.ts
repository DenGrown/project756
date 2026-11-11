import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { RawQuote } from '../domain/types.js';
import {
  acceptPushedSnapshot,
  clearPushedSnapshots,
  freshLiveSnapshots,
  type SourceSnapshot,
} from './snapshots.js';

const NOW = new Date('2026-11-11T12:00:00.000Z');

function quote(): RawQuote {
  return {
    sourceId: 'duel',
    externalEventId: 'evt',
    externalMarketId: 'market',
    externalOutcomeId: 'home',
    rawEventTitle: 'A - B',
    rawMarketTitle: 'Match Winner',
    rawOutcomeLabel: 'Home',
    rawValue: 2,
    oddsType: 'decimal',
    side: 'yes',
  };
}

function snapshot(batchId: string, capturedAt: string): SourceSnapshot {
  return { sourceId: 'duel', batchId, capturedAt, quotes: [quote()] };
}

function dbWith(row?: { batchId: string; capturedAt: string }): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE live_snapshots (
    source_id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL,
    captured_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    quotes_json TEXT NOT NULL
  )`);
  if (row) {
    db.prepare(`INSERT INTO live_snapshots
      (source_id, batch_id, captured_at, received_at, quotes_json)
      VALUES (?, ?, ?, ?, ?)`)
      .run('duel', row.batchId, row.capturedAt, NOW.toISOString(), JSON.stringify([quote()]));
  }
  return db;
}

afterEach(() => clearPushedSnapshots());

describe('pushed live snapshots', () => {
  it('overrides a newer durable row with a newer pushed row', () => {
    const db = dbWith({ batchId: 'db', capturedAt: '2026-11-11T11:59:58.000Z' });
    expect(acceptPushedSnapshot('live', snapshot('push', '2026-11-11T11:59:59.000Z'))).toBe('accepted');
    expect(freshLiveSnapshots(NOW, db).map((item) => item.batchId)).toEqual(['push']);
  });

  it('keeps the durable row when it is newer than the push', () => {
    const db = dbWith({ batchId: 'db', capturedAt: '2026-11-11T11:59:59.500Z' });
    acceptPushedSnapshot('live', snapshot('push', '2026-11-11T11:59:59.000Z'));
    expect(freshLiveSnapshots(NOW, db).map((item) => item.batchId)).toEqual(['db']);
  });

  it('deduplicates the same push batch', () => {
    const pushed = snapshot('push', '2026-11-11T11:59:59.000Z');
    expect(acceptPushedSnapshot('live', pushed)).toBe('accepted');
    expect(acceptPushedSnapshot('live', pushed)).toBe('duplicate');
    expect(acceptPushedSnapshot('live', snapshot('older', '2026-11-11T11:59:58.000Z'))).toBe('outdated');
  });
});
