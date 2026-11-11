import type { OddsQuote, SizeCheck } from '../domain/types.js';

/**
 * Size-aware pricing.
 *
 * The engine prices a basket at the best ask, which is the right number only
 * for a size the book can actually fill. "63c" can mean 120 shares or 12,000,
 * and a $389 order against a 120-share level averages far worse. This module
 * walks the published ladder to answer two questions the operator actually has:
 *
 *   - what does the ROI become at the size I would trade?
 *   - what is the largest size that still leaves the arbitrage positive?
 *
 * It deliberately does not invent depth that was not published: a leg without a
 * ladder yields no answer instead of a guess.
 */

export interface PriceLevel {
  price: number;
  size: number;
}

/** Read a contract quote's published ask ladder, cheapest first. */
export function askLadderOf(quote: OddsQuote): PriceLevel[] {
  const raw = quote.raw.metadata?.askLevels;
  if (!Array.isArray(raw)) return [];
  const out: PriceLevel[] = [];
  for (const level of raw) {
    if (!level || typeof level !== 'object') continue;
    const price = Number((level as { price?: unknown }).price);
    const size = Number((level as { size?: unknown }).size);
    if (!Number.isFinite(price) || price <= 0 || price > 1) continue;
    if (!Number.isFinite(size) || size <= 0) continue;
    out.push({ price, size });
  }
  out.sort((a, b) => a.price - b.price);
  return out;
}

/** Polymarket's verified sports taker fee rate. Makers pay nothing; we are taker. */
export const POLYMARKET_SPORTS_TAKER_FEE_RATE = 0.05;
/** Taker fees are published to five decimal places. */
const FEE_DECIMALS = 5;
const FEE_SCALE = 10 ** FEE_DECIMALS;
/** The smallest non-zero taker fee Polymarket charges. */
export const MIN_TAKER_FEE_USD = 0.00001;

/**
 * Taker fee for one fill/level: shares × rate × price × (1 − price), rounded to
 * five decimals with a one-hundredth-of-a-cent floor. This is deliberately not
 * a flat percentage of notional: the quadratic term is what makes a 50c
 * contract cost more in fees than a 2c contract of the same dollar value.
 */
export function takerFeeUsd(shares: number, price: number, feeRate: number): number {
  if (!(shares > 0) || !(price > 0) || price > 1 || !(feeRate > 0)) return 0;
  const raw = shares * feeRate * price * (1 - price);
  if (!(raw > 0) || !Number.isFinite(raw)) return 0;
  const rounded = Math.round(raw * FEE_SCALE + 1e-9) / FEE_SCALE;
  return Math.max(rounded, MIN_TAKER_FEE_USD);
}

export interface ShareFillResult {
  requestedShares: number;
  filledShares: number;
  remainingShares: number;
  /** Contract cost only: Σ shares × price, excluding fees. */
  costUsd: number;
  /** Sum of the per-level quadratic taker fees. */
  feeUsd: number;
  /** Cost-weighted average contract price, excluding fees. */
  averagePrice: number | null;
  /** (cost + fees) / shares: what one share actually costs all-in. */
  allInAveragePrice: number | null;
  complete: boolean;
}

/**
 * Walk the ask ladder cheapest-first for a requested number of SHARES.
 *
 * Polymarket order-book sizes are shares, not dollars, so this is the correct
 * unit. A level that is exhausted moves the fill to the next, worse price; the
 * ladder is never extrapolated beyond its last published level.
 */
export function fillLadderByShares(
  levels: readonly PriceLevel[],
  requestedShares: number,
  feeRate = 0,
): ShareFillResult | null {
  if (levels.length === 0 || !Number.isFinite(requestedShares) || requestedShares <= 0) return null;
  let remaining = requestedShares;
  let filled = 0;
  let cost = 0;
  let fees = 0;
  for (const level of levels) {
    if (remaining <= 1e-12) break;
    const take = Math.min(level.size, remaining);
    if (!(take > 0)) continue;
    cost += take * level.price;
    fees += takerFeeUsd(take, level.price, feeRate);
    filled += take;
    remaining -= take;
  }
  if (!(filled > 0) || !(cost > 0)) return null;
  return {
    requestedShares,
    filledShares: filled,
    remainingShares: Math.max(0, remaining),
    costUsd: cost,
    feeUsd: fees,
    averagePrice: cost / filled,
    allInAveragePrice: (cost + fees) / filled,
    complete: remaining <= 1e-9,
  };
}

