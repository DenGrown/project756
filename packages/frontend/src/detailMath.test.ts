import { describe, expect, it } from 'vitest';
import {
  cumulativeBookEconomics,
  DETAIL_TAKER_FEE_RATE,
  fillLadderByBudget,
  fillLadderByShares,
  ladderCapacity,
  lastBookRow,
  planExecution,
} from './detailMath.js';

function close(actual: number | null, expected: number, digits = 8): void {
  expect(actual).not.toBeNull();
  expect(actual!).toBeCloseTo(expected, digits);
}

describe('cumulativeBookEconomics', () => {
  it('walks shares, cost, 5% fees and q/bookmakerOdds cumulatively', () => {
    const rows = cumulativeBookEconomics(
      [
        { price: 0.4, size: 100 },
        { price: 0.42, size: 50 },
      ],
      { feeRate: DETAIL_TAKER_FEE_RATE, bookmakerDecimalOdds: 2.1, targetRoiPercent: 0.5 },
    );

    expect(rows).toHaveLength(2);

    // Level 1: 100 shares at 40c, fee = 100 * .05 * .4 * .6.
    close(rows[0]!.cumulativeShares, 100);
    close(rows[0]!.cumulativeCost, 40);
    close(rows[0]!.cumulativeFees, 1.2);
    close(rows[0]!.bookStake, 100 / 2.1);
    close(rows[0]!.totalOutlay, 40 + 1.2 + 100 / 2.1);
    close(rows[0]!.payout, 100);
    close(rows[0]!.averagePrice, 0.4);
    close(rows[0]!.roiPercent, (100 / (40 + 1.2 + 100 / 2.1) - 1) * 100);
    expect(rows[0]!.zone).toBe('green');

    // Level 2 adds 50 shares at 42c and another 50*.05*.42*.58 fee.
    close(rows[1]!.cumulativeShares, 150);
    close(rows[1]!.cumulativeCost, 61);
    close(rows[1]!.cumulativeFees, 1.2 + 50 * 0.05 * 0.42 * 0.58);
    close(rows[1]!.bookStake, 150 / 2.1);
    close(rows[1]!.totalOutlay, 61 + (1.2 + 50 * 0.05 * 0.42 * 0.58) + 150 / 2.1);
    close(rows[1]!.averagePrice, 61 / 150);
    close(rows[1]!.roiPercent, (150 / (61 + (1.2 + 50 * 0.05 * 0.42 * 0.58) + 150 / 2.1) - 1) * 100);
    expect(rows[1]!.zone).toBe('green');
  });

  it('uses q * otherCostPerPayout when the other leg is a contract', () => {
    const [row] = cumulativeBookEconomics(
      [{ price: 0.35, size: 200 }],
      { feeRate: 0.05, otherCostPerPayout: 0.476, targetRoiPercent: 0.5 },
    );

    close(row!.bookStake, 200 * 0.476);
    close(row!.cumulativeFees, 200 * 0.05 * 0.35 * 0.65);
    close(row!.totalOutlay, 70 + 200 * 0.05 * 0.35 * 0.65 + 200 * 0.476);
    close(row!.roiPercent, (200 / (70 + 200 * 0.05 * 0.35 * 0.65 + 200 * 0.476) - 1) * 100);
  });

  it('classifies green / amber / red from cumulative ROI, not from cheap price', () => {
    const rows = cumulativeBookEconomics(
      [
        { price: 0.4, size: 100 },
        { price: 0.55, size: 100 },
        { price: 0.8, size: 100 },
      ],
      { feeRate: 0.05, bookmakerDecimalOdds: 2.1, targetRoiPercent: 0.5 },
    );

    expect(rows[0]!.zone).toBe('green');
    // The third level's own price is expensive, but the cumulative ladder is
    // the only signal used for colour.
    expect(rows[2]!.roiPercent!).toBeLessThan(0);
    expect(rows[2]!.zone).toBe('red');
  });

  it('honours the target boundary and skips invalid depth', () => {
    // Choose odds so q=100 and total=100/1.005, i.e. exactly the 0.5% target.
    const targetTotal = 100 / 1.005;
    const targetOdds = 100 / (targetTotal - 50);
    const rows = cumulativeBookEconomics(
      [
        { price: 0.5, size: 0 },
        { price: 0.5, size: 100 },
      ],
      { feeRate: 0, bookmakerDecimalOdds: targetOdds, targetRoiPercent: 0.5 },
    );

    expect(rows).toHaveLength(1);
    close(rows[0]!.roiPercent, 0.5);
    expect(rows[0]!.zone).toBe('green');
  });

  it('returns null economics rather than inventing the other leg', () => {
    const [row] = cumulativeBookEconomics([{ price: 0.4, size: 100 }], { feeRate: 0.05 });
    expect(row!.bookStake).toBeNull();
    expect(row!.totalOutlay).toBeNull();
    expect(row!.roiPercent).toBeNull();
    expect(row!.zone).toBe('unknown');
    expect(lastBookRow([])).toBeNull();
  });
});

