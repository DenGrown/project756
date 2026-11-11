import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { ArbitrageOpportunity } from '../domain/types.js';
import {
  OpportunityHistoryRecorder,
  downsampleHistory,
  historyLegsFresh,
  type OpportunityHistoryPoint,
} from './opportunityHistory.js';
import {
  createOpportunityHistoryRecorder,
  queryOpportunityHistory,
} from './opportunityHistoryStore.js';

function opportunity(
  id: string,
  gross: number,
  net: number | null,
  bookOdds: number,
  contractPrice: number,
): ArbitrageOpportunity {
  return {
    id,
    canonicalEventId: 'event-1',
    eventTitle: 'A - B',
    sport: 'esports',
    startTime: null,
    marketType: 'match_winner_no_draw',
    line: null,
    legs: [
      {
        sourceId: 'polymarket',
        outcomeId: 'poly-home',
        outcomeLabel: 'home',
        side: 'yes',
        quote: contractPrice,
        oddsType: 'contract_price',
        decimalOdds: null,
        contractPrice,
        stake: 40,
        commissionRate: 0,
        liquidity: 100,
        volumeUsd: 10_000,
        effectivePrice: contractPrice,
        observedAt: '2026-11-05T12:00:00.000Z',
        isDemo: false,
        selectionReason: 'fixture',
      },
      {
        sourceId: 'roobet',
        outcomeId: 'book-away',
        outcomeLabel: 'away',
        side: 'no',
        quote: bookOdds,
        oddsType: 'decimal',
        decimalOdds: bookOdds,
        contractPrice: null,
        stake: 40,
        commissionRate: 0,
        liquidity: 1000,
        volumeUsd: null,
        effectivePrice: null,
        observedAt: '2026-11-05T12:00:00.000Z',
        isDemo: false,
        selectionReason: 'fixture',
      },
    ],
    impliedProbabilitySum: 0.95,
    grossRoiPercent: gross,
    netRoiPercent: net,
    isPreliminary: false,
    isLive: false,
    currency: 'USD',
    budgetUsed: 100,
    theoreticalPayout: 105,
    theoreticalProfit: 5,
    roundedProfit: null,
    freshnessStatus: 'fresh',
    validationStatus: 'unverified',
    confidence: 0.9,
    oldestLegAgeSeconds: 0,
    hasTimeSkew: false,
    isDemo: false,
    detectedAt: '2026-11-05T12:00:00.000Z',
    updatedAt: '2026-11-05T12:00:00.000Z',
    notes: [],
  };
}

describe('opportunity history de-duplication', () => {
  it('appends only when the price or ROI actually changes', () => {
    const appended: Array<[string, OpportunityHistoryPoint]> = [];
    const recorder = new OpportunityHistoryRecorder((id, point) => appended.push([id, point]));
    const at = new Date('2026-11-05T12:00:00.000Z');

    expect(recorder.record(opportunity('arb-1', 2, 1.9, 2.05, 0.47), at)).toBe(true);
    expect(recorder.record(opportunity('arb-1', 2, 1.9, 2.05, 0.47), at)).toBe(false);
    expect(appended).toHaveLength(1);

    // Price move only, same ROI.
    expect(recorder.record(opportunity('arb-1', 2, 1.9, 2.05, 0.46), at)).toBe(true);
    // Bookmaker price move only.
    expect(recorder.record(opportunity('arb-1', 2, 1.9, 2.1, 0.46), at)).toBe(true);
    expect(appended).toHaveLength(3);

    // The initiator is the venue whose price moved.
    expect(appended[1]![1].sourceInitiator).toBe('polymarket');
    expect(appended[2]![1].sourceInitiator).toBe('roobet');
  });

  it('never mixes two opportunity ids inside one series', () => {
    const appended: Array<[string, OpportunityHistoryPoint]> = [];
    const recorder = new OpportunityHistoryRecorder((id, point) => appended.push([id, point]));
    const at = new Date('2026-11-05T12:00:00.000Z');

    recorder.record(opportunity('arb-1', 2, 1.9, 2.05, 0.47), at);
    recorder.record(opportunity('arb-2', 5, 4.5, 2.3, 0.44), at);
    recorder.record(opportunity('arb-1', 2, 1.9, 2.05, 0.47), at);

    expect(appended.map(([id]) => id)).toEqual(['arb-1', 'arb-2']);
  });
});