export interface FillResult {
  /** Dollars actually filled; less than requested when the book is thinner. */
  notional: number;
  shares: number;
  /** Average price paid per share, weighted by size. */
  averagePrice: number;
  /** False when the ladder ran out before the requested notional. */
  complete: boolean;
  /** Sum of per-level quadratic taker fees inside the filled notional. */
  feeUsd: number;
  /** (notional + fees) / shares. */
  allInAveragePrice: number | null;
}

/**
 * Walk the ladder and report the average price for a requested notional,
 * including the per-level taker fees that the same fill would pay.
 */
export function fillForNotional(
  levels: readonly PriceLevel[],
  requestedUsd: number,
  feeRate = 0,
): FillResult | null {
  if (levels.length === 0 || !Number.isFinite(requestedUsd) || requestedUsd <= 0) return null;
  let notional = 0;
  let shares = 0;
  let fees = 0;
  for (const level of levels) {
    const levelNotional = level.price * level.size;
    const take = Math.min(levelNotional, requestedUsd - notional);
    if (take <= 0) break;
    const levelShares = take / level.price;
    shares += levelShares;
    notional += take;
    fees += takerFeeUsd(levelShares, level.price, feeRate);
    if (notional >= requestedUsd - 1e-9) break;
  }
  if (shares <= 0 || notional <= 0) return null;
  return {
    notional,
    shares,
    averagePrice: notional / shares,
    complete: notional >= requestedUsd - 1e-9,
    feeUsd: fees,
    allInAveragePrice: (notional + fees) / shares,
  };
}

export interface LadderExecutionInput {
  /** Total cash available for the basket. */
  budgetUsd: number;
  /** Contract payout per share at settlement (normally 1). */
  contractPayout: number;
  /**
   * Cash staked on every non-contract leg per contract share, using the actual
   * gross decimal prices (Σ payout / decimalOdds). This is the cash the venue
   * requires, not the commission-adjusted cost used for ROI.
   */
  otherStakePerShare: number;
  /**
   * Largest number of shares the other legs can absorb under the current depth
   * policy. Omit / Infinity when their published size does not constrain us.
   */
  maxSharesByOtherLegs?: number;
  /** Polymarket sports taker fee rate; zero disables the fee model. */
  feeRate?: number;
  /** True when the adapter truncated the ladder and deeper levels are unknown. */
  depthCapped?: boolean;
  /** Venue name used in the operator-facing insufficiency message. */
  venueName?: string;
}

export interface LadderExecution {
  budgetUsd: number;
  topAskPrice: number | null;
  topAskSize: number | null;
  /** The number of contract shares the selected size buys. */
  selectedShares: number;
  filledShares: number;
  contractCostUsd: number;
  feeUsd: number;
  otherStakeUsd: number;
  /** Actual cash spent: contract cost + taker fees + bookmaker stakes. */
  totalCostUsd: number;
  payoutUsd: number;
  /** Cost-weighted contract price, excluding fees. */
  averagePrice: number | null;
  /** (contract cost + fees) / shares. */
  allInAveragePrice: number | null;
  /** Cash ROI at the selected size: (payout − total cost) / total cost. */
  roiPercent: number | null;
  maxExecutableShares: number;
  maxExecutableBudget: number;
  /** True when the bankroll is exhausted before the published ladder ends. */
  depthSufficient: boolean;
  /** True when the other legs' published size does not stop the bankroll first. */
  liquiditySufficient: boolean;
  depthCapped: boolean;
  /** Operator-facing explanation when the bankroll cannot be fully deployed. */
  reason: string | null;
}

const INSUFFICIENT_DEPTH_PREFIX = 'Недостаточно глубины';

/**
 * Select the largest contract size that fits the bankroll, the published ask
 * ladder and the other legs' available size.
 *
 * Cost(Q) is monotonic, so the maximum affordable Q is found by binary search
 * over the ladder instead of dividing the bankroll by the top ask. The result
 * always carries the maximum size that is ACTUALLY executable: if the ladder
 * ends first, `depthSufficient` is false and `maxExecutableBudget` is the real
 * cost of the shares that were available, never the full bankroll.
 */
