import { describe, expect, it } from 'vitest';
import type { OddsQuote, RawQuote, SourceId } from '../domain/types.js';
import { eligibleSportQuote, prematchOnly, prematchSportQuote } from '../normalization/sports.js';
import { evaluateFreshness, sourceQuoteAgeSeconds } from '../engine/freshness.js';
import { normalizeQuote } from '../normalization/normalize.js';
import { runEngine } from '../engine/arbitrage.js';
import { config } from '../config.js';

const now = new Date('2026-10-16T10:00:00.000Z');

// Test-only view for exercising rollout flags without rebuilding the config
// module. Runtime config is intentionally read-only.
const freshnessConfig = config.freshness as unknown as {
  liveSourceAgeGateEnabled: boolean;
  liveStaleHardGateEnabled: boolean;
  maxLiveLegSkewMs: number;
};

function raw(
  sport: string,
  startTime: string | null,
  opts: { isLive?: boolean; sourceUpdatedAt?: string; sourceId?: SourceId } = {},
): RawQuote {
  return {
    sourceId: opts.sourceId ?? 'bcgame',
    externalEventId: opts.isLive ? 'betby_bcgame_live_e1' : 'betby_bcgame_e1',
    externalMarketId: 'betby_bcgame_e1:mw',
    externalOutcomeId: 'betby_bcgame_e1:mw:home',
    rawEventTitle: 'Alpha - Beta',
    rawMarketTitle: 'Match Winner (12)',
    rawOutcomeLabel: 'Home',
    rawValue: 2.1,
    oddsType: 'decimal',
    side: 'yes',
    currency: 'USD',
    priceSide: 'ask',
    ...(opts.sourceUpdatedAt ? { sourceUpdatedAt: opts.sourceUpdatedAt } : {}),
    metadata: {
      sport,
      startTime,
      ...(opts.isLive ? { isLive: true } : {}),
    },
  };
}

describe('live esports scope', () => {  it('accepts a live esports quote even when its start time is in the past', () => {
    const accepted = eligibleSportQuote(raw('cs2', '2026-10-16T09:00:00Z', { isLive: true }), now);
    expect(accepted).not.toBeNull();
    expect(accepted?.metadata?.sport).toBe('esports');
    expect(accepted?.metadata?.isLive).toBe(true);
  });

  it('accepts a live esports quote with no start time at all', () => {
    const accepted = eligibleSportQuote(raw('valorant', null, { isLive: true }), now);
    expect(accepted).not.toBeNull();
    expect(accepted?.metadata?.sport).toBe('esports');
  });

  it('rejects live soccer and live tennis', () => {
    expect(eligibleSportQuote(raw('soccer', '2026-10-16T09:00:00Z', { isLive: true }), now)).toBeNull();
    expect(eligibleSportQuote(raw('tennis', null, { isLive: true }), now)).toBeNull();
  });

  it('rejects virtual sport even when it is live', () => {
    expect(eligibleSportQuote(raw('esoccer', '2026-10-16T09:00:00Z', { isLive: true }), now)).toBeNull();
  });

  it('still requires a future start for prematch esports', () => {
    expect(eligibleSportQuote(raw('cs2', '2026-10-16T09:00:00Z', { isLive: false }), now)).toBeNull();
    expect(eligibleSportQuote(raw('cs2', null, { isLive: false }), now)).toBeNull();
    expect(
      eligibleSportQuote(raw('cs2', '2026-10-16T12:00:00Z', { isLive: false }), now)?.metadata?.sport,
    ).toBe('esports');
  });

  it('leaves the prematch helper untouched', () => {
    // The live-tolerant helper must not widen prematch-style filtering.
    expect(prematchSportQuote(raw('cs2', '2026-10-16T09:00:00Z', { isLive: true }), now)).toBeNull();
  });
});

describe('live freshness window', () => {
  const aged = (isLive: boolean, ageMs: number): OddsQuote =>
    normalizeQuote(raw('cs2', null, { isLive }), { observedAt: new Date(now.getTime() - ageMs) });

  it('expires live quotes far sooner than prematch quotes', () => {
    // 60s old: live is already stale, prematch is still comfortably fresh.
    expect(config.freshness.maxLiveQuoteAgeMs).toBeLessThan(config.freshness.maxQuoteAgeMs);
    expect(evaluateFreshness(aged(true, 60_000), now).isFresh).toBe(false);
    expect(evaluateFreshness(aged(false, 60_000), now).isFresh).toBe(true);
  });

  it('keeps a very recent live quote usable', () => {
    expect(evaluateFreshness(aged(true, 5_000), now).isFresh).toBe(true);
  });

  it('expires a 15-second-old live quote', () => {
    expect(evaluateFreshness(aged(true, 15_000), now).isFresh).toBe(false);
  });

  it('uses a tighter skew limit for live legs', () => {
    expect(config.freshness.maxLiveLegSkewMs).toBeLessThan(config.freshness.maxLegSkewMs);
  });

  it('can reject a freshly observed quote whose venue timestamp is 22 minutes old', () => {
    const sourceUpdatedAt = new Date(now.getTime() - 22 * 60_000).toISOString();
    const quote = normalizeQuote(
      raw('cs2', null, { isLive: true, sourceUpdatedAt, sourceId: 'melbet' }),
      { observedAt: now },
    );

    // Default rollout stays compatible: observation age alone is still fresh.
    expect(evaluateFreshness(quote, now).isFresh).toBe(true);
    // The proposed source-age gate sees the real venue age.
    const gated = evaluateFreshness(quote, now, { checkSourceAge: true });
    expect(gated.isFresh).toBe(false);
    expect(gated.sourceAgeSeconds).toBe(22 * 60);
    expect(sourceQuoteAgeSeconds(quote, now)).toBe(22 * 60);
    expect(gated.reason).toContain('source-age');

    // Cloudbet's Last-Modified is not a price timestamp: keep it out of the
    // source-age allowlist to avoid hiding a valid live book.
    const cloudbet = normalizeQuote(
      raw('cs2', null, { isLive: true, sourceUpdatedAt, sourceId: 'cloudbet' }),
      { observedAt: now },
    );
    expect(evaluateFreshness(cloudbet, now, { checkSourceAge: true }).isFresh).toBe(true);
  });
});