describe('durable opportunity history store', () => {
  function memoryDb(): DatabaseSync {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE arbitrage_history (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        opportunity_id    TEXT NOT NULL,
        captured_at       TEXT NOT NULL,
        gross_roi_percent REAL NOT NULL,
        net_roi_percent   REAL,
        legs_json         TEXT NOT NULL,
        source_initiator  TEXT,
        bankroll          REAL NOT NULL
      )
    `);
    return db;
  }

  it('writes only changes, reloads the last point after restart, and keeps ids separate', () => {
    const db = memoryDb();
    try {
      const at = new Date('2026-11-05T12:00:00.000Z');
      const recorder = createOpportunityHistoryRecorder(db);

      expect(recorder.record(opportunity('arb-1', 2, 1.9, 2.05, 0.47), at)).toBe(true);
      expect(recorder.record(opportunity('arb-1', 2, 1.9, 2.05, 0.47), at)).toBe(false);

      // A restart loads the newest stored point, so an identical tick stays a no-op.
      const restarted = createOpportunityHistoryRecorder(db);
      expect(restarted.record(
        opportunity('arb-1', 2, 1.9, 2.05, 0.47),
        new Date('2026-11-05T12:01:00.000Z'),
      )).toBe(false);
      expect(restarted.record(
        opportunity('arb-1', 2, 1.9, 2.1, 0.47),
        new Date('2026-11-05T12:02:00.000Z'),
      )).toBe(true);
      expect(restarted.record(
        opportunity('arb-2', 5, 4.5, 2.3, 0.44),
        new Date('2026-11-05T12:02:00.000Z'),
      )).toBe(true);

      const count = db.prepare(
        'SELECT COUNT(*) AS c FROM arbitrage_history',
      ).get() as { c: number };
      expect(Number(count.c)).toBe(3);
      expect(queryOpportunityHistory('arb-1', null, db)).toHaveLength(2);
      expect(queryOpportunityHistory('arb-2', null, db)).toHaveLength(1);
      expect(queryOpportunityHistory('missing', null, db)).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe('history downsampling', () => {
  it('keeps first, last, minimum and maximum while bounding the point count', () => {
    const points: OpportunityHistoryPoint[] = Array.from({ length: 1000 }, (_, index) => ({
      at: new Date(Date.UTC(2026, 10, 5, 12, 0, 0) + index * 1000).toISOString(),
      roiPercent: Math.sin(index / 20) * 3 + index / 1000,
      grossRoiPercent: Math.sin(index / 20) * 3 + index / 1000,
      netRoiPercent: null,
      legs: [],
      sourceInitiator: null,
      bankroll: 100,
    }));
    points[300] = { ...points[300]!, roiPercent: -50, grossRoiPercent: -50 };
    points[700] = { ...points[700]!, roiPercent: 99, grossRoiPercent: 99 };

    const sampled = downsampleHistory(points, 300);
    expect(sampled.length).toBeLessThanOrEqual(300);
    expect(sampled[0]).toBe(points[0]);
    expect(sampled[sampled.length - 1]).toBe(points[999]);
    expect(sampled.some((point) => point.roiPercent === -50)).toBe(true);
    expect(sampled.some((point) => point.roiPercent === 99)).toBe(true);
    // Ordered, no synthetic points.
    for (let i = 1; i < sampled.length; i += 1) {
      expect(Date.parse(sampled[i]!.at)).toBeGreaterThan(Date.parse(sampled[i - 1]!.at));
    }
  });

  it('returns an empty list for no history and never fabricates points', () => {
    expect(downsampleHistory([], 300)).toEqual([]);
  });
});

describe('history freshness guard', () => {
  it('rejects a snapshot whose leg observedAt is stale', () => {
    const fresh = opportunity('arb-1', 2, 1.9, 2.05, 0.47);
    const now = new Date('2026-11-05T12:00:00.000Z');
    expect(historyLegsFresh(fresh, now, 180_000)).toBe(true);

    const stale = opportunity('arb-1', 2, 1.9, 2.05, 0.47);
    stale.legs[1]!.observedAt = '2026-11-05T11:50:00.000Z';
    expect(historyLegsFresh(stale, now, 180_000)).toBe(false);
  });
});