export function planLadderExecution(
  levels: readonly PriceLevel[],
  input: LadderExecutionInput,
): LadderExecution | null {
  if (levels.length === 0) return null;
  if (!Number.isFinite(input.budgetUsd) || input.budgetUsd <= 0) return null;
  if (!Number.isFinite(input.contractPayout) || input.contractPayout <= 0) return null;

  const feeRate = Number.isFinite(input.feeRate) && (input.feeRate ?? 0) > 0
    ? input.feeRate!
    : 0;
  const otherStakePerShare = Number.isFinite(input.otherStakePerShare)
    ? Math.max(0, input.otherStakePerShare)
    : 0;
  const depthShares = levels.reduce((sum, level) => sum + level.size, 0);
  if (!(depthShares > 0)) return null;

  const otherCap = Number.isFinite(input.maxSharesByOtherLegs)
    ? Math.max(0, input.maxSharesByOtherLegs!)
    : depthShares;
  const cap = Math.min(depthShares, otherCap);

  const costAt = (shares: number): number => {
    const fill = fillLadderByShares(levels, shares, feeRate);
    if (!fill) return Number.POSITIVE_INFINITY;
    return fill.costUsd + fill.feeUsd + shares * otherStakePerShare;
  };

  /*
   * The ladder only tells us what is executable up to its last level. Compare
   * the cost of the whole published ladder with the bankroll: if it is cheaper,
   * the bankroll cannot be deployed and depth is insufficient. Never assume
   * there is another level behind the cap.
   */
  const costAtFullDepth = costAt(depthShares);
  // Equality still counts: the bankroll is fully spent exactly at the last
  // published level, so no deeper level was needed.
  const depthSufficient = costAtFullDepth >= input.budgetUsd - 1e-9;
  const liquiditySufficient = !(otherCap < depthShares)
    || costAt(otherCap) >= input.budgetUsd - 1e-9;

  let selectedShares: number;
  const costAtCap = costAt(cap);
  if (cap > 0 && costAtCap <= input.budgetUsd + 1e-9) {
    selectedShares = cap;
  } else {
    let low = 0;
    let high = cap;
    for (let i = 0; i < 80; i += 1) {
      const middle = (low + high) / 2;
      if (costAt(middle) <= input.budgetUsd) low = middle;
      else high = middle;
    }
    selectedShares = low;
  }

  if (!(selectedShares > 0)) return null;
  const fill = fillLadderByShares(levels, selectedShares, feeRate);
  if (!fill) return null;

  const otherStakeUsd = selectedShares * otherStakePerShare;
  const totalCostUsd = fill.costUsd + fill.feeUsd + otherStakeUsd;
  const payoutUsd = selectedShares * input.contractPayout;
  const roiPercent = totalCostUsd > 0
    ? ((payoutUsd - totalCostUsd) / totalCostUsd) * 100
    : null;
  const venueName = input.venueName?.trim() || 'Polymarket';
  const insufficientDepth = `${INSUFFICIENT_DEPTH_PREFIX} ${venueName} для выбранного банка`;
  const reason = !depthSufficient
    ? input.depthCapped === true
      ? `${insufficientDepth} (стакан ограничен ${levels.length} уровнями; глубина дальше неизвестна)`
      : insufficientDepth
    : !liquiditySufficient
      ? 'Недостаточно объёма на ноге букмекера для выбранного банка'
      : null;

  return {
    budgetUsd: input.budgetUsd,
    topAskPrice: levels[0]?.price ?? null,
    topAskSize: levels[0]?.size ?? null,
    selectedShares,
    filledShares: fill.filledShares,
    contractCostUsd: fill.costUsd,
    feeUsd: fill.feeUsd,
    otherStakeUsd,
    totalCostUsd,
    payoutUsd,
    averagePrice: fill.averagePrice,
    allInAveragePrice: fill.allInAveragePrice,
    roiPercent,
    maxExecutableShares: selectedShares,
    maxExecutableBudget: totalCostUsd,
    depthSufficient,
    liquiditySufficient,
    depthCapped: input.depthCapped === true,
    reason,
  };
}

/**
 * Largest notional whose average price stays below `priceLimit`.
 *
 * Used for the maximum executable size: everything above the limit turns the
 * arbitrage negative, so the limit is the break-even average price of that leg
 * (payout × (1 − the other legs' cost per unit payout)).
 */
