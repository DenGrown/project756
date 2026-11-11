import { describe, expect, it } from 'vitest';
import {
  askLadderOf,
  fillForNotional,
  fillLadderByShares,
  notionalBelowPriceLimit,
  planLadderExecution,
  repriceSizeCheckAtBankroll,
  takerFeeUsd,
} from './depth.js';
import type { OddsQuote, SizeCheck } from '../domain/types.js';

const quoteWith = (askLevels: unknown): OddsQuote => ({
  raw: { metadata: { askLevels } },
} as unknown as OddsQuote);

describe('askLadderOf', () => {
  it('keeps only sane levels and sorts them cheapest first', () => {
    const ladder = askLadderOf(quoteWith([
      { price: 0.55, size: 100 },
      { price: 0.5, size: 50 },
      { price: 1.2, size: 10 },
      { price: -0.1, size: 10 },
      { price: 0.6, size: 0 },
      { price: '0.52', size: '25' },
    ]));
    expect(ladder).toEqual([
      { price: 0.5, size: 50 },
      { price: 0.52, size: 25 },
      { price: 0.55, size: 100 },
    ]);
  });

  it('reports no ladder when the venue published none', () => {
    expect(askLadderOf(quoteWith(undefined))).toEqual([]);
    expect(askLadderOf(quoteWith('nonsense'))).toEqual([]);
  });
});

describe('fillForNotional', () => {
  // 100 shares at 50c ($50) then 100 shares at 60c ($60).
  const ladder = [{ price: 0.5, size: 100 }, { price: 0.6, size: 100 }];

  it('walks the levels and reports the average price for the size', () => {
    const fill = fillForNotional(ladder, 80)!;
    expect(fill.notional).toBeCloseTo(80, 6);
    expect(fill.shares).toBeCloseTo(150, 6); // 100 shares + 30 shares
    expect(fill.averagePrice).toBeCloseTo(80 / 150, 6);
    expect(fill.complete).toBe(true);
  });

  it('admits when the book is thinner than the requested size', () => {
    const fill = fillForNotional(ladder, 500)!;
    expect(fill.complete).toBe(false);
    expect(fill.notional).toBeCloseTo(110, 6);
    expect(fill.averagePrice).toBeCloseTo(0.55, 6);
  });

  it('returns null without levels or a size', () => {
    expect(fillForNotional([], 100)).toBeNull();
    expect(fillForNotional(ladder, 0)).toBeNull();
  });
});

describe('notionalBelowPriceLimit', () => {
  it('takes the whole level while the average stays under the limit', () => {
    const max = notionalBelowPriceLimit([{ price: 0.5, size: 100 }], 0.6)!;
    expect(max.notional).toBeCloseTo(50, 6);
    expect(max.shares).toBeCloseTo(100, 6);
  });

  it('stops part-way into a level when the average would cross the limit', () => {
    // 50c for 100 shares, then 80c: the 60c break-even lands inside level 2.
    const max = notionalBelowPriceLimit(
      [{ price: 0.5, size: 100 }, { price: 0.8, size: 100 }],
      0.6,
    )!;
    expect(max.shares).toBeCloseTo(150, 6);
    expect(max.notional).toBeCloseTo(90, 6);
    expect(max.averagePrice).toBeCloseTo(0.6, 6);
  });

  it('is empty when even the best price is above the limit', () => {
    expect(notionalBelowPriceLimit([{ price: 0.7, size: 100 }], 0.6)).toBeNull();
  });
});

describe('taker fee: per-level quadratic, 5 decimals, minimum 0.00001', () => {
  it('charges shares × rate × price × (1 − price)', () => {
    expect(takerFeeUsd(100, 0.5, 0.05)).toBeCloseTo(1.25, 10);
    expect(takerFeeUsd(50, 0.6, 0.05)).toBeCloseTo(0.6, 10);
    expect(takerFeeUsd(10, 0.5, 0)).toBe(0);
  });

  it('rounds each level to five decimals', () => {
    // 3 * 0.05 * 0.33 * 0.67 = 0.033165 -> 0.03317
    expect(takerFeeUsd(3, 0.33, 0.05)).toBeCloseTo(0.03317, 10);
  });

  it('enforces the 0.00001 USDC minimum on a tiny fill', () => {
    // 0.001 * 0.05 * 0.02 * 0.98 = 0.00000098 -> minimum
    expect(takerFeeUsd(0.001, 0.02, 0.05)).toBe(0.00001);
  });

  it('sums fees per level instead of charging a flat 5% of notional', () => {
    const fill = fillLadderByShares(
      [{ price: 0.5, size: 100 }, { price: 0.6, size: 100 }],
      150,
      0.05,
    )!;
    expect(fill.feeUsd).toBeCloseTo(1.25 + 0.6, 10);
    const flatFivePercent = 0.05 * (100 * 0.5 + 50 * 0.6);
    expect(fill.feeUsd).not.toBeCloseTo(flatFivePercent, 6);
  });
});

