/**
 * Kalshi: nested markets endpoint vs the current two-request-per-series sweep.
 *
 * One nested /events request (with_nested_markets=true) and one classic
 * events+markets pair for KXCS2GAME. The full 7-series sweep is not replayed:
 * its cost is calculated from the measured pair plus the adapter's explicit
 * 600 ms global gap and cross-checked against the latest production log line.
 *
 * Also tries one unauthenticated WebSocket handshake; if the venue requires
 * credentials or the network blocks it, that is recorded as BLOCKED.
 *
 * Run:
 *   npx tsx tools/bench/kalshi-nested.mts
 */
import { readFileSync, statSync } from 'node:fs';
import { loadLocalProxies, nowIso, printResult, round, timedFetch } from './lib.mts';

loadLocalProxies();

const BASE = 'https://api.elections.kalshi.com/trade-api/v2';
const SERIES = process.env.KALSHI_BENCH_SERIES ?? 'KXCS2GAME';
const HEADERS = {
  accept: 'application/json',
  'user-agent': 'Project756/0.1 (+analytics screener)',
};

function parseJson(text: string): unknown {
  return text ? JSON.parse(text) : null;
}

function latestKalshiLog(): unknown {
  try {
    const path = 'C:/Project756/logs/backend.log';
    const size = statSync(path).size;
    const length = Math.min(size, 4 * 1024 * 1024);
    const buffer = readFileSync(path);
    const tail = buffer.subarray(Math.max(0, buffer.length - length)).toString('utf8');
    const matches = [...tail.matchAll(/"ts":"([^"]+)".*?"message":"kalshi: accepted","extra":\{"quotes":(\d+),"durationMs":(\d+)\}/g)];
    const last = matches.at(-1);
    return last ? { ts: last[1], quotes: Number(last[2]), durationMs: Number(last[3]) } : null;
  } catch {
    return null;
  }
}

const results: Record<string, unknown> = {
  testedAt: nowIso(),
  series: SERIES,
  method: 'nested events vs events+markets pair; projection uses 14 requests and 600 ms gap',
};

const authKeyNames = ['KALSHI_API_KEY', 'KALSHI_ACCESS_KEY', 'KALSHI_PRIVATE_KEY'];
const authInProcess = authKeyNames.filter((name) => (process.env[name] ?? '').trim() !== '');
let authInLocalFile: string[] = [];
try {
  const text = readFileSync('C:/Project756/.env.local.cmd', 'utf8');
  authInLocalFile = authKeyNames.filter((name) => new RegExp(`set\\s+"${name}=[^"]+"`, 'i').test(text));
} catch {
  // no local env file
}
const authKeyConfigured = authInProcess.length > 0 || authInLocalFile.length > 0;

