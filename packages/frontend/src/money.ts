import type { DisplayCurrency } from './api';

/**
 * Display-only conversion. The engine's ROI is FX-independent; native stakes
 * are already in `stakeNative`, and this helper is used for the total profit /
 * bankroll switch in the header.
 */
export function convertMoney(
  value: number,
  from: string,
  to: DisplayCurrency,
  usdRub: number | null,
): number | null {
  const source = from.trim().toUpperCase();
  if (source === to) return value;
  if (usdRub === null || !Number.isFinite(usdRub) || usdRub <= 0) return null;
  if (source === 'USD' && to === 'RUB') return value * usdRub;
  if (source === 'RUB' && to === 'USD') return value / usdRub;
  return null;
}

export function money(value: number, currency: string): string {
  const digits = Math.abs(value) < 100 ? 2 : 2;
  return `${value.toLocaleString('ru-RU', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })} ${currency}`;
}