describe('cumulative depth planning', () => {
  it('walks the ladder at the actual $100 bankroll, not a hard-coded $1000', () => {
    // 238.19 shares at 33c, then 71.56 at 41c, then 120 at 42c.
    const plan = planLadderExecution([
      { price: 0.33, size: 238.19 },
      { price: 0.41, size: 71.56 },
      { price: 0.42, size: 120 },
    ], {
      budgetUsd: 100,
      contractPayout: 1,
      otherStakePerShare: 0,
      feeRate: 0.05,
    })!;
    expect(plan.budgetUsd).toBe(100);
    expect(plan.depthSufficient).toBe(true);
    expect(plan.maxExecutableBudget).toBeCloseTo(100, 6);
    expect(plan.maxExecutableBudget).toBeLessThanOrEqual(100 + 1e-6);
    // $100 cannot buy at the 33c top ask once fees and the next level count.
    expect(plan.averagePrice!).toBeGreaterThan(0.33);
    expect(plan.allInAveragePrice!).toBeGreaterThan(plan.averagePrice!);
    expect(plan.maxExecutableShares).toBeGreaterThan(238.19);
    expect(plan.filledShares).toBeCloseTo(plan.maxExecutableShares, 8);
    // The reported average is exactly contract cost / filled shares.
    expect(plan.averagePrice).toBeCloseTo(
      plan.contractCostUsd / plan.maxExecutableShares,
      10,
    );
  });

  it('a 2c × 5-share book cannot absorb a $200 bankroll', () => {
    const plan = planLadderExecution([{ price: 0.02, size: 5 }], {
      budgetUsd: 200,
      contractPayout: 1,
      otherStakePerShare: 0,
      feeRate: 0.05,
    })!;
    expect(plan.maxExecutableShares).toBe(5);
    expect(plan.depthSufficient).toBe(false);
    expect(plan.maxExecutableBudget).toBeCloseTo(0.1 + 0.0049, 6);
    expect(plan.maxExecutableBudget).toBeLessThan(200);
    expect(plan.reason).toContain('Недостаточно глубины Polymarket');
    expect(plan.topAskPrice).toBe(0.02);
    expect(plan.topAskSize).toBe(5);
  });

  it('reports the ROI actually achievable when depth is insufficient', () => {
    const plan = planLadderExecution([{ price: 0.02, size: 5 }], {
      budgetUsd: 100,
      contractPayout: 1,
      otherStakePerShare: 0,
      feeRate: 0.05,
    })!;
    expect(plan.filledShares).toBe(5);
    expect(plan.depthSufficient).toBe(false);
    expect(plan.maxExecutableBudget).toBeLessThan(100);
    // ROI at 5 shares, not at the unfilled remainder of the bankroll.
    expect(plan.roiPercent).not.toBeNull();
  });

  it('keeps the contract and decimal legs at the same payout', () => {
    const plan = planLadderExecution([{ price: 0.4, size: 1000 }], {
      budgetUsd: 100,
      contractPayout: 1,
      otherStakePerShare: 1 / 2,
      feeRate: 0,
    })!;
    expect(plan.payoutUsd).toBeCloseTo(plan.maxExecutableShares, 8);
    // The 2.00 bookmaker leg receives Q/2 and returns Q.
    expect(plan.otherStakeUsd * 2).toBeCloseTo(plan.payoutUsd, 6);
  });

  it('never reports a max executable budget above the real level cost/fees', () => {
    const plan = planLadderExecution([
      { price: 0.33, size: 100 },
      { price: 0.41, size: 100 },
    ], {
      budgetUsd: 60,
      contractPayout: 1,
      otherStakePerShare: 0.25,
      feeRate: 0.05,
    })!;
    expect(plan.maxExecutableBudget).toBeLessThanOrEqual(60 + 1e-6);
    expect(plan.maxExecutableBudget).toBeCloseTo(
      plan.contractCostUsd + plan.feeUsd + plan.otherStakeUsd,
      8,
    );
    const fill = fillLadderByShares([
      { price: 0.33, size: 100 },
      { price: 0.41, size: 100 },
    ], plan.maxExecutableShares, 0.05)!;
    expect(plan.contractCostUsd).toBeCloseTo(fill.costUsd, 8);
    expect(plan.feeUsd).toBeCloseTo(fill.feeUsd, 8);
  });

  it('marks a capped ladder and never assumes depth beyond it', () => {
    const plan = planLadderExecution([{ price: 0.4, size: 10 }], {
      budgetUsd: 1000,
      contractPayout: 1,
      otherStakePerShare: 0,
      feeRate: 0,
      depthCapped: true,
    })!;
    expect(plan.depthSufficient).toBe(false);
    expect(plan.depthCapped).toBe(true);
    expect(plan.reason).toContain('уровнями');
  });
});

describe('repriceSizeCheckAtBankroll', () => {
  const levels = [{ price: 0.5, size: 10 }, { price: 0.6, size: 10 }];
  const base: SizeCheck = {
    sourceId: 'polymarket',
    probeUsd: 100,
    probeRoiPercent: null,
    probeAveragePrice: null,
    priceLimit: 0.523809,
    maxBudgetUsd: 13.125,
    maxContractUsd: 6.875,
    contractPayout: 1,
    takerFeeRate: 0.05,
    otherCostPerPayout: 1 / 2.1,
    otherStakePerShare: 1 / 2.1,
    maxSharesByOtherLegs: null,
    depthCapped: false,
  };

  it('recomputes the ladder ROI for the operator bankroll', () => {
    const at100 = repriceSizeCheckAtBankroll(base, levels, 100)!;
    expect(at100.budgetUsd).toBe(100);
    expect(at100.depthSufficient).toBe(false);
    expect(at100.bankrollRoiPercent).toBeNull();
    expect(at100.executableRoiPercent).not.toBeNull();
    expect(at100.maxExecutableShares).toBeCloseTo(20, 6);
    expect(at100.maxExecutableBudget!).toBeLessThan(100);
  });

  it('claims the full-bankroll ROI only when that bankroll fits', () => {
    const at10 = repriceSizeCheckAtBankroll(base, levels, 10)!;
    expect(at10.budgetUsd).toBe(10);
    expect(at10.depthSufficient).toBe(true);
    expect(at10.bankrollRoiPercent).not.toBeNull();
    expect(at10.bankrollRoiPercent).toBeCloseTo(at10.executableRoiPercent!, 8);
    expect(at10.maxExecutableBudget!).toBeLessThanOrEqual(10 + 1e-6);
  });
});
