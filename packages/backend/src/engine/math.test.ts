import { describe, it, expect } from 'vitest';
import {
  analyzeBinaryContract,
  analyzeContractBasket,
  analyzeDecimalOdds,
  applyCommission,
  allocateStakes,
  americanToDecimal,
  findUncoveredOutcomes,
  fractionalToDecimal,
  impliedProbabilitySum,
  netProfitAfterCommission,
  netRoiPercentAfterCommission,
  roundStakesAndRecompute,
  theoreticalProfit,
  theoreticalPayout,
  theoreticalRoiPercent,
} from './math.js';

describe('1. sum of inverse odds', () => {
  it('sums implied probabilities', () => {
    // 1/2 + 1/2 = 1
    expect(impliedProbabilitySum([2, 2])).toBeCloseTo(1, 10);
  });

  it('handles the spec example 1.786 / 7.200', () => {
    // NOTE: the written spec states S ~= 0.6998 and ROI ~= 42.9%.
    // The exact arithmetic gives S = 1/1.786 + 1/7.2 = 0.698799 and
    // ROI = 43.10%. The spec figure is a small arithmetic slip; we assert the
    // mathematically correct value here.
    const s = impliedProbabilitySum([1.786, 7.2]);
    expect(s).toBeCloseTo(0.698799, 5);
    expect(1 / 1.786 + 1 / 7.2).toBeCloseTo(0.698799, 5);
  });

  it('sums three outcomes', () => {
    expect(impliedProbabilitySum([2, 2, 2])).toBeCloseTo(1.5, 10);
  });

  it('returns 0 for an empty set', () => {
    expect(impliedProbabilitySum([])).toBe(0);
  });

  it('returns 0 when any odds are <= 1 (not calculable)', () => {
    expect(impliedProbabilitySum([2, 1])).toBe(0);
    expect(impliedProbabilitySum([2, 0])).toBe(0);
    expect(impliedProbabilitySum([2, -3])).toBe(0);
    expect(impliedProbabilitySum([2, Number.NaN])).toBe(0);
    expect(impliedProbabilitySum([2, Number.POSITIVE_INFINITY])).toBe(0);
  });
});

describe('2. theoretical ROI', () => {
  it('matches the worked example from the spec', () => {
    // The spec quotes ~42.9%; exact arithmetic on 1.786 / 7.200 gives 43.10%.
    const s = impliedProbabilitySum([1.786, 7.2]);
    expect(theoreticalRoiPercent(s)).toBeCloseTo(43.1026, 3);
  });

  it('is 0% when the sum equals 1', () => {
    expect(theoreticalRoiPercent(1)).toBeCloseTo(0, 10);
  });

  it('is negative when the book has a margin', () => {
    // 1/1.9 + 1/1.9 = 1.0526 -> negative ROI
    const s = impliedProbabilitySum([1.9, 1.9]);
    expect(theoreticalRoiPercent(s)).toBeLessThan(0);
  });

  it('guards against zero/negative sums', () => {
    expect(theoreticalRoiPercent(0)).toBe(0);
    expect(theoreticalRoiPercent(-1)).toBe(0);
    expect(theoreticalRoiPercent(Number.NaN)).toBe(0);
  });

  it('detects a 5% arb on 2.1/2.1', () => {
    const r = analyzeDecimalOdds([2.1, 2.1], 1000);
    // 1/2.1 + 1/2.1 = 0.952381
    expect(r.impliedProbabilitySum).toBeCloseTo(0.952381, 6);
    expect(r.grossRoiPercent).toBeCloseTo(5.0, 1);
    expect(r.isArbitrage).toBe(true);
  });

  it('reports no arbitrage when S >= 1', () => {
    const r = analyzeDecimalOdds([1.9, 1.9], 1000);
    expect(r.isArbitrage).toBe(false);
  });
});

describe('3. budget allocation', () => {
  it('splits the budget so every outcome returns the same', () => {
    const odds = [2.0, 3.5, 4.0];
    const budget = 1000;
    const s = impliedProbabilitySum(odds);
    const stakes = allocateStakes(odds, budget);

    expect(stakes.reduce((a, b) => a + b, 0)).toBeCloseTo(budget, 8);

    // Each stake_i * K_i must equal B/S.
    stakes.forEach((stake, i) => {
      expect(stake * odds[i]!).toBeCloseTo(budget / s, 6);
    });
  });

  it('gives more money to the shorter price', () => {
    const stakes = allocateStakes([1.5, 4.0], 1000);
    expect(stakes[0]!).toBeGreaterThan(stakes[1]!);
  });

  it('produces zeroes when uncalculable', () => {
    expect(allocateStakes([1, 2], 1000)).toEqual([0, 0]);
    expect(allocateStakes([2, 3], 0)).toEqual([0, 0]);
  });

  it('computes payout and profit consistently', () => {
    const budget = 1000;
    const s = impliedProbabilitySum([2.1, 2.1]);
    expect(theoreticalPayout(s, budget)).toBeCloseTo(1050, 6);
    expect(theoreticalProfit(s, budget)).toBeCloseTo(50, 6);
  });
});

