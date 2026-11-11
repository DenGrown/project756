import { describe, expect, it } from 'vitest';
import type { ArbitrageOpportunity, CanonicalEvent } from '../domain/types.js';
import {
  buildFiftyFiftyScenario,
  computeFiftyFiftyFormula,
  evaluateFiftyFifty,
} from './fiftyFifty.js';

function opportunity(overrides: Partial<ArbitrageOpportunity> = {}): ArbitrageOpportunity {
  return {
    id: 'arb-5050',
    canonicalEventId: 'event-1',
    eventTitle: 'Heroic - Team Falcons',
    sport: 'esports',
    startTime: '2026-11-06T18:00:00.000Z',
    marketType: 'map_winner',
    line: 1,
    legs: [
      {
        sourceId: 'polymarket',
        outcomeId: 'poly-home',
        outcomeLabel: 'home',
        side: 'yes',
        quote: 0.4,
        oddsType: 'contract_price',
        decimalOdds: null,
        contractPrice: 0.4,
        stake: 40,
        commissionRate: 0,
        liquidity: 100,
        volumeUsd: 10_000,
        effectivePrice: 0.4,
        askLevels: [{ price: 0.4, size: 100 }],
        observedAt: '2026-11-05T12:00:00.000Z',
        isDemo: false,
        selectionReason: 'fixture',
      },
      {
        sourceId: 'roobet',
        outcomeId: 'book-away',
        outcomeLabel: 'away',
        side: 'no',
        quote: 2.1,
        oddsType: 'decimal',
        decimalOdds: 2.1,
        contractPrice: null,
        stake: 25,
        commissionRate: 0,
        liquidity: 1000,
        volumeUsd: null,
        effectivePrice: null,
        observedAt: '2026-11-05T12:00:00.000Z',
        isDemo: false,
        selectionReason: 'fixture',
      },
    ],
    sizeCheck: {
      sourceId: 'polymarket',
      probeUsd: 100,
      probeRoiPercent: 2,
      probeAveragePrice: 0.4,
      priceLimit: 0.6,
      maxBudgetUsd: 400,
      maxContractUsd: 100,
      budgetUsd: 65.5,
      topAskPrice: 0.4,
      topAskSize: 100,
      averagePrice: 0.4,
      allInAveragePrice: 0.405,
      filledShares: 100,
      contractCostUsd: 40,
      feeUsd: 0.5,
      maxExecutableShares: 100,
      maxExecutableBudget: 65.5,
      depthSufficient: true,
      liquiditySufficient: true,
      bankrollRoiPercent: 2,
      executableRoiPercent: 2,
      contractPayout: 1,
      takerFeeRate: 0.05,
      otherCostPerPayout: 0.476,
      otherStakePerShare: 0.25,
      maxSharesByOtherLegs: null,
    },
    impliedProbabilitySum: 0.9,
    grossRoiPercent: 3,
    netRoiPercent: 2,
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
    ...overrides,
  };
}

const confirmedEvent: CanonicalEvent = {
  id: 'event-1',
  sport: 'esports',
  participants: ['heroic', 'team falcons'],
  titles: ['Heroic - Team Falcons'],
  startTime: '2026-11-06T18:00:00.000Z',
  league: 'CS2',
  externalRefs: [
    { sourceId: 'polymarket', externalEventId: 'poly-1' },
    { sourceId: 'roobet', externalEventId: 'book-1' },
  ],
  confidence: 1,
  matchReason: 'fixture',
  reviewStatus: 'confirmed',
  createdAt: '2026-11-05T12:00:00.000Z',
  updatedAt: '2026-11-05T12:00:00.000Z',
};

