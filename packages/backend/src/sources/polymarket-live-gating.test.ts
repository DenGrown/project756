import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../db/index.js';
import {
  upsertCanonicalEvent,
  upsertCanonicalEventRef,
} from '../status/canonicalRegistry.js';
import type { CanonicalEventKind, CanonicalEventStatus } from '../status/eventStatus.js';
import { PolymarketLiveStatusReader } from '../status/polymarketLiveStatus.js';
import { PolymarketAdapter } from './polymarket.js';

const NOW = new Date('2026-11-05T12:00:00.000Z');
const PAST = '2026-11-05T11:00:00.000Z';
const FUTURE = '2026-11-05T13:00:00.000Z';
const MAX_AGE_MS = 10 * 60_000;

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  runMigrations(db);
});

afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
});

interface GammaFixtureInput {
  id?: string;
  gameId?: string;
  startDate?: string;
  title?: string;
  marketId?: string;
  tokenA?: string;
  tokenB?: string;
}

function gammaFixture(input: GammaFixtureInput = {}) {
  const id = input.id ?? 'gamma-event-1';
  return {
    id,
    gameId: input.gameId ?? 'game-1',
    slug: `${id}-slug`,
    title: input.title ?? 'Alpha vs Beta',
    startDate: input.startDate ?? PAST,
    endDate: FUTURE,
    sport: { sport: 'cs2', name: 'ESL', tags: '64' },
    teams: [
      { name: 'Alpha', ordering: 'home' },
      { name: 'Beta', ordering: 'away' },
    ],
    markets: [{
      id: input.marketId ?? 'gamma-market-1',
      question: 'Will Alpha win?',
      conditionId: 'condition-1',
      slug: `${id}-slug`,
      outcomes: '["Alpha","Beta"]',
      outcomePrices: '["0.5","0.5"]',
      clobTokenIds: `["${input.tokenA ?? 'token-a'}","${input.tokenB ?? 'token-b'}"]`,
      volume24hr: 5_000,
      active: true,
      closed: false,
      acceptingOrders: true,
      sportsMarketType: 'moneyline',
      gameStartTime: input.startDate ?? PAST,
      endDateIso: FUTURE,
      eventMetadata: { pandascoreMatchId: 4242 },
    }],
  };
}

