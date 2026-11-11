/**
 * Arbitrage mathematics.
 *
 * This module is intentionally pure and dependency-free: it is the part of the
 * system that must be provably correct, so it is fully unit-tested.
 *
 * Terminology used throughout:
 *   K_i  - decimal odds for outcome i (gross multiplier per 1 staked,
 *          stake included). 1/K_i is the implied probability.
 *   S    - sum of implied probabilities.
 *   B    - total bankroll committed across all legs.
 */

import type { ArbitrageLeg, SettlementSemantics } from '../domain/types.js';

/** Result of the theoretical (pre-cost) calculation. */
export interface TheoreticalResult {
  /** Sum of 1/K_i. A value strictly below 1 means a theoretical arb exists. */
  impliedProbabilitySum: number;
  /** (1/S - 1) * 100 */
  grossRoiPercent: number;
  /** Whether S < 1. */
  isArbitrage: boolean;
  /** Stake per leg for the supplied budget. */
  stakes: number[];
  /** B / S */
  payout: number;
  /** B / S - B */
  profit: number;
}

/**
 * Sum of inverse odds. Returns 0 when the inputs cannot produce a meaningful
 * sum (zero or non-finite odds), which callers treat as "not calculable".
 */
export function impliedProbabilitySum(odds: number[]): number {
  if (!odds.length) return 0;
  let sum = 0;
  for (const k of odds) {
    if (!Number.isFinite(k) || k <= 1) return 0;
    sum += 1 / k;
  }
  return sum;
}

/**
 * Theoretical ROI as a percentage, before commissions and rounding.
 *
 *   ROI = (1/S - 1) * 100
 *
 * Returns 0 when S is not a usable value. Note that S >= 1 is a perfectly
 * valid number that simply means "no arbitrage" - the caller distinguishes
 * "no arb" from "cannot calculate" by checking the odds validity first.
 */
export function theoreticalRoiPercent(sumOfImpliedProbabilities: number): number {
  if (!Number.isFinite(sumOfImpliedProbabilities) || sumOfImpliedProbabilities <= 0) {
    return 0;
  }
  return (1 / sumOfImpliedProbabilities - 1) * 100;
}

/**
 * Stake_i = B * (1/K_i) / S
 *
 * These stakes guarantee that whichever outcome hits, the gross payout is
 * identical, namely B / S.
 */
export function allocateStakes(odds: number[], budget: number): number[] {
  const s = impliedProbabilitySum(odds);
  if (s <= 0 || budget <= 0) return odds.map(() => 0);
  return odds.map((k) => (budget * (1 / k)) / s);
}

/** Gross payout under full coverage: Payout = B / S */
export function theoreticalPayout(sum: number, budget: number): number {
  if (!Number.isFinite(sum) || sum <= 0) return 0;
  return budget / sum;
}

/** Theoretical profit: Payout - B */
export function theoreticalProfit(sum: number, budget: number): number {
  if (!Number.isFinite(sum) || sum <= 0) return 0;
  return budget / sum - budget;
}

/**
 * Full theoretical calculation for a set of decimal odds.
 *
 * `n` must cover every mutually exclusive and collectively exhaustive outcome
 * of the market - a partial set produces a meaningless "arb".
 */
export function analyzeDecimalOdds(odds: number[], budget: number): TheoreticalResult {
  const sum = impliedProbabilitySum(odds);
  const valid = sum > 0;

  return {
    impliedProbabilitySum: sum,
    grossRoiPercent: valid ? theoreticalRoiPercent(sum) : 0,
    isArbitrage: valid && sum < 1,
    stakes: valid ? allocateStakes(odds, budget) : odds.map(() => 0),
    payout: valid ? theoreticalPayout(sum, budget) : 0,
    profit: valid ? theoreticalProfit(sum, budget) : 0,
  };
}

/** Commission is charged on winnings, not on the stake. */
export function applyCommission(
  grossReturn: number,
  stake: number,
  commissionRate: number,
): number {
  if (!Number.isFinite(commissionRate) || commissionRate <= 0) return grossReturn;
  const winnings = Math.max(0, grossReturn - stake);
  return grossReturn - winnings * commissionRate;
}

