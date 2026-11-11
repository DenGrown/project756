import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Pipeline } from '../pipeline.js';

/**
 * The history route is behind the same session/token boundary as every other
 * API route. This test also proves that an opportunity with no stored points
 * returns an empty array rather than a demo series.
 *
 * The database is mocked for the route only: the real SQLite layer is covered
 * by the storage tests and cannot be loaded by Vite's `node:sqlite` resolver.
 */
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

describe('GET /api/arbitrage/:id/history', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    process.env.ADMIN_TOKEN = 'history-test-token';
    const { buildServer } = await import('../api/server.js');
    const pipeline = {
      snapshot: () => ({
        quotes: [],
        events: [],
        opportunities: [],
        lastRun: null,
        running: false,
      }),
      sourceHealth: () => [],
    } as unknown as Pipeline;
    app = await buildServer(pipeline);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('requires authentication', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/arbitrage/arb-1/history?window=5m',
    });
    expect(response.statusCode).toBe(401);
  });

  it('returns an empty array when no history exists', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/arbitrage/arb-1/history?window=5m',
      headers: { 'x-admin-token': 'history-test-token' },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      ok: boolean;
      data: { points: unknown[]; sampledFrom: number };
    };
    expect(body.ok).toBe(true);
    expect(body.data.points).toEqual([]);
    expect(body.data.sampledFrom).toBe(0);
  });

  it('rejects an unknown window', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/arbitrage/arb-1/history?window=2d',
      headers: { 'x-admin-token': 'history-test-token' },
    });
    expect(response.statusCode).toBe(400);
  });
});
