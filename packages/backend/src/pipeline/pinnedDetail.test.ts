import { describe, expect, it } from 'vitest';
import type { ArbitrageLeg, ArbitrageOpportunity, CanonicalEvent } from '../domain/types.js';
import {
  pickPinnedOpportunity,
  refreshPinnedSnapshot,
  type PinnedOpportunitySnapshot,
} from './pinnedDetail.js';

function leg(
  sourceId: string,
  outcomeId: string,
  side: ArbitrageLeg['side'] = 'yes',
): ArbitrageLeg {
  return {
    sourceId: sourceId as ArbitrageLeg['sourceId'],
    outcomeId,
    outcomeLabel: outcomeId,
    side,
    quote: 2,
    oddsType: 'decimal',
    decimalOdds: 2,
    contractPrice: null,
    stake: 0,
    commissionRate: 0,
    liquidity: null,
    volumeUsd: null,
    effectivePrice: null,
    observedAt: '2026-11-05T12:00:00.000Z',
    isDemo: false,
    selectionReason: 'test',
  };
}

function opportunity(
  id: string,
  marketKey: string,
  roi: number,
  startTime = '2026-11-07T18:00:00.000Z',
  legs: ArbitrageLeg[] = [],
): ArbitrageOpportunity {
  return {
    id,
    canonicalEventId: 'event-1',
    eventTitle: 'Alpha vs Beta',
    sport: 'esports',
    startTime,
    marketType: 'map_winner',
    line: 1,
    marketKey,
    legs,
    impliedProbabilitySum: 0.9,
    grossRoiPercent: roi,
    netRoiPercent: roi,
    isPreliminary: false,
    isLive: false,
    currency: 'USD',
    budgetUsed: 100,
    theoreticalPayout: 105,
    theoreticalProfit: 5,
    roundedProfit: null,
    freshnessStatus: 'fresh',
    validationStatus: 'candidate',
    confidence: 1,
    oldestLegAgeSeconds: 0,
    hasTimeSkew: false,
    isDemo: false,
    detectedAt: '2026-11-05T12:00:00.000Z',
    updatedAt: '2026-11-05T12:00:00.000Z',
    notes: [],
  };
}

const event: CanonicalEvent = {
  id: 'event-1',
  sport: 'esports',
  participants: ['alpha', 'beta'],
  titles: ['Alpha vs Beta'],
  startTime: '2026-11-07T18:00:00.000Z',
  league: 'CS2',
  externalRefs: [],
  confidence: 1,
  matchReason: 'fixture',
  reviewStatus: 'confirmed',
  createdAt: '2026-11-05T12:00:00.000Z',
  updatedAt: '2026-11-05T12:00:00.000Z',
};

