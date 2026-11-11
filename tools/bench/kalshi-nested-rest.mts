/**
 * Kalshi: full esports sweep through the new nested REST path vs the classic
 * events+markets path.
 *
 * Measures, against the real public endpoint:
 *   - requests, decoded bytes, events / markets / quotes, wall latency;
 *   - quote identity and stable metadata parity between the two paths.
 *
 * The adapter keeps its production 600 ms request gap and the per-source proxy
 * from `.env.local.cmd`, so the latency below is the latency production would
 * see. Production is not touched: no process is restarted and no DB is opened.
 *
 * Run:
 *   npx.cmd tsx tools/bench/kalshi-nested-rest.mts
 */
import { performance } from 'node:perf_hooks';
import { loadLocalProxies, nowIso, printResult, round, safeUrl } from './lib.mts';

loadLocalProxies();
// The production baseline for this source is the esports-only series list.
if (!process.env.ENABLED_SPORTS?.trim()) process.env.ENABLED_SPORTS = 'esports';

const { KalshiAdapter } = await import('../../packages/backend/src/sources/kalshi.ts');

type Quote = Awaited<ReturnType<KalshiAdapter['fetchQuotes']>>[number];

interface RequestStat {
  url: string;
  status: number;
  bytes: number;
  headersMs: number;
  totalMs: number;
  events: number;
  markets: number;
  cacheControl: string | null;
  xCache: string | null;
  age: string | null;
}

interface RunResult {
  mode: 'sweep' | 'nested';
  durationMs: number;
  requests: number;
  bytes: number;
  events: number;
  markets: number;
  quotes: number;
  uniqueMarkets: number;
  error: string | null;
  quoteList: Quote[];
  requestStats: RequestStat[];
}

const originalFetch = globalThis.fetch;
let current: RequestStat[] | null = null;

globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = safeUrl(String(input));
  if (current === null) return originalFetch(input, init);

  const started = performance.now();
  const response = await originalFetch(input, init);
  const headersMs = performance.now() - started;
  const buffer = await response.clone().arrayBuffer();
  const totalMs = performance.now() - started;

  let events = 0;
  let markets = 0;
  try {
    const payload = JSON.parse(new TextDecoder().decode(buffer)) as {
      events?: Array<{ markets?: unknown[] }>;
      markets?: unknown[];
    };
    if (Array.isArray(payload.events)) {
      events = payload.events.length;
      markets = payload.events.reduce(
        (sum, event) => sum + (Array.isArray(event.markets) ? event.markets.length : 0),
        0,
      );
    }
    if (Array.isArray(payload.markets)) markets += payload.markets.length;
  } catch {
    // A non-JSON body is still measured; the adapter will report the failure.
  }

  current.push({
    url,
    status: response.status,
    bytes: buffer.byteLength,
    headersMs: round(headersMs),
    totalMs: round(totalMs),
    events,
    markets,
    cacheControl: response.headers.get('cache-control'),
    xCache: response.headers.get('x-cache'),
    age: response.headers.get('age'),
  });
  return response;
};

