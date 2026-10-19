import type { OddsQuote } from '../domain/types.js';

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

export interface FillResult {
  /** Dollars actually filled; less than requested when the book is thinner. */
  notional: number;
  shares: number;
  /** Average price paid per share, weighted by size. */
  averagePrice: number;
  /** False when the ladder ran out before the requested notional. */
  complete: boolean;
}

/** Walk the ladder and report the average price for a requested notional. */
export function fillForNotional(levels: readonly PriceLevel[], requestedUsd: number): FillResult | null {
  if (levels.length === 0 || !Number.isFinite(requestedUsd) || requestedUsd <= 0) return null;
  let notional = 0;
  let shares = 0;
  for (const level of levels) {
    const levelNotional = level.price * level.size;
    const take = Math.min(levelNotional, requestedUsd - notional);
    if (take <= 0) break;
    shares += take / level.price;
    notional += take;
    if (notional >= requestedUsd - 1e-9) break;
  }
  if (shares <= 0 || notional <= 0) return null;
  return {
    notional,
    shares,
    averagePrice: notional / shares,
    complete: notional >= requestedUsd - 1e-9,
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