function installFetch(events: unknown[]) {
  let booksCalls = 0;
  const fetchMock = vi.fn(async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    if (url.includes('/events')) {
      const offset = new URL(url).searchParams.get('offset');
      return new Response(JSON.stringify(offset === '0' ? events : []), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/books')) {
      booksCalls += 1;
      const requested = JSON.parse(String(init?.body ?? '[]')) as Array<{ token_id: string }>;
      const books = requested.map(({ token_id }) => ({
        market: 'gamma-market-1',
        asset_id: token_id,
        timestamp: String(NOW.getTime()),
        bids: [{ price: '0.20', size: '500' }],
        asks: [
          { price: '0.40', size: '100' },
          { price: '0.41', size: '200' },
        ],
      }));
      return new Response(JSON.stringify(books), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, booksCalls: () => booksCalls };
}

function seed(input: {
  gameId: string;
  kind?: CanonicalEventKind;
  status?: CanonicalEventStatus;
  statusSource?: string | null;
  statusUpdatedAt?: string | null;
  scheduledStartAt?: string | null;
}): string {
  const id = `polymarket:${input.gameId}`;
  upsertCanonicalEvent({
    id,
    sport: 'esports',
    kind: input.kind ?? 'match',
    title: 'Alpha vs Beta',
    league: 'Test League',
    scheduledStartAt: input.scheduledStartAt ?? PAST,
    status: input.status ?? 'running',
    statusSource: input.statusSource === undefined
      ? 'polymarket-sports-ws' : input.statusSource,
    statusUpdatedAt: input.statusUpdatedAt === undefined
      ? NOW.toISOString() : input.statusUpdatedAt,
    createdAt: '2026-11-05T10:00:00.000Z',
    updatedAt: '2026-11-05T10:00:00.000Z',
  }, db, NOW);
  upsertCanonicalEventRef({
    canonicalEventId: id,
    provider: 'polymarket',
    externalEventId: input.gameId,
  }, db, NOW);
  return id;
}

function reader(options: { enabled?: boolean; maxAgeMs?: number } = {}) {
  return new PolymarketLiveStatusReader({
    db,
    enabled: options.enabled ?? true,
    maxAgeMs: options.maxAgeMs ?? MAX_AGE_MS,
    cacheMs: 0,
  });
}

describe('Polymarket adapter live status gating', () => {
  it('does not include a future fixture even when its provider status says running', async () => {
    seed({
      gameId: 'game-future',
      status: 'running',
      scheduledStartAt: FUTURE,
      statusUpdatedAt: NOW.toISOString(),
    });
    const http = installFetch([gammaFixture({
      gameId: 'game-future',
      startDate: FUTURE,
    })]);

    const quotes = await new PolymarketAdapter({
      liveStatusGating: true,
      liveStatusGate: reader(),
    }).fetchQuotes(NOW, 'live');

    expect(quotes).toEqual([]);
    expect(http.booksCalls()).toBe(0);
  });

  it('includes a delayed match with a past start and fresh provider status running', async () => {
    seed({
      gameId: 'game-delayed',
      status: 'running',
      scheduledStartAt: PAST,
      statusUpdatedAt: NOW.toISOString(),
    });
    installFetch([gammaFixture({ gameId: 'game-delayed', startDate: PAST })]);

    const quotes = await new PolymarketAdapter({
      liveStatusGating: true,
      liveStatusGate: reader(),
    }).fetchQuotes(NOW, 'live');

    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => quote.metadata?.isLive === true)).toBe(true);
  });

  it('excludes finished, canceled, postponed, paused and outright events', async () => {
    const cases: Array<{
      gameId: string;
      status: CanonicalEventStatus;
      kind?: CanonicalEventKind;
    }> = [
      { gameId: 'game-finished', status: 'finished' },
      { gameId: 'game-canceled', status: 'canceled' },
      { gameId: 'game-postponed', status: 'postponed' },
      { gameId: 'game-paused', status: 'paused' },
      { gameId: 'game-outright', status: 'running', kind: 'outright' },
    ];
    for (const entry of cases) {
      seed({
        gameId: entry.gameId,
        kind: entry.kind,
        status: entry.status,
        statusUpdatedAt: NOW.toISOString(),
      });
    }
    installFetch(cases.map((entry, index) => gammaFixture({
      id: `gamma-${entry.gameId}`,
      gameId: entry.gameId,
      marketId: `gamma-market-${index}`,
      tokenA: `token-a-${index}`,
      tokenB: `token-b-${index}`,
    })));

    const quotes = await new PolymarketAdapter({
      liveStatusGating: true,
      liveStatusGate: reader(),
    }).fetchQuotes(NOW, 'live');

    expect(quotes).toEqual([]);
  });

  it('returns no quotes for stale or unknown status rows and for a disabled registry', async () => {
    seed({
      gameId: 'game-stale',
      status: 'running',
      statusUpdatedAt: '2026-11-05T10:00:00.000Z',
    });

    installFetch([gammaFixture({ gameId: 'game-stale' })]);
    const stale = await new PolymarketAdapter({
      liveStatusGating: true,
      liveStatusGate: reader(),
    }).fetchQuotes(NOW, 'live');
    expect(stale).toEqual([]);

    installFetch([gammaFixture({
      id: 'gamma-unknown',
      gameId: 'game-unknown',
      marketId: 'gamma-market-unknown',
      tokenA: 'token-unknown-a',
      tokenB: 'token-unknown-b',
    })]);
    const unknown = await new PolymarketAdapter({
      liveStatusGating: true,
      liveStatusGate: reader(),
    }).fetchQuotes(NOW, 'live');
    expect(unknown).toEqual([]);

    installFetch([gammaFixture({
      id: 'gamma-disabled',
      gameId: 'game-disabled',
      marketId: 'gamma-market-disabled',
      tokenA: 'token-disabled-a',
      tokenB: 'token-disabled-b',
    })]);
    const disabled = await new PolymarketAdapter({
      liveStatusGating: true,
      liveStatusGate: reader({ enabled: false }),
    }).fetchQuotes(NOW, 'live');
    expect(disabled).toEqual([]);
  });

  it('keeps the old schedule-based behavior when EVENT_STATUS_LIVE_GATING is off', async () => {
    // No canonical rows at all. The old path must still quote a started match.
    const http = installFetch([
      gammaFixture({ id: 'gamma-old-past', gameId: 'game-old-past', startDate: PAST }),
      gammaFixture({
        id: 'gamma-old-future',
        gameId: 'game-old-future',
        startDate: FUTURE,
        marketId: 'gamma-market-future',
        tokenA: 'token-future-a',
        tokenB: 'token-future-b',
      }),
    ]);

    const quotes = await new PolymarketAdapter({
      liveStatusGating: false,
      liveStatusGate: reader(),
    }).fetchQuotes(NOW, 'live');

    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => quote.externalEventId === 'gamma-old-past')).toBe(true);
    expect(http.booksCalls()).toBe(1);
  });
});