export function notionalBelowPriceLimit(
  levels: readonly PriceLevel[],
  priceLimit: number,
): { notional: number; shares: number; averagePrice: number } | null {
  if (levels.length === 0 || !Number.isFinite(priceLimit) || priceLimit <= 0) return null;
  let notional = 0;
  let shares = 0;
  for (const level of levels) {
    const wholeNotional = notional + level.price * level.size;
    const wholeShares = shares + level.size;
    if (wholeNotional / wholeShares < priceLimit) {
      notional = wholeNotional;
      shares = wholeShares;
      continue;
    }
    /*
     * Taking this whole level would push the average past the limit, so take
     * only the part of it that lands exactly on the limit: solving
     * (notional + x·price) / (shares + x) = limit gives x below.
     */
    const extraShares = (notional - priceLimit * shares) / (priceLimit - level.price);
    if (Number.isFinite(extraShares) && extraShares > 0) {
      const take = Math.min(extraShares, level.size);
      notional += level.price * take;
      shares += take;
    }
    break;
  }
  if (shares <= 0 || notional <= 0) return null;
  return { notional, shares, averagePrice: notional / shares };
}

/**
 * Re-run the cumulative execution for the same published ladder at another
 * bankroll. The engine stores the inputs on `SizeCheck`, so the API can answer
 * the operator's actual bankroll without re-running the entire pipeline.
 *
 * Returns null when the object predates those inputs or the bankroll is not
 * executable at all; callers keep the server-default size check in that case.
 */
export function repriceSizeCheckAtBankroll(
  sizeCheck: SizeCheck,
  levels: readonly PriceLevel[],
  budgetUsd: number,
): SizeCheck | null {
  if (levels.length === 0 || !Number.isFinite(budgetUsd) || budgetUsd <= 0) return null;
  const payout = sizeCheck.contractPayout;
  const otherCost = sizeCheck.otherCostPerPayout;
  const otherStakePerShare = sizeCheck.otherStakePerShare;
  if (typeof payout !== 'number' || !(payout > 0)) return null;
  if (typeof otherCost !== 'number' || !Number.isFinite(otherCost)) return null;
  if (typeof otherStakePerShare !== 'number' || !Number.isFinite(otherStakePerShare)) return null;

  const execution = planLadderExecution(levels, {
    budgetUsd,
    contractPayout: payout,
    otherStakePerShare,
    maxSharesByOtherLegs: sizeCheck.maxSharesByOtherLegs ?? undefined,
    feeRate: sizeCheck.takerFeeRate ?? 0,
    depthCapped: sizeCheck.depthCapped === true,
    venueName: sizeCheck.sourceId === 'polymarket' ? 'Polymarket' : sizeCheck.sourceId,
  });
  if (!execution) return null;

  const contractAllInPerPayout = execution.payoutUsd > 0
    ? (execution.contractCostUsd + execution.feeUsd) / execution.payoutUsd
    : null;
  const netSum = contractAllInPerPayout === null ? null : otherCost + contractAllInPerPayout;
  const executableRoi = netSum !== null && netSum > 0
    ? Number(((1 / netSum - 1) * 100).toFixed(4))
    : null;
  const fullBankrollExecutable = execution.depthSufficient && execution.liquiditySufficient;

  return {
    ...sizeCheck,
    budgetUsd,
    topAskPrice: execution.topAskPrice,
    topAskSize: execution.topAskSize,
    averagePrice: execution.averagePrice === null ? null : Number(execution.averagePrice.toFixed(6)),
    allInAveragePrice: execution.allInAveragePrice === null
      ? null
      : Number(execution.allInAveragePrice.toFixed(6)),
    filledShares: Number(execution.filledShares.toFixed(6)),
    contractCostUsd: Number(execution.contractCostUsd.toFixed(6)),
    feeUsd: Number(execution.feeUsd.toFixed(5)),
    maxExecutableShares: Number(execution.maxExecutableShares.toFixed(6)),
    maxExecutableBudget: Number(execution.maxExecutableBudget.toFixed(6)),
    depthSufficient: execution.depthSufficient,
    liquiditySufficient: execution.liquiditySufficient,
    bankrollRoiPercent: fullBankrollExecutable ? executableRoi : null,
    executableRoiPercent: executableRoi,
    depthCapped: execution.depthCapped,
    reason: execution.reason,
  };
}