/**
 * Worst-case net return across all outcomes, after each leg's commission.
 *
 * Under full coverage every leg is *supposed* to return the same gross amount.
 * Commission is charged on winnings only, and only on the leg that actually
 * wins, so we evaluate each outcome in turn and keep the worst one - that is
 * the only figure that can honestly be called "what this guarantees".
 */
function worstCaseNetReturn(
  legs: Array<{ stake: number; decimalOdds: number; commissionRate: number }>,
): number {
  let worst = Infinity;
  for (const leg of legs) {
    const grossReturn = leg.stake * leg.decimalOdds;
    const netReturn = applyCommission(grossReturn, leg.stake, leg.commissionRate);
    if (netReturn < worst) worst = netReturn;
  }
  return Number.isFinite(worst) ? worst : 0;
}

/**
 * Net profit after commissions: worst-case net return minus everything staked.
 */
export function netProfitAfterCommission(
  legs: Array<{ stake: number; decimalOdds: number; commissionRate: number }>,
): number {
  if (!legs.length) return 0;
  const totalStake = legs.reduce((acc, l) => acc + l.stake, 0);
  return worstCaseNetReturn(legs) - totalStake;
}

/**
 * Net ROI percentage after commissions, relative to the committed budget.
 */
export function netRoiPercentAfterCommission(
  legs: Array<{ stake: number; decimalOdds: number; commissionRate: number }>,
  budget: number,
): number {
  if (budget <= 0) return 0;
  return (netProfitAfterCommission(legs) / budget) * 100;
}

/**
 * Round stakes to the venue's minimum increment and recompute what actually
 * happens. The original theoretical number must not be reused afterwards -
 * rounding creates both leftover cash and slightly unequal returns.
 */
export function roundStakesAndRecompute(
  legs: Array<{ stake: number; decimalOdds: number; commissionRate: number }>,
  increment: number,
  budget: number,
): {
  roundedStakes: number[];
  totalStaked: number;
  leftoverCash: number;
  /** Actual profit if this particular outcome hits. */
  outcomeProfits: number[];
  /** The profit we can count on: the worst case across outcomes. */
  guaranteedProfit: number;
} {
  const inc = increment > 0 ? increment : 0.01;
  const roundedStakes = legs.map((l) => Math.floor(l.stake / inc) * inc);

  const totalStaked = roundedStakes.reduce((a, b) => a + b, 0);

  const outcomeProfits = legs.map((leg, i) => {
    const grossReturn = roundedStakes[i]! * leg.decimalOdds;
    const netReturn = applyCommission(grossReturn, roundedStakes[i]!, leg.commissionRate);
    return netReturn - totalStaked;
  });

  const guaranteedProfit = outcomeProfits.length ? Math.min(...outcomeProfits) : 0;

  return {
    roundedStakes,
    totalStaked,
    leftoverCash: Math.max(0, budget - totalStaked),
    outcomeProfits,
    guaranteedProfit,
  };
}

/**
 * Binary/contract market cash-flow check.
 *
 * Instead of pretending a contract price is a decimal odds value, we reason
 * about money: buying YES at `yesCost` and NO at `noCost` costs
 * yesCost + noCost and returns `payout` dollars whichever side resolves.
 * An arbitrage exists when yesCost + noCost < payout.
 */