describe('ladder fills', () => {
  const ladder = [
    { price: 0.4, size: 100 },
    { price: 0.5, size: 100 },
  ];

  it('fills a contract budget by gross cost and reports the fee separately', () => {
    const fill = fillLadderByBudget(ladder, 70, DETAIL_TAKER_FEE_RATE);
    close(fill!.spentUsd, 70);
    close(fill!.shares, 160);
    close(fill!.averagePrice, 70 / 160);
    close(fill!.feeUsd, 100 * 0.05 * 0.4 * 0.6 + 60 * 0.05 * 0.5 * 0.5);
    close(fill!.allInAveragePrice, (70 + fill!.feeUsd) / 160);
    expect(fill!.complete).toBe(true);
  });

  it('never extrapolates beyond the last published level', () => {
    const fill = fillLadderByBudget(ladder, 500, DETAIL_TAKER_FEE_RATE);
    close(fill!.spentUsd, 90);
    close(fill!.shares, 200);
    expect(fill!.complete).toBe(false);

    const capacity = ladderCapacity(ladder, DETAIL_TAKER_FEE_RATE);
    close(capacity!.shares, 200);
    close(capacity!.budgetUsd, 90 + 100 * 0.05 * 0.4 * 0.6 + 100 * 0.05 * 0.5 * 0.5);
  });

  it('walks shares without inventing the missing remainder', () => {
    const fill = fillLadderByShares(ladder, 250, DETAIL_TAKER_FEE_RATE);
    close(fill!.filledShares, 200);
    close(fill!.remainingShares, 50);
    close(fill!.costUsd, 90);
    expect(fill!.complete).toBe(false);
  });
});

