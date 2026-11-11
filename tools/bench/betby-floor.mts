/**
 * BetBy floor: current esports-only acceptance threshold 80 vs the old 200.
 *
 * For 500 Casino and BC.Game this performs one complete prematch HTTP read
 * (version list + chunks + delta hops + descriptions), converts it to quotes
 * exactly like BrowserSessionAdapter.readOverHttp(), filters to esports and
 * evaluates both floors. It also records every HTTP call.
 *
 * Read-only; one full read per venue. Run:
 *   npx tsx tools/bench/betby-floor.mts
 */
import { performance } from 'node:perf_hooks';
import { loadLocalProxies, nowIso, printResult, round, safeUrl } from './lib.mts';

loadLocalProxies();

const { fetchWithProxy } = await import('../../packages/backend/src/sources/http.ts');
const { BETBY_ENDPOINTS, fetchBetbyBookHttp } = await import(
  '../../packages/backend/src/session/betby-http.ts'
);
const { captureToQuotes } = await import('../../packages/backend/src/session/betby-collect.ts');
const { sportEnabled } = await import('../../packages/backend/src/normalization/sports.ts');
type VenueKey = keyof typeof BETBY_ENDPOINTS;

interface CallLog {
  path: string;
  status: number;
  ttfbMs: number;
  totalMs: number;
  bytes: number;
  encoding: string | null;
}

async function measureVenue(venue: VenueKey, sourceId: string) {
  const endpoint = BETBY_ENDPOINTS[venue];
  if (!endpoint) throw new Error(`no BetBy endpoint for ${venue}`);
  const calls: CallLog[] = [];
  const instrumented: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.url : input.url;
    const started = performance.now();
    const response = await fetchWithProxy(url, init ?? {}, venue);
    const headersAt = performance.now();
    const clone = response.clone();
    const buffer = await clone.arrayBuffer();
    const doneAt = performance.now();
    calls.push({
      path: safeUrl(url).replace(endpoint.apiOrigin, ''),
      status: response.status,
      ttfbMs: round(headersAt - started),
      totalMs: round(doneAt - started),
      bytes: buffer.byteLength,
      encoding: response.headers.get('content-encoding'),
    });
    return response;
  };

  const started = performance.now();
  const read = await fetchBetbyBookHttp(endpoint, {
    fetchImpl: instrumented,
    gapMs: 150,
    budgetMs: 60_000,
    maxChunks: 40,
    deltaHops: 3,
  });
  const fetchMs = performance.now() - started;

  const convertStarted = performance.now();
  const allQuotes = captureToQuotes(read.capture, {
    sourceId,
    currency: 'USD',
    commissionRate: 0,
  });
  const esports = allQuotes.filter((quote: { metadata?: { sport?: string } }) =>
    sportEnabled(quote.metadata?.sport, ['esports']),
  );
  const convertMs = performance.now() - convertStarted;
  const bytes = calls.reduce((sum, call) => sum + call.bytes, 0);

  return {
    venue,
    sourceId,
    startedAt: nowIso(),
    fetchMs: round(fetchMs),
    convertMs: round(convertMs),
    totalMs: round(performance.now() - started),
    calls: calls.length,
    bytes,
    versionsAvailable: read.versionsAvailable,
    versionsRead: read.versionsRead,
    partial: read.partial,
    unchanged: read.unchanged,
    networkFailure: read.networkFailure,
    notes: read.notes,
    allSportQuotes: allQuotes.length,
    esportsQuotes: esports.length,
    floor80: esports.length >= 80,
    floor200: esports.length >= 200,
    acceptedAt80: esports.length >= 80,
    acceptedAt200: esports.length >= 200,
    callLog: calls,
  };
}

const results: Record<string, unknown> = {
  testedAt: nowIso(),
  method: 'fetchBetbyBookHttp + captureToQuotes, esports filter, floor comparison',
  floors: { current: 80, old: 200 },
  note: 'One complete prematch read per venue; floor logic replicated from sources/browserSession.ts.',
};

try {
  results['500casino'] = await measureVenue('500casino', '500casino');
} catch (error) {
  results['500casino'] = { error: error instanceof Error ? error.message : String(error) };
}
try {
  results.bcgame = await measureVenue('bcgame', 'bcgame');
} catch (error) {
  results.bcgame = { error: error instanceof Error ? error.message : String(error) };
}

printResult('betby-floor', results);
