import { describe, expect, it } from 'vitest';
import { fxMapForBase, parseCbrUsdRub, parseCoinbaseUsdRub } from './usdRub.js';

describe('USD/RUB rate parsers', () => {
  it('reads the USD row from the Bank of Russia daily XML', () => {
    const xml = `<ValCurs Date="29.10.2026">
      <Valute ID="R01235"><NumCode>840</NumCode><CharCode>USD</CharCode><Nominal>1</Nominal><Value>80,8664</Value></Valute>
      <Valute ID="R01239"><NumCode>978</NumCode><CharCode>EUR</CharCode><Nominal>1</Nominal><Value>90,1660</Value></Valute>
    </ValCurs>`;
    expect(parseCbrUsdRub(xml)).toBeCloseTo(80.8664, 6);
  });

  it('handles a nominal other than one', () => {
    const xml = `<Valute><CharCode>USD</CharCode><Nominal>10</Nominal><Value>808,664</Value></Valute>`;
    expect(parseCbrUsdRub(xml)).toBeCloseTo(80.8664, 6);
  });

  it('returns null when CBR has no USD row or a nonsensical value', () => {
    expect(parseCbrUsdRub('<ValCurs/>')).toBeNull();
    expect(parseCbrUsdRub('<Valute><CharCode>USD</CharCode><Value>0</Value></Valute>')).toBeNull();
  });

  it('reads RUB from the Coinbase exchange-rates payload', () => {
    expect(parseCoinbaseUsdRub({ data: { rates: { RUB: '80.62576033333333' } } })).toBeCloseTo(
      80.62576033333333,
      8,
    );
    expect(parseCoinbaseUsdRub({ data: { rates: { RUB: 80.5 } } })).toBe(80.5);
  });

  it('rejects malformed Coinbase payloads instead of inventing a rate', () => {
    expect(parseCoinbaseUsdRub(null)).toBeNull();
    expect(parseCoinbaseUsdRub({ data: { rates: {} } })).toBeNull();
    expect(parseCoinbaseUsdRub({ data: { rates: { RUB: 'not-a-number' } } })).toBeNull();
  });

  it('builds currency-per-base factors for both supported bases', () => {
    const rate = {
      base: 'USD' as const,
      quote: 'RUB' as const,
      rate: 80,
      provider: 'manual' as const,
      sourceUrl: null,
      kind: 'manual' as const,
      fetchedAt: '2026-10-29T13:00:00.000Z',
      stale: false,
      note: '',
    };
    expect(fxMapForBase('USD', rate)).toEqual({ USD: 1, RUB: 80 });
    expect(fxMapForBase('RUB', rate)).toEqual({ RUB: 1, USD: 1 / 80 });
  });
});
