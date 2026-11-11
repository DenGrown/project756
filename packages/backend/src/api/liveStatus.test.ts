import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Pipeline } from '../pipeline.js';

vi.hoisted(() => {
  process.env.ADMIN_TOKEN = 'live-status-test-token';
  process.env.EVENT_STATUS_ENABLED = 'true';
});

vi.mock('../db/index.js', () => {
  const emptyDb = {
    prepare: () => ({
      all: () => [],
      get: () => undefined,
      run: () => ({ changes: 0 }),
    }),
    exec: () => undefined,
  };
  return {
    getDb: () => emptyDb,
    runMigrations: () => 0,
    pruneHistory: () => 0,
    pruneArbitrageHistory: () => 0,
    closeDb: () => undefined,
  };
});

describe('GET /api/live/status', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    const { buildServer } = await import('./server.js');
    const pipeline = {
      snapshot: () => ({
        quotes: [],
        events: [],
        opportunities: [],
        lastRun: null,
        running: false,
      }),
      sourceHealth: () => [{
        sourceId: 'polymarket',
        displayName: 'Polymarket',
        kind: 'exchange',
        status: 'connected',
        statusReason: 'Official Gamma API reachable.',
        officiallyConnected: true,
        lastFetchAt: '2026-11-05T12:00:00.000Z',
        lastSuccessAt: '2026-11-05T12:00:00.000Z',
        latencyMs: 50,
        quotesLastRun: 10,
        errorCount: 0,
        lastError: null,
        isDemo: false,
        baseUrl: 'https://clob.polymarket.com',
        docsUrl: 'https://docs.polymarket.com/',
      }],
    } as unknown as Pipeline;
    app = await buildServer(pipeline);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('requires authentication', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/live/status',
    });
    expect(response.statusCode).toBe(401);
  });

  it('returns an explicit UTC no-live response, not fake rows', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/live/status',
      headers: { 'x-admin-token': 'live-status-test-token' },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      ok: boolean;
      data: {
        generatedAt: string;
        timezone: string;
        status: string;
        live: boolean;
        enabled: boolean;
        gatingEnabled: boolean;
        statusFresh: boolean;
        statusMaxAgeMs: number;
        gatingReason: string;
        providers: Array<{ id: string; status: string; reason: string; configured: boolean }>;
        liveMatchEventCount: number;
        liveMatchMarketCount: number;
        liveEvents: unknown[];
        noLiveMatchMarkets: unknown[];
        reason: string;
        lastStatusUpdateAt: string | null;
      };
    };

    expect(body.ok).toBe(true);
    expect(body.data.timezone).toBe('UTC');
    expect(body.data.generatedAt).toMatch(/Z$/);
    expect(body.data.enabled).toBe(true);
    expect(body.data.gatingEnabled).toBe(false);
    expect(body.data.statusFresh).toBe(false);
    expect(body.data.statusMaxAgeMs).toBeGreaterThan(0);
    expect(body.data.gatingReason).toMatch(/EVENT_STATUS_LIVE_GATING=false/);
    expect(body.data.status).toBe('no_live');
    expect(body.data.live).toBe(false);
    expect(body.data.liveMatchEventCount).toBe(0);
    expect(body.data.liveMatchMarketCount).toBe(0);
    expect(body.data.liveEvents).toEqual([]);
    expect(body.data.noLiveMatchMarkets).toEqual([]);
    expect(body.data.lastStatusUpdateAt).toBeNull();
    expect(body.data.reason).toMatch(/no canonical (?:match event|events are)/i);

    const polymarket = body.data.providers.find((provider) => provider.id === 'polymarket');
    const pandascore = body.data.providers.find((provider) => provider.id === 'pandascore');
    expect(polymarket?.status).toBe('connected');
    expect(pandascore?.status).toBe('disabled');
    expect(pandascore?.reason).toMatch(/PANDASCORE/i);

    const sportsWs = body.data.providers.find(
      (provider) => provider.id === 'polymarket-sports-ws',
    );
    expect(sportsWs?.status).toBe('disabled');
    expect(sportsWs?.configured).toBe(false);
    expect(sportsWs?.reason).toMatch(/POLYMARKET_SPORTS_WS_ENABLED=false/);
  });
});