describe('4. rounding to the minimum stake unit', () => {
  it('never overstates profit after rounding', () => {
    const stakes = allocateStakes([2.03, 3.31, 4.17], 1000);
    const legs = stakes.map((stake, i) => ({
      stake,
      decimalOdds: [2.03, 3.31, 4.17][i]!,
      commissionRate: 0,
    }));

    const theoretical = theoreticalProfit(impliedProbabilitySum([2.03, 3.31, 4.17]), 1000);
    const rounded = roundStakesAndRecompute(legs, 0.01, 1000);

    expect(rounded.guaranteedProfit).toBeLessThanOrEqual(theoretical + 1e-9);
  });

  it('respects the increment grid', () => {
    const rounded = roundStakesAndRecompute(
      [
        { stake: 503.3311, decimalOdds: 2, commissionRate: 0 },
        { stake: 496.6689, decimalOdds: 2, commissionRate: 0 },
      ],
      1,
      1000,
    );
    expect(rounded.roundedStakes).toEqual([503, 496]);
    expect(rounded.totalStaked).toBe(999);
    expect(rounded.leftoverCash).toBe(1);
  });

  it('accounts for leftover cash rather than pretending it is staked', () => {
    const rounded = roundStakesAndRecompute(
      [
        { stake: 500.004, decimalOdds: 2.1, commissionRate: 0 },
        { stake: 499.996, decimalOdds: 2.1, commissionRate: 0 },
      ],
      0.01,
      1000,
    );
    expect(rounded.totalStaked).toBeLessThan(1000);
    expect(rounded.leftoverCash).toBeGreaterThan(0);
  });
});

describe('5. commissions', () => {
  it('charges commission on winnings only', () => {
    // stake 100, returns 210 -> winnings 110, 5% commission -> 5.5
    expect(applyCommission(210, 100, 0.05)).toBeCloseTo(204.5, 8);
  });

  it('is a no-op at 0% or negative rates', () => {
    expect(applyCommission(210, 100, 0)).toBe(210);
    expect(applyCommission(210, 100, -0.1)).toBe(210);
  });

  it('charges commission on winnings, not on the stake', () => {
    const stakes = allocateStakes([2.1, 2.1], 1000);
    const legs = stakes.map((stake) => ({ stake, decimalOdds: 2.1, commissionRate: 0.05 }));

    const gross = analyzeDecimalOdds([2.1, 2.1], 1000).grossRoiPercent; // 5%
    const net = netRoiPercentAfterCommission(legs, 1000);

    // 500 staked each way returns 1050; winnings 550 taxed at 5% = 27.5,
    // so net profit is 22.5 on a 1000 budget.
    expect(net).toBeCloseTo(2.25, 6);
    expect(netProfitAfterCommission(legs)).toBeCloseTo(22.5, 6);
    expect(net).toBeLessThan(gross);
  });

  it('lets a sufficiently large commission destroy the arb entirely', () => {
    const stakes = allocateStakes([2.1, 2.1], 1000);
    // Commission is charged on winnings (550), so it takes >10% to wipe out a 5% arb.
    const legs = stakes.map((stake) => ({ stake, decimalOdds: 2.1, commissionRate: 0.12 }));
    expect(netProfitAfterCommission(legs)).toBeLessThan(0);
    expect(netRoiPercentAfterCommission(legs, 1000)).toBeLessThan(0);
  });

  it('keeps a small arb alive under a small commission', () => {
    const stakes = allocateStakes([2.2, 2.2], 1000);
    const legs = stakes.map((stake) => ({ stake, decimalOdds: 2.2, commissionRate: 0.01 }));
    expect(netProfitAfterCommission(legs)).toBeGreaterThan(0);
  });
});

describe('6. binary / contract markets (cash flows, not fake odds)', () => {
  it('finds an arb when both sides can be bought below the payout', () => {
    // buy YES at 0.45 and NO at 0.50 -> cost 0.95, guaranteed 1.00
    const r = analyzeBinaryContract({ yesCost: 0.45, noCost: 0.5, payout: 1 });
    expect(r.isArbitrage).toBe(true);
    expect(r.profit).toBeCloseTo(0.05, 10);
    expect(r.roiPercent).toBeCloseTo((0.05 / 0.95) * 100, 6);
  });

  it('finds nothing when the book is balanced or wide', () => {
    expect(analyzeBinaryContract({ yesCost: 0.52, noCost: 0.5, payout: 1 }).isArbitrage).toBe(false);
    expect(analyzeBinaryContract({ yesCost: 0.6, noCost: 0.6, payout: 1 }).isArbitrage).toBe(false);
  });

  it('never treats a contract price as decimal odds implicitly', () => {
    // price 0.50 "looks like" odds 2.00 but the economics differ; the binary
    // analysis above is the only supported path.
    const r = analyzeBinaryContract({ yesCost: 0.5, noCost: 0.5, payout: 1 });
    expect(r.profit).toBe(0);
    expect(r.isArbitrage).toBe(false);
  });

  it('applies commission to the winning side only', () => {
    // cost 0.90, payout 1.00 -> winnings 0.10, 10% commission = 0.01
    const r = analyzeBinaryContract({ yesCost: 0.45, noCost: 0.45, payout: 1, commissionRate: 0.1 });
    expect(r.netPayout).toBeCloseTo(0.99, 8);
    expect(r.profit).toBeCloseTo(0.09, 8);
    expect(r.isArbitrage).toBe(true);
  });

  it('rejects degenerate inputs', () => {
    expect(analyzeBinaryContract({ yesCost: 0, noCost: 0.5, payout: 1 }).isArbitrage).toBe(false);
    expect(analyzeBinaryContract({ yesCost: -1, noCost: 0.5, payout: 1 }).isArbitrage).toBe(false);
    expect(analyzeBinaryContract({ yesCost: 0.5, noCost: 0.5, payout: 0 }).isArbitrage).toBe(false);
  });
});

