import { config } from '../config.js';

/**
 * USD/RUB reference rate.
 *
 * The scanner compares a RUB bookmaker with a USD prediction market, so the
 * native stake on each leg must be shown in that leg's own currency. The rate
 * itself does not change the implied-probability sum or ROI (it cancels in the
 * unit-payout calculation), but it is required to place the two stakes and to
 * display the same budget in the operator's chosen currency.
 *
 * Sources:
 *  - Coinbase Exchange Rates: indicative market USD/RUB, the same source the
 *    reference scanner exposes in /api/rates.
 *  - Bank of Russia daily XML: official rate, used when the market source is
 *    unreachable.
 *  - USD_RUB_RATE: explicit operator override.
 *
 * A failed refresh keeps the last successful value and marks it stale; it
 * never invents a rate.
 */

export type UsdRubProvider = 'coinbase' | 'cbr' | 'manual';
export type UsdRubKind = 'market' | 'official' | 'manual';

export interface UsdRubRate {
  base: 'USD';
  quote: 'RUB';
  /** RUB per 1 USD. */
  rate: number;
  provider: UsdRubProvider;
  sourceUrl: string | null;
  kind: UsdRubKind;
  fetchedAt: string;
  stale: boolean;
  note: string;
}

const COINBASE_URL = 'https://api.coinbase.com/v2/exchange-rates?currency=USD';
const CBR_URL = 'https://www.cbr.ru/scripts/XML_daily.asp';

let cache: UsdRubRate | null = null;
let cacheAt = 0;
let inFlight: Promise<UsdRubRate | null> | null = null;

/** Pure parser for the Bank of Russia daily XML (windows-1251 or UTF-8 text). */
export function parseCbrUsdRub(xml: string): number | null {
  const blocks = xml.match(/<Valute\b[^>]*>[\s\S]*?<\/Valute>/gi) ?? [];
  for (const block of blocks) {
    if (!/<CharCode>\s*USD\s*<\/CharCode>/i.test(block)) continue;
    const nominal = Number(/<Nominal>\s*([\d.,]+)\s*<\/Nominal>/i.exec(block)?.[1]?.replace(',', '.') ?? '1');
    const value = Number(/<Value>\s*([\d.,]+)\s*<\/Value>/i.exec(block)?.[1]?.replace(',', '.'));
    if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(nominal) || nominal <= 0) return null;
    const rate = value / nominal;
    return Number.isFinite(rate) && rate > 1 ? rate : null;
  }
  return null;
}

/** Pure parser for Coinbase's `exchange-rates?currency=USD` payload. */
export function parseCoinbaseUsdRub(payload: unknown): number | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = (payload as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return null;
  const rates = (data as { rates?: unknown }).rates;
  if (!rates || typeof rates !== 'object') return null;
  const raw = (rates as Record<string, unknown>).RUB;
  const rate = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(rate) && rate > 1 ? rate : null;
}

function manualRate(): UsdRubRate | null {
  const rate = config.rates.manualUsdRub;
  if (!Number.isFinite(rate) || rate <= 0) return null;
  return {
    base: 'USD',
    quote: 'RUB',
    rate,
    provider: 'manual',
    sourceUrl: null,
    kind: 'manual',
    fetchedAt: new Date().toISOString(),
    stale: false,
    note: 'Ручной курс из USD_RUB_RATE; используется без запроса к сети.',
  };
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: {
      accept: 'application/json,text/xml,text/html;q=0.9,*/*;q=0.8',
      'user-agent': config.http.userAgent,
    },
    signal: AbortSignal.timeout(config.rates.timeoutMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

async function fetchCoinbase(): Promise<UsdRubRate | null> {
  const payload = JSON.parse(await fetchText(COINBASE_URL)) as unknown;
  const rate = parseCoinbaseUsdRub(payload);
  if (rate === null) return null;
  return {
    base: 'USD',
    quote: 'RUB',
    rate,
    provider: 'coinbase',
    sourceUrl: COINBASE_URL,
    kind: 'market',
    fetchedAt: new Date().toISOString(),
    stale: false,
    note: 'Индикативный рыночный курс USD/RUB (Coinbase); фактический курс обмена зависит от площадки.',
  };
}

async function fetchCbr(): Promise<UsdRubRate | null> {
  const rate = parseCbrUsdRub(await fetchText(CBR_URL));
  if (rate === null) return null;
  return {
    base: 'USD',
    quote: 'RUB',
    rate,
    provider: 'cbr',
    sourceUrl: CBR_URL,
    kind: 'official',
    fetchedAt: new Date().toISOString(),
    stale: false,
    note: 'Официальный курс Банка России; не является курсом исполнения сделки.',
  };
}

function providersForConfig(): Array<() => Promise<UsdRubRate | null>> {
  const provider = config.rates.provider.toLowerCase();
  if (provider === 'coinbase') return [fetchCoinbase];
  if (provider === 'cbr') return [fetchCbr];
  if (provider === 'manual') return [];
  // Auto: the reference uses Coinbase; CBR is a resilient official fallback.
  return [fetchCoinbase, fetchCbr];
}

/** Last known rate, including stale values, for diagnostics/UI. */
export function cachedUsdRubRate(): UsdRubRate | null {
  return cache;
}

/**
 * Units of each supported currency per one unit of the engine's base currency.
 * With a USD base and 80.6 RUB/USD this returns `{ USD: 1, RUB: 80.6 }`.
 */
export function fxMapForBase(baseCurrency: string, rate: UsdRubRate): Record<string, number> {
  const base = baseCurrency.trim().toUpperCase();
  if (base === 'RUB') return { RUB: 1, USD: 1 / rate.rate };
  if (base === 'USD') return { USD: 1, RUB: rate.rate };
  return { [base]: 1 };
}

/** Drop the in-memory cache after a manual settings change (tests, tools). */
export function resetUsdRubRateCache(): void {
  cache = null;
  cacheAt = 0;
  inFlight = null;
}

export async function getUsdRubRate(options: { force?: boolean } = {}): Promise<UsdRubRate | null> {
  const manual = manualRate();
  if (manual) {
    cache = manual;
    cacheAt = Date.now();
    return manual;
  }

  const refreshMs = Math.max(10_000, config.rates.refreshMs);
  if (!options.force && cache && Date.now() - cacheAt < refreshMs) return cache;
  if (inFlight) return inFlight;

  inFlight = (async () => {
    for (const fetchProvider of providersForConfig()) {
      try {
        const result = await fetchProvider();
        if (result) {
          cache = result;
          cacheAt = Date.now();
          return result;
        }
      } catch {
        // Try the next real provider; never fabricate a value.
      }
    }
    if (cache) return { ...cache, stale: true };
    return null;
  })();

  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}
