import { describe, expect, it } from 'vitest';
import { askLadderOf, fillForNotional, notionalBelowPriceLimit } from './depth.js';
import type { OddsQuote } from '../domain/types.js';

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
    // 50c for 100 shares, then 80c: the 53.33c break-even lands inside level 2.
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
