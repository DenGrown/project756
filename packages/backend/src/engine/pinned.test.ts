import { describe, expect, it } from 'vitest';
import { runEngine } from './arbitrage.js';
import { normalizeQuote } from '../normalization/normalize.js';
import type { CanonicalEvent, OddsQuote, RawQuote, SourceId } from '../domain/types.js';

function decimalQuote(
  sourceId: SourceId,
  externalEventId: string,
  outcome: 'home' | 'away',
  odds: number,
): OddsQuote {
  const raw: RawQuote = {
    sourceId,
    externalEventId,
    externalMarketId: `${externalEventId}:winner`,
    externalOutcomeId: `${externalEventId}:${outcome}`,
    rawEventTitle: 'Alpha vs Beta',
    rawMarketTitle: 'Match Winner (12)',
    rawOutcomeLabel: outcome,
    rawValue: odds,
    oddsType: 'decimal',
    side: outcome === 'home' ? 'yes' : 'no',
    currency: 'USD',
    commissionRate: 0,
    priceSide: 'ask',
    metadata: {
      sport: 'esports',
      startTime: '2026-11-07T18:00:00.000Z',
      outcomes: ['home', 'away'],
      competitorName: outcome === 'home' ? 'Alpha' : 'Beta',
    },
  };
  return normalizeQuote(raw, { observedAt: new Date() });
}

const event: CanonicalEvent = {
  id: 'event-pin',
  sport: 'esports',
  participants: ['alpha', 'beta'],
  titles: ['Alpha vs Beta'],
  startTime: '2026-11-07T18:00:00.000Z',
  league: 'CS2',
  externalRefs: [
    { sourceId: 'pari', externalEventId: 'book-alpha' },
    { sourceId: 'roobet', externalEventId: 'book-beta' },
  ],
  confidence: 1,
  matchReason: 'fixture',
  reviewStatus: 'auto',
  createdAt: '2026-11-05T12:00:00.000Z',
  updatedAt: '2026-11-05T12:00:00.000Z',
};

function withEvent(quote: OddsQuote): OddsQuote {
  return { ...quote, canonicalEventId: event.id };
}

/** Polymarket-style two-way contract (home/away), as the mixed path expects. */
function basketQuote(sourceId: SourceId, role: 'home' | 'away', price: number): OddsQuote {
  const raw: RawQuote = {
    sourceId,
    externalEventId: 'poly-alpha-beta',
    externalMarketId: 'poly-market',
    externalOutcomeId: `poly:${role}`,
    rawEventTitle: 'Alpha vs Beta',
    rawMarketTitle: 'Match Winner (12)',
    rawOutcomeLabel: role === 'home' ? 'Home' : 'Away',
    rawValue: price,
    oddsType: 'contract_price',
    side: 'yes',
    currency: 'USD',
    priceSide: 'ask',
    marketStatus: 'open',
    metadata: {
      sport: 'esports',
      startTime: '2026-11-07T18:00:00.000Z',
      outcomes: ['home', 'away'],
      competitorName: role === 'home' ? 'Alpha' : 'Beta',
      volumeUsd: 50_000,
      askLevels: [{ price, size: 1_000 }],
      feesEnabled: false,
      feeModeled: true,
    },
  };
  return withEvent(normalizeQuote(raw, { observedAt: new Date() }));
}

