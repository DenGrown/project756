/**
 * Pure order-book economics for the detail panel.
 *
 * The contract ladder is walked cumulatively: every row answers "what happens
 * if I take every ask up to and including this level?" rather than colouring a
 * level only because its own price looks cheap.
 */

/** Default operator target shown on the detail chart / book. */
export const DETAIL_TARGET_ROI_PERCENT = 0.5;

/** Polymarket-style taker fee used by the cumulative book estimate. */
export const DETAIL_TAKER_FEE_RATE = 0.05;

export type BookRoiZone = 'green' | 'amber' | 'red' | 'unknown';

export interface BookLevelInput {
  price: number;
  size: number;
}

export interface BookEconomicsOptions {
  /** Taker fee rate; the backend models 5% for Polymarket by default. */
  feeRate?: number;
  /** Decimal odds of the single bookmaker leg, when that is the other leg. */
  bookmakerDecimalOdds?: number | null;
  /** Cost per unit of payout when the other leg is a contract. */
  otherCostPerPayout?: number | null;
  /** ROI that earns the green state. */
  targetRoiPercent?: number;
}

export interface BookLevelEconomics {
  price: number;
  size: number;
  /** Price × size for this level alone. */
  notional: number;
  cumulativeShares: number;
  cumulativeCost: number;
  cumulativeFees: number;
  /** q / bookmakerOdds, or q × otherCostPerPayout for a contract counterpart. */
  bookStake: number | null;
  /** Cost + fees + bookStake; null when the other-leg cost is unknown. */
  totalOutlay: number | null;
  /** One unit of payout per share. */
  payout: number;
  averagePrice: number | null;
  /** (payout − totalOutlay) / totalOutlay × 100. */
  roiPercent: number | null;
  zone: BookRoiZone;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Walk an ask ladder and return cumulative economics for every level.
 * Invalid/non-positive levels are skipped so a malformed row cannot invent
 * depth or a payout.
 */
export function cumulativeBookEconomics(
  levels: readonly BookLevelInput[],
  options: BookEconomicsOptions = {},
): BookLevelEconomics[] {
  const feeRate = finite(options.feeRate) && options.feeRate >= 0
    ? options.feeRate
    : DETAIL_TAKER_FEE_RATE;
  const target = finite(options.targetRoiPercent)
    ? options.targetRoiPercent
    : DETAIL_TARGET_ROI_PERCENT;
  const bookmakerOdds = finite(options.bookmakerDecimalOdds)
    && options.bookmakerDecimalOdds > 1
    ? options.bookmakerDecimalOdds
    : null;
  const otherCost = finite(options.otherCostPerPayout)
    && options.otherCostPerPayout >= 0
    ? options.otherCostPerPayout
    : null;

  let shares = 0;
  let cost = 0;
  let fees = 0;
  const rows: BookLevelEconomics[] = [];

  for (const level of levels) {
    if (!finite(level.price) || level.price <= 0 || level.price >= 1) continue;
    if (!finite(level.size) || level.size <= 0) continue;

    shares += level.size;
    cost += level.price * level.size;
    fees += level.size * feeRate * level.price * (1 - level.price);

    const bookStake = bookmakerOdds !== null
      ? shares / bookmakerOdds
      : otherCost !== null
        ? shares * otherCost
        : null;
    const totalOutlay = bookStake === null ? null : cost + fees + bookStake;
    const roiPercent = totalOutlay !== null && totalOutlay > 0
      ? ((shares - totalOutlay) / totalOutlay) * 100
      : null;
    const zone: BookRoiZone = roiPercent === null
      ? 'unknown'
      : roiPercent >= target - 1e-9
        ? 'green'
        : roiPercent >= 0
          ? 'amber'
          : 'red';

    rows.push({
      price: level.price,
      size: level.size,
      notional: level.price * level.size,
      cumulativeShares: shares,
      cumulativeCost: cost,
      cumulativeFees: fees,
      bookStake,
      totalOutlay,
      payout: shares,
      averagePrice: shares > 0 ? cost / shares : null,
      roiPercent,
      zone,
    });
  }

  return rows;
}

/** Last cumulative row: the executable size of the whole published ladder. */
export function lastBookRow(rows: readonly BookLevelEconomics[]): BookLevelEconomics | null {
  return rows.length > 0 ? rows[rows.length - 1]! : null;
}

/** A fill request that walks the published ask ladder, cheapest level first. */
export interface LadderFill {
  requestedShares: number;
  filledShares: number;
  remainingShares: number;
  /** Contract cost only: sum of shares × price, excluding taker fees. */
  costUsd: number;
  /** Sum of the per-level quadratic taker fees. */
  feeUsd: number;
  averagePrice: number | null;
  allInAveragePrice: number | null;
  /** False when the ladder ran out before the requested size. */
  complete: boolean;
}

function validLevels(levels: readonly BookLevelInput[]): BookLevelInput[] {
  return levels.filter((level) => (
    finite(level.price)
    && level.price > 0
    && level.price < 1
    && finite(level.size)
    && level.size > 0
  ));
}

/**
 * Walk the ladder by SHARES. The returned cost and fee describe only the shares
 * that really exist; the caller must show `complete: false` instead of
 * pretending the missing depth was available.
 */
export function fillLadderByShares(
  levels: readonly BookLevelInput[],
  requestedShares: number,
  feeRate = DETAIL_TAKER_FEE_RATE,
): LadderFill | null {
  const valid = validLevels(levels);
  if (valid.length === 0 || !finite(requestedShares) || requestedShares <= 0) return null;
  const rate = finite(feeRate) && feeRate >= 0 ? feeRate : 0;
  let remaining = requestedShares;
  let filled = 0;
  let cost = 0;
  let fee = 0;
  for (const level of valid) {
    if (remaining <= 1e-12) break;
    const take = Math.min(level.size, remaining);
    cost += take * level.price;
    fee += take * rate * level.price * (1 - level.price);
    filled += take;
    remaining -= take;
  }
  if (!(filled > 0)) return null;
  return {
    requestedShares,
    filledShares: filled,
    remainingShares: Math.max(0, remaining),
    costUsd: cost,
    feeUsd: fee,
    averagePrice: filled > 0 ? cost / filled : null,
    allInAveragePrice: filled > 0 ? (cost + fee) / filled : null,
    complete: remaining <= 1e-9,
  };
}

export interface LadderBudgetFill {
  requestedBudgetUsd: number;
  /** Contract cost actually spent, excluding fees. */
  spentUsd: number;
  shares: number;
  feeUsd: number;
  averagePrice: number | null;
  allInAveragePrice: number | null;
  /** False when the published ladder was thinner than the requested budget. */
  complete: boolean;
}

/**
 * Walk the ladder by contract COST (gross, excluding fees). This is the manual
 * "I want to spend $N on Polymarket" path. Fees are reported separately, as in
 * the manual-stake formulas, and are not silently folded into the budget.
 */
export function fillLadderByBudget(
  levels: readonly BookLevelInput[],
  requestedBudgetUsd: number,
  feeRate = DETAIL_TAKER_FEE_RATE,
): LadderBudgetFill | null {
  const valid = validLevels(levels);
  if (valid.length === 0 || !finite(requestedBudgetUsd) || requestedBudgetUsd <= 0) {
    return null;
  }
  const rate = finite(feeRate) && feeRate >= 0 ? feeRate : 0;
  let remaining = requestedBudgetUsd;
  let spent = 0;
  let shares = 0;
  let fee = 0;
  for (const level of valid) {
    if (remaining <= 1e-12) break;
    const levelNotional = level.price * level.size;
    const take = Math.min(levelNotional, remaining);
    if (!(take > 0)) continue;
    const takeShares = take / level.price;
    spent += take;
    shares += takeShares;
    fee += takeShares * rate * level.price * (1 - level.price);
    remaining -= take;
  }
  if (!(shares > 0) || !(spent > 0)) return null;
  return {
    requestedBudgetUsd,
    spentUsd: spent,
    shares,
    feeUsd: fee,
    averagePrice: spent / shares,
    allInAveragePrice: (spent + fee) / shares,
    complete: remaining <= 1e-9,
  };
}

/**
 * One leg of the executor. Decimal legs are staked directly; contract legs are
 * bought by gross contract cost (manual) or by the engine's cumulative fill.
 */
export interface ExecutionLegInput {
  key: string;
  kind: 'decimal' | 'contract';
  decimalOdds?: number | null;
  contractPayout?: number | null;
  contractPrice?: number | null;
  ladder?: readonly BookLevelInput[] | null;
  feeRate?: number | null;
  /** Engine auto cash: stake for decimal, gross contract cost for contract. */
  autoStake: number;
  /** Authoritative cumulative values from sizeCheck, when available. */
  autoShares?: number | null;
  autoCost?: number | null;
  autoFee?: number | null;
  /** Cash amount the operator typed. Null means this leg stays Auto. */
  manualValue?: number | null;
}

export interface ExecutionLegResult {
  key: string;
  kind: 'decimal' | 'contract';
  mode: 'auto' | 'manual';
  /** Cash committed on this leg (contract: gross cost, no fees). */
  stake: number;
  payout: number;
  shares: number | null;
  averagePrice: number | null;
  allInAveragePrice: number | null;
  fee: number;
  /** The raw manual input, for the UI; null both in Auto and on error. */
  requestedValue: number | null;
  complete: boolean;
  depthLimited: boolean;
  maxShares: number | null;
  maxBudget: number | null;
  error: string | null;
}

export interface ExecutionPlan {
  legs: ExecutionLegResult[];
  hasManual: boolean;
  bothManual: boolean;
  hasError: boolean;
  depthLimited: boolean;
  totalStake: number;
  totalFees: number;
  totalOutlay: number;
  payoutMin: number;
  payoutMax: number;
  imbalance: number;
  profit: number;
  profitMin: number;
  profitMax: number;
  roiPercent: number;
  roiMinPercent: number;
  roiMaxPercent: number;
  maxShares: number | null;
  maxBudget: number | null;
}

function failedLeg(
  input: ExecutionLegInput,
  mode: 'auto' | 'manual',
  error: string,
): ExecutionLegResult {
  return {
    key: input.key,
    kind: input.kind,
    mode,
    stake: 0,
    payout: 0,
    shares: null,
    averagePrice: null,
    allInAveragePrice: null,
    fee: 0,
    requestedValue: input.manualValue ?? null,
    complete: false,
    depthLimited: false,
    maxShares: null,
    maxBudget: null,
    error,
  };
}

function autoLeg(input: ExecutionLegInput): ExecutionLegResult {
  const rate = finite(input.feeRate) && input.feeRate >= 0 ? input.feeRate : 0;
  if (input.kind === 'decimal') {
    const odds = finite(input.decimalOdds) && input.decimalOdds > 1 ? input.decimalOdds : null;
    if (odds === null) return failedLeg(input, 'auto', 'нет коэффициента');
    const stake = Math.max(0, finite(input.autoStake) ? input.autoStake : 0);
    return {
      key: input.key,
      kind: 'decimal',
      mode: 'auto',
      stake,
      payout: stake * odds,
      shares: null,
      averagePrice: null,
      allInAveragePrice: null,
      fee: 0,
      requestedValue: null,
      complete: true,
      depthLimited: false,
      maxShares: null,
      maxBudget: null,
      error: null,
    };
  }

  const payoutPerShare = finite(input.contractPayout) && input.contractPayout > 0
    ? input.contractPayout
    : 1;
  const autoShares = finite(input.autoShares) && input.autoShares > 0 ? input.autoShares : null;
  const autoCost = finite(input.autoCost) && input.autoCost >= 0 ? input.autoCost : null;
  if (autoShares !== null && autoCost !== null) {
    const fee = finite(input.autoFee) && input.autoFee >= 0 ? input.autoFee : 0;
    return {
      key: input.key,
      kind: 'contract',
      mode: 'auto',
      stake: autoCost,
      payout: autoShares * payoutPerShare,
      shares: autoShares,
      averagePrice: autoShares > 0 ? autoCost / autoShares : null,
      allInAveragePrice: autoShares > 0 ? (autoCost + fee) / autoShares : null,
      fee,
      requestedValue: null,
      complete: true,
      depthLimited: false,
      maxShares: null,
      maxBudget: null,
      error: null,
    };
  }

  const ladder = input.ladder ?? [];
  if (ladder.length > 0) {
    const fill = fillLadderByBudget(ladder, input.autoStake, rate);
    if (!fill) return failedLeg(input, 'auto', 'стакан не опубликован');
    const capacity = fill.complete ? null : ladderCapacity(ladder, rate);
    return {
      key: input.key,
      kind: 'contract',
      mode: 'auto',
      stake: fill.spentUsd,
      payout: fill.shares * payoutPerShare,
      shares: fill.shares,
      averagePrice: fill.averagePrice,
      allInAveragePrice: fill.allInAveragePrice,
      fee: fill.feeUsd,
      requestedValue: null,
      complete: fill.complete,
      depthLimited: !fill.complete,
      maxShares: capacity?.shares ?? null,
      maxBudget: capacity?.budgetUsd ?? null,
      error: null,
    };
  }

  const price = finite(input.contractPrice) && input.contractPrice > 0 && input.contractPrice < 1
    ? input.contractPrice
    : null;
  if (price === null) return failedLeg(input, 'auto', 'нет стакана');
  const stake = Math.max(0, finite(input.autoStake) ? input.autoStake : 0);
  const shares = stake / price;
  const fee = shares * rate * price * (1 - price);
  return {
    key: input.key,
    kind: 'contract',
    mode: 'auto',
    stake,
    payout: shares * payoutPerShare,
    shares,
    averagePrice: price,
    allInAveragePrice: shares > 0 ? (stake + fee) / shares : null,
    fee,
    requestedValue: null,
    complete: true,
    depthLimited: false,
    maxShares: null,
    maxBudget: null,
    error: null,
  };
}

function manualLeg(input: ExecutionLegInput): ExecutionLegResult {
  const value = finite(input.manualValue) ? input.manualValue : null;
  if (value === null || value <= 0) {
    return failedLeg(input, 'manual', 'введите сумму');
  }
  if (input.kind === 'decimal') {
    const odds = finite(input.decimalOdds) && input.decimalOdds > 1 ? input.decimalOdds : null;
    if (odds === null) return failedLeg(input, 'manual', 'нет коэффициента');
    return {
      key: input.key,
      kind: 'decimal',
      mode: 'manual',
      stake: value,
      payout: value * odds,
      shares: null,
      averagePrice: null,
      allInAveragePrice: null,
      fee: 0,
      requestedValue: value,
      complete: true,
      depthLimited: false,
      maxShares: null,
      maxBudget: null,
      error: null,
    };
  }

  const rate = finite(input.feeRate) && input.feeRate >= 0 ? input.feeRate : 0;
  const payoutPerShare = finite(input.contractPayout) && input.contractPayout > 0
    ? input.contractPayout
    : 1;
  const ladder = input.ladder ?? [];
  const fill = fillLadderByBudget(ladder, value, rate);
  if (!fill) return failedLeg(input, 'manual', 'нет стакана');
  const capacity = fill.complete ? null : ladderCapacity(ladder, rate);
  return {
    key: input.key,
    kind: 'contract',
    mode: 'manual',
    stake: fill.spentUsd,
    payout: fill.shares * payoutPerShare,
    shares: fill.shares,
    averagePrice: fill.averagePrice,
    allInAveragePrice: fill.allInAveragePrice,
    fee: fill.feeUsd,
    requestedValue: value,
    complete: fill.complete,
    depthLimited: !fill.complete,
    maxShares: capacity?.shares ?? null,
    maxBudget: capacity?.budgetUsd ?? null,
    error: null,
  };
}

/**
 * Recalculate the execution summary from zero, one or two manual legs.
 *
 * - Auto + Auto: the engine's cumulative sizeCheck fill (or the supplied auto
 *   stake) is used as-is.
 * - One manual leg: the other leg's payout is matched from its odds or from the
 *   published ask ladder. The ladder is never extrapolated.
 * - Two manual legs: both inputs are preserved; payouts are reported separately
 *   with their imbalance instead of silently rewriting either amount.
 */
export function planExecution(
  inputs: readonly ExecutionLegInput[],
): ExecutionPlan {
  const manualCount = inputs.filter((input) => input.manualValue !== null && input.manualValue !== undefined).length;
  const results: ExecutionLegResult[] = inputs.map((input) => (
    input.manualValue !== null && input.manualValue !== undefined
      ? manualLeg(input)
      : autoLeg(input)
  ));

  if (manualCount === 1) {
    const manualIndex = inputs.findIndex(
      (input) => input.manualValue !== null && input.manualValue !== undefined,
    );
    const manual = results[manualIndex];
    if (manual && !manual.error) {
      for (let index = 0; index < results.length; index += 1) {
        if (index === manualIndex) continue;
        const input = inputs[index]!;
        if (input.kind === 'decimal') {
          const odds = finite(input.decimalOdds) && input.decimalOdds > 1 ? input.decimalOdds : null;
          if (odds === null) {
            results[index] = failedLeg(input, 'auto', 'нет коэффициента');
            continue;
          }
          const stake = manual.payout / odds;
          results[index] = {
            key: input.key,
            kind: 'decimal',
            mode: 'auto',
            stake,
            payout: stake * odds,
            shares: null,
            averagePrice: null,
            allInAveragePrice: null,
            fee: 0,
            requestedValue: null,
            complete: true,
            depthLimited: false,
            maxShares: null,
            maxBudget: null,
            error: null,
          };
        } else {
          const ladder = input.ladder ?? [];
          const rate = finite(input.feeRate) && input.feeRate >= 0 ? input.feeRate : 0;
          const payoutPerShare = finite(input.contractPayout) && input.contractPayout > 0
            ? input.contractPayout
            : 1;
          const requiredShares = manual.payout / payoutPerShare;
          const fill = fillLadderByShares(ladder, requiredShares, rate);
          if (!fill) {
            results[index] = failedLeg(input, 'auto', 'нет стакана для пересчёта');
            continue;
          }
          const capacity = fill.complete ? null : ladderCapacity(ladder, rate);
          results[index] = {
            key: input.key,
            kind: 'contract',
            mode: 'auto',
            stake: fill.costUsd,
            payout: fill.filledShares * payoutPerShare,
            shares: fill.filledShares,
            averagePrice: fill.averagePrice,
            allInAveragePrice: fill.allInAveragePrice,
            fee: fill.feeUsd,
            requestedValue: null,
            complete: fill.complete,
            depthLimited: !fill.complete,
            maxShares: capacity?.shares ?? null,
            maxBudget: capacity?.budgetUsd ?? null,
            error: null,
          };
        }
      }
    }
  }

  const valid = results.filter((result) => result.error === null);
  const hasError = valid.length !== results.length;
  const totalStake = valid.reduce((sum, result) => sum + result.stake, 0);
  const totalFees = valid.reduce((sum, result) => sum + result.fee, 0);
  const totalOutlay = totalStake + totalFees;
  const payouts = valid.map((result) => result.payout).filter((value) => finite(value) && value > 0);
  const payoutMin = payouts.length > 0 ? Math.min(...payouts) : 0;
  const payoutMax = payouts.length > 0 ? Math.max(...payouts) : 0;
  const profitMin = payoutMin - totalOutlay;
  const profitMax = payoutMax - totalOutlay;
  const depthLimitedLeg = results.find((result) => result.depthLimited) ?? null;
  return {
    legs: results,
    hasManual: manualCount > 0,
    bothManual: manualCount === 2,
    hasError,
    depthLimited: results.some((result) => result.depthLimited),
    totalStake,
    totalFees,
    totalOutlay,
    payoutMin,
    payoutMax,
    imbalance: payoutMax - payoutMin,
    profit: profitMin,
    profitMin,
    profitMax,
    roiPercent: totalOutlay > 0 ? (profitMin / totalOutlay) * 100 : 0,
    roiMinPercent: totalOutlay > 0 ? (profitMin / totalOutlay) * 100 : 0,
    roiMaxPercent: totalOutlay > 0 ? (profitMax / totalOutlay) * 100 : 0,
    maxShares: depthLimitedLeg?.maxShares ?? null,
    maxBudget: depthLimitedLeg?.maxBudget ?? null,
  };
}

/** The whole published ladder: the maximum shares and cash it can absorb. */
export function ladderCapacity(
  levels: readonly BookLevelInput[],
  feeRate = DETAIL_TAKER_FEE_RATE,
): {
  shares: number;
  costUsd: number;
  feeUsd: number;
  budgetUsd: number;
  averagePrice: number | null;
  allInAveragePrice: number | null;
} | null {
  const valid = validLevels(levels);
  if (valid.length === 0) return null;
  const rate = finite(feeRate) && feeRate >= 0 ? feeRate : 0;
  let shares = 0;
  let cost = 0;
  let fee = 0;
  for (const level of valid) {
    shares += level.size;
    cost += level.price * level.size;
    fee += level.size * rate * level.price * (1 - level.price);
  }
  if (!(shares > 0)) return null;
  return {
    shares,
    costUsd: cost,
    feeUsd: fee,
    budgetUsd: cost + fee,
    averagePrice: cost / shares,
    allInAveragePrice: (cost + fee) / shares,
  };
}
