import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { makeOpportunities } from './harness/fixture.ts';

const PORT = Number(process.argv[3] ?? process.env.BENCH_PORT ?? 4180);
const ROWS = Math.max(1, Number(process.argv[2] ?? process.env.BENCH_ROWS ?? 100));
const SSE_MS = Number(process.env.BENCH_SSE_MS ?? 3500);
const POLY_QUOTES = Number(process.env.BENCH_POLY_QUOTES ?? 500);
const DIST = resolve('packages/frontend/dist');

const opportunities = makeOpportunities(ROWS);
const now = new Date().toISOString();
const user = {
  id: 'bench-user',
  username: 'bench',
  displayName: 'Benchmark',
  role: 'user',
  status: 'active',
  createdAt: now,
  lastLoginAt: now,
  selectedSources: [],
  onboardedAt: now,
};
const csrfToken = 'bench-csrf';
const sources = [...new Set(opportunities.flatMap((row) => row.legs.map((leg) => leg.sourceId)))].map((sourceId, index) => ({
  sourceId,
  displayName: sourceId,
  kind: sourceId === 'polymarket' || sourceId === 'kalshi' ? 'exchange' : 'bookmaker',
  status: 'connected',
  statusReason: 'benchmark fixture',
  officiallyConnected: true,
  lastFetchAt: now,
  lastSuccessAt: now,
  latencyMs: 10 + index,
  quotesLastRun: 10,
  errorCount: 0,
  lastError: null,
  isDemo: false,
  baseUrl: `https://example.invalid/${sourceId}`,
  docsUrl: null,
}));
const catalog = sources.map(({ sourceId, displayName, kind }) => ({ sourceId, displayName, kind }));
const quotes = Array.from({ length: POLY_QUOTES }, (_, index) => ({
  id: `poly-${index}`,
  sourceId: 'polymarket',
  raw: {
    rawEventTitle: `Benchmark esports event ${index} — Natus Vincere vs Team Spirit`,
    rawOutcomeLabel: index % 2 === 0 ? 'Team A' : 'Team B',
    rawValue: 0.45 + (index % 20) * 0.01,
    oddsType: 'contract_price',
    metadata: { slug: `benchmark-event-${index}`, sport: 'esports' },
  },
  observedAt: now,
  contractPrice: 0.45 + (index % 20) * 0.01,
  contractPayout: 1,
  decimalOdds: null,
  eventUrl: `https://example.invalid/polymarket/${index}`,
}));
const polyBody = JSON.stringify({ ok: true, data: quotes, meta: { total: quotes.length } });
const arbitrageBody = JSON.stringify({ ok: true, data: opportunities, meta: { thresholds: { minPredictionMarketVolumeUsd: 500, requirePredictionVolume: true, mixedMaxPlausibleRoiPercent: 5 } } });
const liveStatus = {
  generatedAt: now,
  timezone: 'UTC',
  status: 'no_live',
  live: false,
  enabled: true,
  gatingEnabled: true,
  statusFresh: true,
  statusMaxAgeMs: 45_000,
  gatingReason: 'benchmark',
  providers: [],
  liveMatchEventCount: 0,
  liveMatchMarketCount: 0,
  liveEvents: [],
  noLiveMatchMarkets: [],
  reason: 'benchmark fixture',
  lastStatusUpdateAt: null,
  lastStatusUpdate: null,
};

let runCounter = 0;
function streamPayload() {
  runCounter += 1;
  const stamp = new Date().toISOString();
  return JSON.stringify({
    opportunities: opportunities.map((row, index) => ({
      ...row,
      lastSeenAt: stamp,
      updatedAt: stamp,
      legs: row.legs.map((leg) => ({ ...leg, observedAt: stamp })),
      detectedAt: new Date(Date.now() - 90_000 - index * 1000).toISOString(),
    })),
    sources,
    lastRun: {
      startedAt: stamp,
      finishedAt: `${stamp}#${runCounter}`,
      durationMs: 12,
      quotesFetched: 100,
      quotesNormalized: 100,
      quotesRejected: 0,
      eventsMatched: ROWS,
      eventsNeedingReview: 0,
      marketsCompared: ROWS,
      unsupportedMarkets: 0,
      opportunitiesFound: ROWS,
      staleQuotes: 0,
      errors: [],
    },
  });
}

function sendJson(response, body, status = 200) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  response.end(body);
}

function sendEnvelope(response, data, meta) {
  sendJson(response, JSON.stringify({ ok: true, data, ...(meta ? { meta } : {}) }));
}

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${PORT}`);
  const path = url.pathname;

  if (path === '/api/auth/me') {
    sendEnvelope(response, { user, csrfToken, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    return;
  }
  if (path === '/api/auth/login') {
    sendEnvelope(response, { user, csrfToken, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    return;
  }
  if (path === '/api/rates') {
    sendEnvelope(response, {
      base: 'USD', quote: 'RUB', rate: 92.5, provider: 'manual', sourceUrl: null,
      kind: 'manual', fetchedAt: now, stale: false, note: 'benchmark',
    });
    return;
  }
  if (path === '/api/sources/catalog') {
    sendEnvelope(response, catalog);
    return;
  }
  if (path === '/api/sources') {
    sendEnvelope(response, sources);
    return;
  }
  if (path === '/api/odds') {
    if (url.searchParams.get('limit') === '1') {
      sendJson(response, JSON.stringify({ ok: true, data: [], meta: { total: quotes.length } }));
      return;
    }
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-bench-odds': '1',
    });
    response.end(polyBody);
    return;
  }
  if (path === '/api/arbitrage') {
    sendJson(response, arbitrageBody);
    return;
  }
  if (path === '/api/live/status') {
    sendEnvelope(response, liveStatus);
    return;
  }
  if (path === '/api/collectors/live') {
    sendEnvelope(response, []);
    return;
  }
  if (path === '/api/stats') {
    sendEnvelope(response, {
      events: ROWS, quotes: POLY_QUOTES, historyRows: 0, opportunities: ROWS,
      current: { quotes: POLY_QUOTES, events: ROWS, opportunities: ROWS },
      lastRun: null,
      sources: { total: sources.length, connected: sources.length, demo: 0, degraded: 0, disconnected: 0 },
      retentionHours: 24,
    });
    return;
  }
  if (path === '/api/stream') {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    let timer = null;
    const send = (event, payload) => {
      response.write(`event: ${event}\ndata: ${payload}\n\n`);
    };
    send('snapshot', streamPayload());
    timer = setInterval(() => {
      send('update', streamPayload());
    }, SSE_MS);
    request.on('close', () => {
      if (timer) clearInterval(timer);
    });
    return;
  }

  let filePath = normalize(join(DIST, path === '/' ? 'index.html' : path));
  if (!filePath.startsWith(DIST + sep)) {
    response.writeHead(403);
    response.end('forbidden');
    return;
  }
  try {
    const info = await stat(filePath);
    if (info.isDirectory()) filePath = join(filePath, 'index.html');
    const data = await readFile(filePath);
    response.writeHead(200, {
      'content-type': mime[extname(filePath)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
      'content-length': data.length,
    });
    response.end(data);
  } catch {
    const data = await readFile(join(DIST, 'index.html'));
    response.writeHead(200, { 'content-type': mime['.html'], 'cache-control': 'no-cache' });
    response.end(data);
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock app on http://127.0.0.1:${PORT} rows=${ROWS} sseMs=${SSE_MS} polyQuotes=${POLY_QUOTES}`);
});