describe('pinned opportunity tracking', () => {
  it('rebuilds the exact id when it turns negative but keeps it out of the feed', () => {
    const profitable = runEngine({
      quotes: [
        withEvent(decimalQuote('pari', 'book-alpha', 'home', 2.2)),
        withEvent(decimalQuote('roobet', 'book-beta', 'away', 2.2)),
      ],
      events: [event],
      reachableSources: new Set<SourceId>(['pari', 'roobet']),
      now: new Date(),
    });
    expect(profitable.opportunities).toHaveLength(1);
    const id = profitable.opportunities[0]!.id;

    const negative = runEngine({
      quotes: [
        withEvent(decimalQuote('pari', 'book-alpha', 'home', 1.5)),
        withEvent(decimalQuote('roobet', 'book-beta', 'away', 1.5)),
      ],
      events: [event],
      reachableSources: new Set<SourceId>(['pari', 'roobet']),
      now: new Date(),
      trackedOpportunityIds: new Set([id]),
    });

    // Global feed stays positive-only.
    expect(negative.opportunities).toHaveLength(0);
    // The reserved scoped row still exists for the open detail.
    expect(negative.trackedOpportunities).toHaveLength(1);
    expect(negative.trackedOpportunities[0]!.id).toBe(id);
    expect(negative.trackedOpportunities[0]!.netRoiPercent ?? negative.trackedOpportunities[0]!.grossRoiPercent)
      .toBeLessThan(0);
  });

  it('does not build an unpinned negative row', () => {
    const negative = runEngine({
      quotes: [
        withEvent(decimalQuote('pari', 'book-alpha', 'home', 1.5)),
        withEvent(decimalQuote('roobet', 'book-beta', 'away', 1.5)),
      ],
      events: [event],
      reachableSources: new Set<SourceId>(['pari', 'roobet']),
      now: new Date(),
    });
    expect(negative.opportunities).toHaveLength(0);
    expect(negative.trackedOpportunities).toHaveLength(0);
  });

  it('rebuilds a mixed negative row under the exact pinned id', () => {
    const positive = runEngine({
      quotes: [
        basketQuote('polymarket', 'home', 0.4),
        withEvent(decimalQuote('roobet', 'book-beta', 'away', 2.2)),
      ],
      events: [event],
      reachableSources: new Set<SourceId>(['polymarket', 'roobet']),
      now: new Date(),
    });
    expect(positive.opportunities).toHaveLength(1);
    const pinned = positive.opportunities[0]!;

    const negative = runEngine({
      quotes: [
        basketQuote('polymarket', 'home', 0.4),
        withEvent(decimalQuote('roobet', 'book-beta', 'away', 1.5)),
      ],
      events: [event],
      reachableSources: new Set<SourceId>(['polymarket', 'roobet']),
      now: new Date(),
      trackedOpportunityIds: new Set([pinned.id]),
    });

    expect(negative.opportunities).toHaveLength(0);
    expect(negative.trackedOpportunities).toHaveLength(1);
    expect(negative.trackedOpportunities[0]!.id).toBe(pinned.id);
    expect(negative.trackedOpportunities[0]!.netRoiPercent ?? negative.trackedOpportunities[0]!.grossRoiPercent)
      .toBeLessThan(0);
  });

  it('follows the same market family when the selected bookmaker source changes', () => {
    const positive = runEngine({
      quotes: [
        basketQuote('polymarket', 'home', 0.4),
        withEvent(decimalQuote('roobet', 'book-beta', 'away', 2.2)),
      ],
      events: [event],
      reachableSources: new Set<SourceId>(['polymarket', 'roobet']),
      now: new Date(),
    });
    expect(positive.opportunities).toHaveLength(1);
    const pinned = positive.opportunities[0]!;
    expect(pinned.marketKey).toBeTruthy();

    // roobet disappears; bcgame is the current (negative) venue pair.
    const negative = runEngine({
      quotes: [
        basketQuote('polymarket', 'home', 0.4),
        withEvent(decimalQuote('bcgame', 'book-third', 'away', 1.5)),
      ],
      events: [event],
      reachableSources: new Set<SourceId>(['polymarket', 'bcgame']),
      now: new Date(),
      trackedOpportunityIds: new Set([pinned.id]),
      trackedMarketKeys: new Set([pinned.marketKey!]),
    });

    expect(negative.opportunities).toHaveLength(0);
    expect(negative.trackedOpportunities).toHaveLength(1);
    expect(negative.trackedOpportunities[0]!.id).not.toBe(pinned.id);
    expect(negative.trackedOpportunities[0]!.marketKey).toBe(pinned.marketKey);
    expect(negative.trackedOpportunities[0]!.netRoiPercent ?? negative.trackedOpportunities[0]!.grossRoiPercent)
      .toBeLessThan(0);
  });
});