async function run(mode: 'sweep' | 'nested', adapter: InstanceType<typeof KalshiAdapter>): Promise<RunResult> {
  // Let the module-level 600 ms slot cool down between the two passes.
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  const stats: RequestStat[] = [];
  current = stats;
  const started = performance.now();
  let quotes: Quote[] = [];
  let error: string | null = null;
  try {
    quotes = await adapter.fetchQuotes(new Date());
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const durationMs = round(performance.now() - started);
  current = null;

  return {
    mode,
    durationMs,
    requests: stats.length,
    bytes: stats.reduce((sum, stat) => sum + stat.bytes, 0),
    events: stats.reduce((sum, stat) => sum + stat.events, 0),
    markets: stats.reduce((sum, stat) => sum + stat.markets, 0),
    quotes: quotes.length,
    uniqueMarkets: new Set(quotes.map((quote) => quote.externalMarketId)).size,
    error,
    quoteList: quotes,
    requestStats: stats,
  };
}

/** Fields that must not change with the transport. Volatile prices/volumes are excluded. */
function stableSignature(quote: Quote): string {
  const metadata = (quote.metadata ?? {}) as Record<string, unknown>;
  return JSON.stringify({
    sourceId: quote.sourceId,
    externalEventId: quote.externalEventId,
    externalMarketId: quote.externalMarketId,
    externalOutcomeId: quote.externalOutcomeId,
    rawEventTitle: quote.rawEventTitle,
    rawMarketTitle: quote.rawMarketTitle,
    rawOutcomeLabel: quote.rawOutcomeLabel,
    oddsType: quote.oddsType,
    side: quote.side,
    currency: quote.currency,
    commissionRate: quote.commissionRate,
    eventUrl: quote.eventUrl,
    marketStatus: quote.marketStatus,
    priceSide: quote.priceSide,
    metadataKeys: Object.keys(metadata).sort(),
    venue: metadata.venue,
    ticker: metadata.ticker,
    payout: metadata.payout,
    role: metadata.role,
    startTime: metadata.startTime,
    closeTime: metadata.closeTime,
    openTime: metadata.openTime,
    sport: metadata.sport,
    league: metadata.league,
    eventUrlMeta: metadata.eventUrl,
    title: metadata.title,
    subTitle: metadata.subTitle,
    yesSubTitle: metadata.yesSubTitle,
    noSubTitle: metadata.noSubTitle,
    outcomes: metadata.outcomes,
    competitorName: metadata.competitorName,
    feesEnabled: metadata.feesEnabled,
    feeModeled: metadata.feeModeled,
    takerFeeRate: metadata.takerFeeRate,
    takerFeeExponent: metadata.takerFeeExponent,
  });
}

const sweepAdapter = new KalshiAdapter({ nestedRest: false });
const nestedAdapter = new KalshiAdapter({ nestedRest: true });

// Cold = first cycle, including the adapter's per-cycle milestone lookups.
// Warm = the next cycle on the same adapter, which is the steady production
// state: milestone starts are cached for 10 minutes, so only series requests
// remain. Both numbers are reported; parity uses the warm runs.
const sweepCold = await run('sweep', sweepAdapter);
const sweep = await run('sweep', sweepAdapter);
const nestedCold = await run('nested', nestedAdapter);
const nested = await run('nested', nestedAdapter);

const sweepByMarket = new Map(sweep.quoteList.map((quote) => [quote.externalMarketId, quote]));
const nestedByMarket = new Map(nested.quoteList.map((quote) => [quote.externalMarketId, quote]));
const commonMarkets = [...nestedByMarket.keys()].filter((id) => sweepByMarket.has(id));
const onlyInSweep = [...sweepByMarket.keys()].filter((id) => !nestedByMarket.has(id));
const onlyInNested = [...nestedByMarket.keys()].filter((id) => !sweepByMarket.has(id));
const stableMismatches = commonMarkets.filter((id) =>
  stableSignature(nestedByMarket.get(id)!) !== stableSignature(sweepByMarket.get(id)!));
const priceChanges = commonMarkets.filter((id) =>
  nestedByMarket.get(id)!.rawValue !== sweepByMarket.get(id)!.rawValue);

function summarize(run: RunResult) {
  return {
    durationMs: run.durationMs,
    requests: run.requests,
    bytes: run.bytes,
    events: run.events,
    markets: run.markets,
    quotes: run.quotes,
    uniqueMarkets: run.uniqueMarkets,
    error: run.error,
    milestoneRequests: run.requestStats.filter((stat) => stat.url.includes('/v1/milestones')).length,
    seriesRequests: run.requestStats.filter((stat) => !stat.url.includes('/v1/milestones')).length,
  };
}

const result = {
  testedAt: nowIso(),
  seriesMode: process.env.ENABLED_SPORTS,
  // The first cycle of each path, including the adapter's milestone lookups.
  cold: { sweep: summarize(sweepCold), nested: summarize(nestedCold) },
  // The next cycle on the same adapter: steady production state.
  warm: { sweep: summarize(sweep), nested: summarize(nested) },
  parity: {
    comparedQuotes: commonMarkets.length,
    onlyInSweep,
    onlyInNested,
    stableFieldMismatches: stableMismatches,
    priceChangedBetweenSequentialRuns: priceChanges.length,
  },
  comparison: {
    requestsSaved: sweep.requests - nested.requests,
    bytesDelta: nested.bytes - sweep.bytes,
    durationSavedMs: sweep.durationMs - nested.durationMs,
    durationRatioSweepToNested:
      nested.durationMs > 0 ? round(sweep.durationMs / nested.durationMs, 2) : null,
  },
  requestStats: { sweep: sweep.requestStats, nested: nested.requestStats },
};

printResult('kalshi-nested-rest', result);