export function analyzeBinaryContract({
  yesCost,
  noCost,
  payout,
  commissionRate = 0,
}: {
  yesCost: number;
  noCost: number;
  payout: number;
  commissionRate?: number;
}): {
  cost: number;
  netPayout: number;
  profit: number;
  roiPercent: number;
  isArbitrage: boolean;
} {
  const cost = yesCost + noCost;

  // Each leg must be individually valid. A zero or negative price is not a
  // free position, it is a malformed quote, and must never be read as profit.
  const legsValid =
    Number.isFinite(yesCost) &&
    Number.isFinite(noCost) &&
    yesCost > 0 &&
    noCost > 0 &&
    yesCost <= 1 &&
    noCost <= 1;

  if (!legsValid || !Number.isFinite(cost) || cost <= 0 || !Number.isFinite(payout) || payout <= 0) {
    return { cost, netPayout: 0, profit: 0, roiPercent: 0, isArbitrage: false };
  }
  const netPayout = applyCommission(payout, cost, commissionRate);
  const profit = netPayout - cost;
  return {
    cost,
    netPayout,
    profit,
    roiPercent: (profit / cost) * 100,
    isArbitrage: profit > 0,
  };
}

/** Result of a mutually-exclusive contract basket check. */
export interface BasketAnalysis {
  /** Sum of the per-outcome costs (each outcome covered exactly once). */
  cost: number;
  /** Payout received whichever outcome resolves, after commission. */
  netPayout: number;
  profit: number;
  roiPercent: number;
  isArbitrage: boolean;
}

/**
 * Mutually-exclusive contract basket.
 *
 * For a genuine 1X2 (or 2-way) set of binary contracts we buy exactly one
 * contract per outcome. Whichever outcome resolves, that contract pays
 * `payout`. The basket is an arbitrage when the total cost of covering every
 * outcome is below the payout.
 *
 * This is deliberately NOT a decimal 1/K sum: the inputs are contract prices
 * (cost per $1 payout), and the economics is pure cash flow. A single venue
 * selling the same set cheaper is the intra-venue case; picking each outcome's
 * cheapest ask across venues is the cross-venue case. Both are the same sum.
 */
export function analyzeContractBasket({
  costs,
  payout,
  commissionRate = 0,
}: {
  costs: number[];
  payout: number;
  commissionRate?: number;
}): BasketAnalysis {
  const cost = costs.reduce((acc, c) => acc + c, 0);

  // Every leg must be a real price in (0, 1]; a zero or negative price is a
  // malformed quote, never a free position.
  const valid =
    costs.length >= 2 &&
    costs.every((c) => Number.isFinite(c) && c > 0 && c <= 1) &&
    Number.isFinite(payout) &&
    payout > 0;

  if (!valid) return { cost, netPayout: 0, profit: 0, roiPercent: 0, isArbitrage: false };

  const netPayout = applyCommission(payout, cost, commissionRate);
  const profit = netPayout - cost;
  return {
    cost,
    netPayout,
    profit,
    roiPercent: (profit / cost) * 100,
    isArbitrage: profit > 0,
  };
}

/**
 * Convert an American odds string/number to decimal. Lossless.
 */
export function americanToDecimal(american: number): number | null {
  if (!Number.isFinite(american) || american === 0) return null;
  return american > 0 ? 1 + american / 100 : 1 + 100 / Math.abs(american);
}

/** Convert fractional odds ("21/10") to decimal. Lossless. */
export function fractionalToDecimal(fractional: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(fractional.trim());
  if (!m) return null;
  const num = Number(m[1]);
  const den = Number(m[2]);
  if (den === 0) return null;
  return 1 + num / den;
}

/**
 * Ex-implied-odds for a stake_included market, derived straight from the
 * settlement semantics so the two can never drift apart.
 */
export function decimalFromSemantics(semantics: SettlementSemantics): number | null {
  if (semantics.model === 'stake_included' && semantics.payoutIfHit !== null) {
    return semantics.payoutIfHit;
  }
  return null;
}

/**
 * Determine whether a set of stakes actually covers every outcome.
 * Returns the uncovered outcome labels, if any.
 */
export function findUncoveredOutcomes(
  allOutcomes: string[],
  coveredOutcomes: string[],
): string[] {
  const covered = new Set(coveredOutcomes);
  return allOutcomes.filter((o) => !covered.has(o));
}

/**
 * Total stake a set of legs commits, used for sanity checks and for the
 * liquidity constraint.
 */
export function totalStake(legs: ArbitrageLeg[]): number {
  return legs.reduce((acc, l) => acc + l.stake, 0);
}