describe('50/50 cancellation scenario', () => {
  it('computes the void scenario with known numbers and an honest total-outlay ROI', () => {
    const scenario = buildFiftyFiftyScenario(opportunity(), confirmedEvent);
    expect(scenario).not.toBeNull();

    // Polymarket fills 100 shares at 40c, pays 50c, costs 0.50 in taker fees.
    expect(scenario!.filledShares).toBe(100);
    expect(scenario!.polyStakeUsd).toBe(40);
    expect(scenario!.polyFeesUsd).toBe(0.5);
    expect(scenario!.cancellation.polyPayoutUsd).toBeCloseTo(50, 10);
    expect(scenario!.cancellation.polyNetUsd).toBeCloseTo(50 - 40 - 0.5, 10);

    // The bookmaker returns the 25 stake, which is cash returned, not P&L.
    expect(scenario!.bookmakerStakeUsd).toBeCloseTo(25, 10);
    expect(scenario!.cancellation.bookmakerStakeReturnedUsd).toBeCloseTo(25, 10);
    expect(scenario!.cancellation.bookmakerPnlUsd).toBe(0);

    // ROI denominator: contract 40 + fees 0.50 + bookmaker stake 25.
    expect(scenario!.totalOutlayUsd).toBeCloseTo(65.5, 10);
    expect(scenario!.roiBasis).toBe('total_committed_outlay');
    expect(scenario!.cancellation.netPnlUsd).toBeCloseTo(9.5, 10);
    expect(scenario!.cancellation.roiPercent).toBeCloseTo((9.5 / 65.5) * 100, 10);
  });

  it('shows the bookmaker-loses and bookmaker-wins alternatives at 50/50', () => {
    const scenario = buildFiftyFiftyScenario(opportunity(), confirmedEvent)!;

    expect(scenario.bookmakerLoses.bookmakerPnlUsd).toBeCloseTo(-25, 10);
    expect(scenario.bookmakerLoses.netPnlUsd).toBeCloseTo(-15.5, 10);
    expect(scenario.bookmakerLoses.roiPercent).toBeCloseTo((-15.5 / 65.5) * 100, 10);

    expect(scenario.bookmakerWins.bookmakerPayoutUsd).toBeCloseTo(52.5, 10);
    expect(scenario.bookmakerWins.bookmakerPnlUsd).toBeCloseTo(27.5, 10);
    expect(scenario.bookmakerWins.netPnlUsd).toBeCloseTo(37, 10);
    expect(scenario.bookmakerWins.roiPercent).toBeCloseTo((37 / 65.5) * 100, 10);
  });

  it('keeps the scenario for an unconfirmed event and marks it as an estimate', () => {
    const unconfirmed = { ...confirmedEvent, reviewStatus: 'auto' as const };
    const evaluation = evaluateFiftyFifty(opportunity(), unconfirmed);

    expect(evaluation.reason).toBeNull();
    expect(evaluation.scenario).not.toBeNull();
    expect(evaluation.scenario!.eventConfirmed).toBe(false);
    expect(evaluation.scenario!.eventReviewStatus).toBe('auto');
    expect(evaluation.scenario!.estimate).toBe(true);
    expect(evaluation.scenario!.warnings).toContain('event_not_confirmed');
    expect(evaluation.scenario!.cancellation.netPnlUsd).toBeCloseTo(9.5, 10);
  });

  it('keeps the scenario for a preliminary row and warns instead of hiding it', () => {
    const evaluation = evaluateFiftyFifty(
      opportunity({ isPreliminary: true }),
      confirmedEvent,
    );
    expect(evaluation.reason).toBeNull();
    expect(evaluation.scenario).not.toBeNull();
    expect(evaluation.scenario!.preliminary).toBe(true);
    expect(evaluation.scenario!.estimate).toBe(true);
    expect(evaluation.scenario!.warnings).toContain('preliminary');
    expect(evaluation.scenario!.cancellation.netPnlUsd).toBeCloseTo(9.5, 10);

    // Confirmed rules + verified inputs is the only non-estimate case.
    const verified = buildFiftyFiftyScenario(opportunity(), confirmedEvent)!;
    expect(verified.estimate).toBe(false);
    expect(verified.warnings).toEqual([]);
  });

  it('does not invent a scenario when sizeCheck is missing', () => {
    const missing = opportunity({ sizeCheck: null });
    expect(buildFiftyFiftyScenario(missing, confirmedEvent)).toBeNull();
    expect(evaluateFiftyFifty(missing, confirmedEvent).reason).toBe('no_size_check');
  });

  it('uses only the actual cumulative fill when depth is insufficient', () => {
    const shallow = opportunity({
      sizeCheck: {
        ...opportunity().sizeCheck!,
        filledShares: 60,
        contractCostUsd: 24,
        feeUsd: 0.3,
        maxExecutableShares: 60,
        maxExecutableBudget: 39.3,
        depthSufficient: false,
        executableRoiPercent: -1,
      },
    });
    const scenario = buildFiftyFiftyScenario(shallow, confirmedEvent)!;

    expect(scenario.filledShares).toBe(60);
    expect(scenario.polyStakeUsd).toBe(24);
    expect(scenario.polyFeesUsd).toBeCloseTo(0.3, 10);
    expect(scenario.bookmakerStakeUsd).toBeCloseTo(15, 10);
    expect(scenario.totalOutlayUsd).toBeCloseTo(39.3, 10);
    expect(scenario.cancellation.polyPayoutUsd).toBeCloseTo(30, 10);
    expect(scenario.cancellation.netPnlUsd).toBeCloseTo(5.7, 10);
    expect(scenario.executableOnly).toBe(true);
    expect(scenario.maxExecutableShares).toBe(60);
    expect(scenario.maxExecutableBudgetUsd).toBeCloseTo(39.3, 10);

    const missingDepth = opportunity({
      sizeCheck: {
        ...opportunity().sizeCheck!,
        filledShares: null,
      },
    });
    expect(buildFiftyFiftyScenario(missingDepth, confirmedEvent)).toBeNull();
    expect(evaluateFiftyFifty(missingDepth, confirmedEvent).reason).toBe('no_executable_depth');
  });

  it('rejects unsupported settlement inputs instead of filling them in', () => {
    expect(computeFiftyFiftyFormula({
      filledShares: 100,
      polyStakeUsd: 40,
      polyFeesUsd: 0.5,
      bookmakerStakeUsd: 0,
    })).toBeNull();
    expect(computeFiftyFiftyFormula({
      filledShares: 0,
      polyStakeUsd: 40,
      polyFeesUsd: 0.5,
      bookmakerStakeUsd: 25,
    })).toBeNull();

    expect(evaluateFiftyFifty(
      opportunity({ marketType: 'total_points' }),
      confirmedEvent,
    ).reason).toBe('unsupported_market');
    expect(evaluateFiftyFifty(
      opportunity({
        legs: opportunity().legs.slice(0, 1),
        sizeCheck: null,
      }),
      confirmedEvent,
    ).reason).toBe('not_two_legs');

    const nonDecimal = opportunity();
    expect(evaluateFiftyFifty(
      opportunity({
        legs: [
          nonDecimal.legs[0]!,
          { ...nonDecimal.legs[1]!, oddsType: 'american' },
        ],
      }),
      confirmedEvent,
    ).reason).toBe('no_bookmaker_leg');
  });

  it('still returns the scenario without a loaded event, marked as an estimate', () => {
    const scenario = buildFiftyFiftyScenario(opportunity(), null);
    expect(scenario).not.toBeNull();
    expect(scenario!.eventReviewStatus).toBeNull();
    expect(scenario!.eventConfirmed).toBe(false);
    expect(scenario!.estimate).toBe(true);
    expect(scenario!.warnings).toContain('event_not_confirmed');
  });
});