try {
  const nestedUrl =
    `${BASE}/events?series_ticker=${encodeURIComponent(SERIES)}&status=open&limit=200&with_nested_markets=true`;
  const started = Date.now();
  const nested = await timedFetch(nestedUrl, { headers: HEADERS, signal: AbortSignal.timeout(20_000) }, 'kalshi');
  const nestedParseStarted = Date.now();
  const nestedJson = parseJson(nested.text) as { events?: Array<Record<string, unknown>> } | null;
  const nestedParseMs = Date.now() - nestedParseStarted;
  const events = nestedJson?.events ?? [];
  let nestedMarkets = 0;
  let firstTicker: string | null = null;
  for (const event of events) {
    if (Array.isArray(event.markets)) {
      nestedMarkets += event.markets.length;
      if (!firstTicker && event.markets.length > 0) {
        const market = event.markets[0] as Record<string, unknown>;
        if (typeof market.ticker === 'string') firstTicker = market.ticker;
      }
    }
  }
  results.nested = {
    status: nested.status,
    ttfbMs: nested.ttfbMs,
    totalMs: nested.totalMs,
    wallMs: Date.now() - started,
    bytes: nested.bytes,
    contentEncoding: nested.contentEncoding,
    events: events.length,
    markets: nestedMarkets,
    parseMs: nestedParseMs,
    headers: nested.headers,
  };

  const eventsStarted = Date.now();
  const eventsResponse = await timedFetch(
    `${BASE}/events?series_ticker=${encodeURIComponent(SERIES)}&status=open&limit=200`,
    { headers: HEADERS, signal: AbortSignal.timeout(20_000) },
    'kalshi',
  );
  const eventsJson = parseJson(eventsResponse.text) as { events?: unknown[] } | null;
  const marketsStarted = Date.now();
  const marketsResponse = await timedFetch(
    `${BASE}/markets?series_ticker=${encodeURIComponent(SERIES)}&status=open&limit=200`,
    { headers: HEADERS, signal: AbortSignal.timeout(20_000) },
    'kalshi',
  );
  const marketsJson = parseJson(marketsResponse.text) as { markets?: unknown[] } | null;
  results.pair = {
    events: {
      status: eventsResponse.status,
      ttfbMs: eventsResponse.ttfbMs,
      totalMs: eventsResponse.totalMs,
      bytes: eventsResponse.bytes,
      count: eventsJson?.events?.length ?? null,
    },
    markets: {
      status: marketsResponse.status,
      ttfbMs: marketsResponse.ttfbMs,
      totalMs: marketsResponse.totalMs,
      bytes: marketsResponse.bytes,
      count: marketsJson?.markets?.length ?? null,
    },
    pairWallMs: Date.now() - eventsStarted,
    pairServerMs: eventsResponse.totalMs + marketsResponse.totalMs,
    pairBytes: eventsResponse.bytes + marketsResponse.bytes,
  };

  const pairMs = eventsResponse.totalMs + marketsResponse.totalMs;
  const seriesCount = 7; // esports series in kalshi.ts
  const requestCount = seriesCount * 2;
  const projectedSweepMs = pairMs * seriesCount + (requestCount - 1) * 600;
  results.sweepProjection = {
    seriesCount,
    requestCount,
    measuredPairServerMs: round(pairMs),
    gapMs: 600,
    projectedSweepMs: round(projectedSweepMs),
    note: 'Projection = measured pair × 7 + 13 × 600 ms; the production log below is the observed cross-check.',
  };
  results.latestProductionLog = latestKalshiLog();
  results.comparison = {
    nestedMs: nested.totalMs,
    nestedBytes: nested.bytes,
    pairServerMs: round(pairMs),
    pairBytes: eventsResponse.bytes + marketsResponse.bytes,
    sweepProjectedMs: round(projectedSweepMs),
    nestedToSweepRatio: round(projectedSweepMs / Math.max(1, nested.totalMs), 1),
  };

  // One WebSocket handshake, no credentials. BLOCKED is a valid result.
  const wsUrl = 'wss://external-api-ws.kalshi.com/trade-api/ws/v2';
  const wsResult = await new Promise<Record<string, unknown>>((resolve) => {
    const WebSocketImpl = (globalThis as { WebSocket?: new (url: string) => any }).WebSocket;
    if (!WebSocketImpl) {
      resolve({ status: 'BLOCKED', reason: 'globalThis.WebSocket is unavailable in this Node build' });
      return;
    }
    let settled = false;
    const timer = setTimeout(() => finish({ status: 'BLOCKED', reason: 'no open/message within 4 s' }), 4_000);
    const socket = new WebSocketImpl(wsUrl);
    const events: string[] = [];
    function finish(value: Record<string, unknown>) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // ignore
      }
      resolve({ ...value, events });
    }
    socket.addEventListener('open', () => {
      events.push('open');
      const subscription = {
        id: 1,
        cmd: 'subscribe',
        params: {
          channels: ['ticker'],
          ...(firstTicker ? { market_tickers: [firstTicker] } : {}),
        },
      };
      socket.send(JSON.stringify(subscription));
    });
    socket.addEventListener('message', (event: { data: unknown }) => {
      events.push('message');
      const text = String(event.data).slice(0, 500);
      finish({ status: 'OPEN', firstMessage: text });
    });
    socket.addEventListener('error', (event: { message?: string }) => {
      events.push('error');
      finish({ status: 'BLOCKED', reason: event.message ?? 'WebSocket error' });
    });
    socket.addEventListener('close', (event: { code?: number; reason?: string }) => {
      events.push('close');
      finish({ status: 'BLOCKED', reason: `closed code=${event.code ?? '?'} ${event.reason ?? ''}`.trim() });
    });
  });
  results.websocket = {
    url: wsUrl,
    authKeyConfigured,
    keyNamesChecked: authKeyNames,
    presentInProcess: authInProcess,
    presentInLocalFile: authInLocalFile,
    result: wsResult,
  };
} catch (error) {
  results.error = error instanceof Error ? error.stack ?? error.message : String(error);
}

printResult('kalshi-nested', results);