function engineQuote(
  sourceId: SourceId,
  outcome: 'home' | 'away',
  odds: number,
  isLive: boolean,
  sourceUpdatedAt?: string,
): OddsQuote {
  const quote = normalizeQuote(
    {
      sourceId,
      externalEventId: isLive ? `betby_${sourceId}_live_e1` : `betby_${sourceId}_e1`,
      externalMarketId: 'm1',
      externalOutcomeId: `m1:${outcome}`,
      rawEventTitle: 'Alpha - Beta',
      rawMarketTitle: 'Match Winner (12)',
      rawOutcomeLabel: outcome,
      rawValue: odds,
      oddsType: 'decimal',
      side: outcome === 'away' ? 'no' : 'yes',
      currency: 'USD',
      priceSide: 'ask',
      ...(sourceUpdatedAt ? { sourceUpdatedAt } : {}),
      metadata: {
        sport: 'esports',
        startTime: isLive ? null : '2026-06-01T18:00:00.000Z',
        outcomes: ['home', 'away'],
        betbyMarketId: '186',
        ...(isLive ? { isLive: true } : {}),
      },
    },
    { observedAt: now },
  );
  quote.canonicalEventId = 'evt-live-separation';
  return quote;
}

describe('engine: live source-age and stale-row gates', () => {
  it('removes a live opportunity when the venue timestamp is 22 minutes old', () => {
    const sourceUpdatedAt = new Date(now.getTime() - 22 * 60_000).toISOString();
    const quotes = [
      engineQuote('polymarket', 'home', 2.1, true),
      engineQuote('melbet', 'away', 2.1, true, sourceUpdatedAt),
    ];
    const previous = freshnessConfig.liveSourceAgeGateEnabled;
    try {
      freshnessConfig.liveSourceAgeGateEnabled = false;
      const baseline = runEngine({
        quotes,
        events: [],
        reachableSources: new Set(['polymarket', 'melbet']),
        now,
      });
      expect(baseline.opportunities.length).toBeGreaterThan(0);

      freshnessConfig.liveSourceAgeGateEnabled = true;
      const gated = runEngine({
        quotes,
        events: [],
        reachableSources: new Set(['polymarket', 'melbet']),
        now,
      });
      expect(gated.opportunities).toHaveLength(0);
      expect(gated.staleQuotes).toBe(1);
    } finally {
      freshnessConfig.liveSourceAgeGateEnabled = previous;
    }
  });

  it('can hide a visible row with observedAt skew without changing matching', () => {
    const quotes = [
      engineQuote('polymarket', 'home', 2.1, true),
      engineQuote('melbet', 'away', 2.1, true),
    ];
    quotes[1]!.observedAt = new Date(now.getTime() - 5_000).toISOString();
    const previousHardGate = freshnessConfig.liveStaleHardGateEnabled;
    const previousSkew = freshnessConfig.maxLiveLegSkewMs;
    try {
      freshnessConfig.maxLiveLegSkewMs = 1;
      freshnessConfig.liveStaleHardGateEnabled = false;
      const baseline = runEngine({
        quotes,
        events: [],
        reachableSources: new Set(['polymarket', 'melbet']),
        now,
      });
      expect(baseline.opportunities.length).toBeGreaterThan(0);

      freshnessConfig.liveStaleHardGateEnabled = true;
      const gated = runEngine({
        quotes,
        events: [],
        reachableSources: new Set(['polymarket', 'melbet']),
        now,
      });
      expect(gated.opportunities).toHaveLength(0);
    } finally {
      freshnessConfig.liveStaleHardGateEnabled = previousHardGate;
      freshnessConfig.maxLiveLegSkewMs = previousSkew;
    }
  });
});

describe('engine: live and prematch never share a group', () => {
  it('does not combine a live leg with a prematch leg of the same event', () => {
    const result = runEngine({
      quotes: [
        engineQuote('bcgame', 'home', 2.1, true),
        engineQuote('bcgame', 'away', 2.1, false),
      ],
      events: [],
      reachableSources: new Set(),
      now,
    });

    // One live group and one prematch group, each incomplete on its own. If the
    // two had been mixed they would look like a complete two-way market.
    expect(result.opportunities).toHaveLength(0);
    expect(result.incompleteOutcomeSets).toBe(2);
  });
});

describe('prematchOnly: a prematch capture never publishes in-play prices', () => {
  it('drops the isLive quotes a venue ships with its prematch page', () => {
    const quotes = [
      raw('cs2', '2026-10-16T12:00:00Z', { isLive: false }),
      { ...raw('cs2', null, { isLive: true }), externalOutcomeId: 'live-1' },
      { ...raw('cs2', null, { isLive: true }), externalOutcomeId: 'live-2' },
    ];
    const kept = prematchOnly(quotes);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.metadata?.isLive).toBeUndefined();
  });

  it('keeps an entirely prematch capture untouched', () => {
    const quotes = [
      raw('cs2', '2026-10-16T12:00:00Z'),
      { ...raw('dota2', '2026-10-16T13:00:00Z'), externalOutcomeId: 'm2' },
    ];
    expect(prematchOnly(quotes)).toHaveLength(2);
  });
});