describe('pinned detail refresh', () => {
  it('updates a pinned positive row to its current negative row without marking it stale', () => {
    const pinned = opportunity('arb-old', 'family-1', 4);
    const snapshot: PinnedOpportunitySnapshot = {
      opportunity: pinned,
      event,
      pinnedAt: '2026-11-05T12:00:00.000Z',
      updatedAt: '2026-11-05T12:00:00.000Z',
      stale: false,
      eventFinished: false,
    };
    const now = new Date('2026-11-05T12:01:00.000Z');
    refreshPinnedSnapshot(snapshot, [opportunity('arb-old', 'family-1', -3)], [event], now);

    expect(snapshot.opportunity.id).toBe('arb-old');
    expect(snapshot.opportunity.netRoiPercent).toBe(-3);
    expect(snapshot.stale).toBe(false);
    expect(snapshot.updatedAt).toBe(now.toISOString());
  });

  it('follows a current negative row with the same tickets when the exact id disappears', () => {
    const legs = [leg('riobet', 'map-1-home'), leg('polymarket', 'map-1-away', 'no')];
    const pinned = opportunity('arb-old', 'family-1', 4, undefined, legs);
    const snapshot: PinnedOpportunitySnapshot = {
      opportunity: pinned,
      event,
      pinnedAt: '2026-11-05T12:00:00.000Z',
      updatedAt: '2026-11-05T12:00:00.000Z',
      stale: false,
      eventFinished: false,
    };
    const now = new Date('2026-11-05T12:01:00.000Z');
    refreshPinnedSnapshot(
      snapshot,
      [opportunity('arb-new', 'family-1', -3, undefined, legs)],
      [event],
      now,
    );

    expect(snapshot.opportunity.id).toBe('arb-new');
    expect(snapshot.opportunity.netRoiPercent).toBe(-3);
    expect(snapshot.stale).toBe(false);
    expect(snapshot.updatedAt).toBe(now.toISOString());
  });

  it('never switches a pinned row to another venue pair in the same family', () => {
    const originalLegs = [
      leg('riobet', 'map-1-home'),
      leg('polymarket', 'map-1-away', 'no'),
    ];
    const switchedLegs = [
      leg('polymarket', 'map-1-home'),
      leg('duel', 'map-1-away', 'no'),
    ];
    const pinned = opportunity('arb-old', 'family-1', 4, undefined, originalLegs);
    const snapshot: PinnedOpportunitySnapshot = {
      opportunity: pinned,
      event,
      pinnedAt: '2026-11-05T12:00:00.000Z',
      updatedAt: '2026-11-05T12:00:00.000Z',
      stale: false,
      eventFinished: false,
    };
    refreshPinnedSnapshot(
      snapshot,
      [opportunity('arb-new', 'family-1', 8, undefined, switchedLegs)],
      [event],
      new Date('2026-11-05T12:01:00.000Z'),
    );

    expect(snapshot.opportunity.id).toBe('arb-old');
    expect(snapshot.opportunity.legs).toEqual(originalLegs);
    expect(snapshot.stale).toBe(true);
  });

  it('keeps the last values but marks them stale when no current row exists', () => {
    const last = opportunity('arb-old', 'family-1', 4);
    const snapshot: PinnedOpportunitySnapshot = {
      opportunity: last,
      event,
      pinnedAt: '2026-11-05T12:00:00.000Z',
      updatedAt: '2026-11-05T12:00:00.000Z',
      stale: false,
      eventFinished: false,
    };
    refreshPinnedSnapshot(
      snapshot,
      [opportunity('arb-other', 'different-family', -1)],
      [event],
      new Date('2026-11-05T12:01:00.000Z'),
    );

    expect(snapshot.opportunity).toBe(last);
    expect(snapshot.opportunity.netRoiPercent).toBe(4);
    expect(snapshot.stale).toBe(true);
  });

  it('resumes updating when the source returns', () => {
    const snapshot: PinnedOpportunitySnapshot = {
      opportunity: opportunity('arb-old', 'family-1', 4),
      event,
      pinnedAt: '2026-11-05T12:00:00.000Z',
      updatedAt: '2026-11-05T12:00:00.000Z',
      stale: true,
      eventFinished: false,
    };
    refreshPinnedSnapshot(
      snapshot,
      [opportunity('arb-old', 'family-1', -2)],
      [event],
      new Date('2026-11-05T12:02:00.000Z'),
    );

    expect(snapshot.opportunity.netRoiPercent).toBe(-2);
    expect(snapshot.stale).toBe(false);
  });

  it('marks the detail finished once the event grace window has passed', () => {
    const oldEvent = { ...event, startTime: '2020-01-01T00:00:00.000Z' };
    const snapshot: PinnedOpportunitySnapshot = {
      opportunity: opportunity('arb-old', 'family-1', 4, oldEvent.startTime),
      event: oldEvent,
      pinnedAt: '2026-11-05T12:00:00.000Z',
      updatedAt: '2026-11-05T12:00:00.000Z',
      stale: false,
      eventFinished: false,
    };
    refreshPinnedSnapshot(snapshot, [], [oldEvent], new Date('2026-11-05T12:00:00.000Z'));
    expect(snapshot.eventFinished).toBe(true);
  });

  it('never follows a different market family by id fallback', () => {
    expect(pickPinnedOpportunity(
      'arb-old',
      { marketKey: 'family-1' },
      [opportunity('arb-other', 'family-2', 9)],
    )).toBeNull();
  });

  it('matches a pending pin by the supplied ticket signature', () => {
    const originalLegs = [leg('riobet', 'map-1-home'), leg('polymarket', 'map-1-away', 'no')];
    const switchedLegs = [leg('polymarket', 'map-1-home'), leg('duel', 'map-1-away', 'no')];
    const signature = JSON.stringify(
      originalLegs
        .map((item) => [item.sourceId, item.outcomeId, item.side])
        .sort((a, b) => a.join('\0').localeCompare(b.join('\0'))),
    );
    const switched = opportunity('arb-new', 'family-1', 8, undefined, switchedLegs);

    expect(pickPinnedOpportunity(
      'arb-old',
      { marketKey: 'family-1', legSignature: signature },
      [switched],
    )).toBeNull();
  });
});
