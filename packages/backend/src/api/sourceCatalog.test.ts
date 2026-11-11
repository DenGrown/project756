import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Pipeline } from '../pipeline.js';

/**
 * A normal user needs the venue catalog to build filters before a row exists.
 * The catalog must not become a back door to admin health: /api/sources stays
 * admin-only, while /api/sources/catalog exposes display metadata only.
 *
 * Session lookup is mocked because the test only exercises the HTTP boundary;
 * the real session/DB path is covered by auth tests.
 */
vi.hoisted(() => {
  process.env.ADMIN_TOKEN = 'source-catalog-test-token';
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

vi.mock('../auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth.js')>();
  const normalContext = {
    user: {
      id: 'user-1',
      username: 'normal',
      displayName: null,
      role: 'user' as const,
      status: 'active' as const,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastLoginAt: null,
      selectedSources: [],
      onboardedAt: '2026-01-01T00:00:00.000Z',
    },
    sessionId: 'session-1',
    csrfToken: 'csrf-1',
    expiresAt: '2099-01-01T00:00:00.000Z',
  };
  return {
    ...actual,
    authenticateToken: (token: string | null) =>
      token === 'normal-session' ? normalContext : null,
  };
});

describe('GET /api/sources/catalog', () => {
  let app: FastifyInstance;
  let enabledSources: string[];

  beforeAll(async () => {
    const [{ buildServer }, { config }] = await Promise.all([
      import('./server.js'),
      import('../config.js'),
    ]);
    enabledSources = [...new Set(config.enabledSources)];

    const pipeline = {
      snapshot: () => ({
        quotes: [],
        events: [],
        opportunities: [],
        lastRun: null,
        running: false,
      }),
      sourceHealth: () => [],
      registry: {
        get: (sourceId: string) => ({
          displayName: `Catalog ${sourceId}`,
          kind: 'bookmaker',
        }),
      },
    } as unknown as Pipeline;

    app = await buildServer(pipeline);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('requires authentication', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/sources/catalog',
    });
    expect(response.statusCode).toBe(401);
  });

  it('returns every enabled source with display metadata only for a normal user', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/sources/catalog',
      headers: { authorization: 'Bearer normal-session' },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      ok: boolean;
      data: Array<{ sourceId: string; displayName: string; kind: string | null }>;
      meta: { total: number };
    };

    expect(body.ok).toBe(true);
    expect(body.data.map((entry) => entry.sourceId)).toEqual(enabledSources);
    expect(body.meta.total).toBe(enabledSources.length);
    expect(body.data[0]?.displayName).toBe(`Catalog ${enabledSources[0]}`);

    for (const entry of body.data) {
      expect(Object.keys(entry).sort()).toEqual(['displayName', 'kind', 'sourceId']);
    }
    expect(JSON.stringify(body)).not.toMatch(
      /statusReason|status|baseUrl|docsUrl|lastError|quotesLastRun|latencyMs|errorCount|isDemo|officiallyConnected/,
    );
  });

  it('does not open the admin health route to normal users', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/sources',
      headers: { authorization: 'Bearer normal-session' },
    });
    expect(response.statusCode).toBe(403);
  });
});