describe('7. odds format conversions', () => {
  it('converts American odds', () => {
    expect(americanToDecimal(150)).toBeCloseTo(2.5, 10);
    expect(americanToDecimal(-200)).toBeCloseTo(1.5, 10);
    expect(americanToDecimal(100)).toBeCloseTo(2.0, 10);
  });

  it('rejects invalid American odds', () => {
    expect(americanToDecimal(0)).toBeNull();
    expect(americanToDecimal(Number.NaN)).toBeNull();
  });

  it('converts fractional odds', () => {
    expect(fractionalToDecimal('21/10')).toBeCloseTo(3.1, 10);
    expect(fractionalToDecimal(' 1 / 2 ')).toBeCloseTo(1.5, 10);
    expect(fractionalToDecimal('5/0')).toBeNull();
    expect(fractionalToDecimal('abc')).toBeNull();
    expect(fractionalToDecimal('')).toBeNull();
  });
});

describe('8. outcome coverage', () => {
  it('detects missing outcomes', () => {
    expect(findUncoveredOutcomes(['A', 'B', 'Draw'], ['A', 'B'])).toEqual(['Draw']);
  });

  it('reports full coverage', () => {
    expect(findUncoveredOutcomes(['A', 'B'], ['A', 'B'])).toEqual([]);
  });

  it('does not count a partially covered set as covered', () => {
    expect(findUncoveredOutcomes(['A', 'B', 'C'], ['A', 'C'])).toEqual(['B']);
  });
});

describe('9. combined scenario from the API example', () => {
  it('reproduces the documented 2.1/2.1 result end to end', () => {
    const r = analyzeDecimalOdds([2.1, 2.1], 1000);
    expect(r.impliedProbabilitySum).toBeCloseTo(0.952381, 6);
    expect(r.grossRoiPercent).toBeCloseTo(5, 3);
    expect(r.payout).toBeCloseTo(1050, 6);
    expect(r.profit).toBeCloseTo(50, 6);
    expect(r.isArbitrage).toBe(true);
  });
});

describe('10. mutually-exclusive contract basket', () => {
  it('is an arbitrage when the costs sum below the payout', () => {
    // 0.30 + 0.28 + 0.30 = 0.88 against a $1 payout
    const r = analyzeContractBasket({ costs: [0.3, 0.28, 0.3], payout: 1 });
    expect(r.cost).toBeCloseTo(0.88, 10);
    expect(r.isArbitrage).toBe(true);
    expect(r.profit).toBeCloseTo(0.12, 10);
    expect(r.roiPercent).toBeCloseTo((1 / 0.88 - 1) * 100, 6);
  });

  it('is not an arbitrage when the costs sum to or above the payout', () => {
    expect(analyzeContractBasket({ costs: [0.4, 0.3, 0.4], payout: 1 }).isArbitrage).toBe(false);
    expect(analyzeContractBasket({ costs: [0.5, 0.5], payout: 1 }).isArbitrage).toBe(false);
  });

  it('refuses a malformed basket rather than inventing a free position', () => {
    for (const costs of [[0.5], [0.5, 0], [0.5, -0.1], [0.5, 1.5], [NaN, 0.5]]) {
      const r = analyzeContractBasket({ costs, payout: 1 });
      expect(r.isArbitrage).toBe(false);
    }
  });

  it('lets a commission eat an otherwise thin edge', () => {
    const gross = analyzeContractBasket({ costs: [0.5, 0.49], payout: 1 });
    expect(gross.isArbitrage).toBe(true);
    const net = analyzeContractBasket({ costs: [0.5, 0.49], payout: 1, commissionRate: 0.05 });
    expect(net.netPayout).toBeLessThan(gross.netPayout);
  });

  it('scales the payout with a non-unit contract value', () => {
    const r = analyzeContractBasket({ costs: [0.3, 0.3], payout: 2 });
    expect(r.isArbitrage).toBe(true);
    expect(r.profit).toBeCloseTo(2 - 0.6, 10);
  });
});