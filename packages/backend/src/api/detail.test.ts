import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ArbitrageOpportunity, CanonicalEvent } from '../domain/types.js';
import type { Pipeline } from '../pipeline.js';
import type { PinnedOpportunitySnapshot } from '../pipeline/pinnedDetail.js';

/**
 * The scoped detail route is the reload path for an open detail. It must return
 * the pinned row even after it left the positive-only feed, including a current
 * negative ROI or an honestly stale last snapshot, and it must keep the 50/50
 * cancellation payload for a supported Polymarket + bookmaker pair.
 */
vi.hoisted(() => {
  process.env.ADMIN_TOKEN = 'detail-test-token';
});

vi.mock('../db/index.js', () => {
  const emptyDb = {
    prepare: () => ({
      all: () => [],
      get: () => undefined,
      run: () => ({ changes: 0 }),
    }),
    exec: () => undefined,
  };
  return {
    getDb: () => emptyDb,
    runMigrations: () => 0,
    pruneHistory: () => 0,
    pruneArbitrageHistory: () => 0,
    closeDb: () => undefined,
  };
});

const event: CanonicalEvent = {
  id: 'event-pin',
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

function opportunity(roi: number): ArbitrageOpportunity {
  return {
    id: 'arb-pinned',
    canonicalEventId: event.id,
    eventTitle: event.titles[0]!,
    sport: 'esports',
    startTime: event.startTime,
    marketType: 'map_winner',
    line: 1,
    marketKey: 'event-pin|map_winner|1|home,away',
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
      probeRoiPercent: roi,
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
      bankrollRoiPercent: roi,
      executableRoiPercent: roi,
      contractPayout: 1,
      takerFeeRate: 0.05,
      otherCostPerPayout: 0.476,
      otherStakePerShare: 0.25,
      maxSharesByOtherLegs: null,
    },
    impliedProbabilitySum: 0.9,
    grossRoiPercent: roi,
    netRoiPercent: roi,
    isPreliminary: false,
    isLive: false,
    currency: 'USD',
    budgetUsed: 100,
    theoreticalPayout: 100 + roi,
    theoreticalProfit: roi,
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

function snapshot(roi: number, stale: boolean): PinnedOpportunitySnapshot {
  return {
    opportunity: opportunity(roi),
    event,
    pinnedAt: '2026-11-05T12:00:00.000Z',
    updatedAt: '2026-11-05T12:00:00.000Z',
    stale,
    eventFinished: false,
  };
}

describe('GET /api/arbitrage/:id/detail (pinned)', () => {
  let app: FastifyInstance;
  let pinned: PinnedOpportunitySnapshot;
  let lastPinMarketKey: string | undefined;

  beforeAll(async () => {
    const { buildServer } = await import('./server.js');
    pinned = snapshot(-3, false);
    const pipeline = {
      snapshot: () => ({
        quotes: [],
        events: [event],
        // The positive-only feed no longer contains the pinned row.
        opportunities: [],
        lastRun: null,
        running: false,
      }),
      pinnedDetail: (id: string) => (id === pinned.opportunity.id ? { ...pinned } : null),
      pinOpportunity: (id: string, _now: Date, marketKey?: string) => {
        lastPinMarketKey = marketKey;
        return id === pinned.opportunity.id ? { ...pinned } : null;
      },
      unpinOpportunity: () => true,
      sourceHealth: () => [],
    } as unknown as Pipeline;
    app = await buildServer(pipeline);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('returns the current negative pinned row, not a stale positive one', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/arbitrage/arb-pinned/detail',
      headers: { 'x-admin-token': 'detail-test-token' },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      ok: boolean;
      data: {
        pinned: boolean;
        stale: boolean;
        opportunity: ArbitrageOpportunity;
        fiftyFifty: { filledShares: number; cancellation: { netPnlUsd: number } } | null;
      };
    };
    expect(body.ok).toBe(true);
    expect(body.data.pinned).toBe(true);
    expect(body.data.stale).toBe(false);
    expect(body.data.opportunity.netRoiPercent).toBe(-3);
    expect(body.data.opportunity.id).toBe('arb-pinned');

    // The detail payload keeps the settlement scenario for supported pairs.
    expect(body.data.fiftyFifty).not.toBeNull();
    expect(body.data.fiftyFifty!.filledShares).toBe(100);
    expect(body.data.fiftyFifty!.cancellation.netPnlUsd).toBeCloseTo(9.5, 10);
  });

  it('keeps the last positive values but flags them stale when no current row exists', async () => {
    pinned = snapshot(4, true);
    const response = await app.inject({
      method: 'GET',
      url: '/api/arbitrage/arb-pinned/detail',
      headers: { 'x-admin-token': 'detail-test-token' },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      data: { stale: boolean; opportunity: ArbitrageOpportunity };
    };
    expect(body.data.stale).toBe(true);
    expect(body.data.opportunity.netRoiPercent).toBe(4);
  });

  it('returns 404 for an unknown id and pins a known id through the reload endpoint', async () => {
    const missing = await app.inject({
      method: 'GET',
      url: '/api/arbitrage/missing/detail',
      headers: { 'x-admin-token': 'detail-test-token' },
    });
    expect(missing.statusCode).toBe(404);

    const reload = await app.inject({
      method: 'POST',
      url: '/api/arbitrage/arb-pinned/pin?marketKey=event-pin%7Cmap_winner%7C1%7Chome%2Caway',
      headers: { 'x-admin-token': 'detail-test-token' },
    });
    expect(reload.statusCode).toBe(200);
    const body = reload.json() as { data: { pinned: boolean; stale: boolean } };
    expect(body.data.pinned).toBe(true);
    expect(body.data.stale).toBe(true);
    expect(lastPinMarketKey).toBe('event-pin|map_winner|1|home,away');
  });
});