describe('planExecution', () => {
  it('keeps engine cumulative values for Auto + Auto', () => {
    const plan = planExecution([
      {
        key: 'book',
        kind: 'decimal',
        decimalOdds: 2,
        autoStake: 50,
      },
      {
        key: 'poly',
        kind: 'contract',
        contractPayout: 1,
        autoStake: 40,
        autoShares: 100,
        autoCost: 40,
        autoFee: 1.2,
      },
    ]);

    expect(plan.hasManual).toBe(false);
    expect(plan.hasError).toBe(false);
    close(plan.totalOutlay, 50 + 40 + 1.2);
    close(plan.payoutMin, 100);
    close(plan.profit, 100 - 91.2);
    close(plan.roiPercent, ((100 - 91.2) / 91.2) * 100);
  });

  it('recalculates the contract leg from a manual bookmaker stake', () => {
    const plan = planExecution([
      {
        key: 'book',
        kind: 'decimal',
        decimalOdds: 2,
        autoStake: 50,
        manualValue: 70,
      },
      {
        key: 'poly',
        kind: 'contract',
        contractPayout: 1,
        feeRate: 0.05,
        ladder: [{ price: 0.5, size: 300 }],
        autoStake: 40,
      },
    ]);

    expect(plan.hasManual).toBe(true);
    expect(plan.bothManual).toBe(false);
    expect(plan.hasError).toBe(false);
    close(plan.legs[1]!.shares!, 140);
    close(plan.legs[1]!.stake, 70);
    close(plan.legs[1]!.fee, 140 * 0.05 * 0.5 * 0.5);
    close(plan.totalOutlay, 70 + 70 + 1.75);
    close(plan.payoutMin, 140);
    close(plan.profit, 140 - 141.75);
  });

  it('recalculates the bookmaker leg from a manual Polymarket budget', () => {
    const plan = planExecution([
      {
        key: 'book',
        kind: 'decimal',
        decimalOdds: 2.5,
        autoStake: 40,
      },
      {
        key: 'poly',
        kind: 'contract',
        contractPayout: 1,
        feeRate: 0.05,
        ladder: [
          { price: 0.4, size: 100 },
          { price: 0.5, size: 100 },
        ],
        autoStake: 40,
        manualValue: 50,
      },
    ]);

    close(plan.legs[1]!.shares!, 120);
    close(plan.legs[1]!.fee, 100 * 0.05 * 0.4 * 0.6 + 20 * 0.05 * 0.5 * 0.5);
    close(plan.legs[0]!.stake, 48);
    close(plan.totalOutlay, 50 + 48 + 1.45);
    close(plan.profit, 120 - 99.45);
    expect(plan.depthLimited).toBe(false);
  });

  it('reports max executable shares and budget instead of inventing depth', () => {
    const plan = planExecution([
      {
        key: 'book',
        kind: 'decimal',
        decimalOdds: 2,
        autoStake: 50,
      },
      {
        key: 'poly',
        kind: 'contract',
        contractPayout: 1,
        feeRate: 0.05,
        ladder: [
          { price: 0.4, size: 100 },
          { price: 0.5, size: 100 },
        ],
        autoStake: 40,
        manualValue: 500,
      },
    ]);

    expect(plan.depthLimited).toBe(true);
    close(plan.legs[1]!.stake, 90);
    close(plan.legs[1]!.shares!, 200);
    close(plan.maxShares!, 200);
    close(plan.maxBudget!, 90 + 100 * 0.05 * 0.4 * 0.6 + 100 * 0.05 * 0.5 * 0.5);
    close(plan.legs[0]!.stake, 100);
  });

  it('preserves both manual inputs and exposes their imbalance', () => {
    const plan = planExecution([
      {
        key: 'book',
        kind: 'decimal',
        decimalOdds: 2,
        autoStake: 50,
        manualValue: 70,
      },
      {
        key: 'poly',
        kind: 'contract',
        contractPayout: 1,
        feeRate: 0.05,
        ladder: [{ price: 0.4, size: 200 }],
        autoStake: 40,
        manualValue: 50,
      },
    ]);

    expect(plan.bothManual).toBe(true);
    close(plan.legs[0]!.stake, 70);
    close(plan.legs[1]!.stake, 50);
    close(plan.legs[0]!.payout, 140);
    close(plan.legs[1]!.payout, 125);
    close(plan.imbalance, 15);
    close(plan.totalOutlay, 70 + 50 + 1.5);
    close(plan.profitMin, 125 - 121.5);
    close(plan.profitMax, 140 - 121.5);
  });

  it('marks an auto leg depth-limited when a manual book stake needs more shares', () => {
    const plan = planExecution([
      {
        key: 'book',
        kind: 'decimal',
        decimalOdds: 2,
        autoStake: 50,
        manualValue: 200,
      },
      {
        key: 'poly',
        kind: 'contract',
        contractPayout: 1,
        feeRate: 0.05,
        ladder: [{ price: 0.5, size: 100 }],
        autoStake: 40,
      },
    ]);

    expect(plan.hasError).toBe(false);
    expect(plan.depthLimited).toBe(true);
    close(plan.legs[1]!.shares!, 100);
    close(plan.legs[1]!.payout, 100);
    close(plan.legs[0]!.payout, 400);
    close(plan.maxShares!, 100);
    close(plan.maxBudget!, 50 + 100 * 0.05 * 0.5 * 0.5);
    expect(plan.imbalance).toBeCloseTo(300, 8);
  });
});
