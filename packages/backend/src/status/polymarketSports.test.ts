import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../db/index.js';
import { findCanonicalEventByRef, getCanonicalEvent, listCanonicalEventRefs } from './canonicalRegistry.js';
import { isCanonicalEventLive } from './eventStatus.js';
import {
  mapGammaEvent,
  syncGammaCatalog,
  type GammaCatalogEvent,
} from './gammaCatalog.js';
import { buildLiveStatus, type LiveStatusProvider } from './liveStatus.js';
import { applyPolymarketSportsFrames } from './polymarketSportsApply.js';
import {
  mapPolymarketSportsStatus,
  parsePolymarketSportsMessage,
  type PolymarketSportsFrame,
} from './polymarketSports.js';
import {
  PolymarketSportsWsClient,
  type SportsWebSocketLike,
} from './polymarketSportsWs.js';

const NOW = new Date('2026-11-05T12:00:00.000Z');
const PAST = '2026-11-05T11:00:00.000Z';
const FUTURE = '2026-11-05T13:00:00.000Z';

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  runMigrations(db);
});

afterEach(() => {
  db.close();
  vi.useRealTimers();
});

function gammaFixture(overrides: Partial<GammaCatalogEvent> = {}): GammaCatalogEvent {
  return {
    id: 'gamma-event-1',
    gameId: 'game-1',
    slug: 'alpha-vs-beta',
    title: 'Alpha vs Beta',
    startDate: FUTURE,
    sport: { sport: 'lol', name: 'LEC', tags: '64' },
    teams: [
      { name: 'Alpha', ordering: 'home' },
      { name: 'Beta', ordering: 'away' },
    ],
    markets: [{ id: 'gamma-market-1' }],
    eventMetadata: { pandascoreMatchId: 4242 },
    ...overrides,
  };
}

function frame(overrides: Partial<PolymarketSportsFrame> = {}): PolymarketSportsFrame {
  return {
    gameId: 'game-1',
    leagueAbbreviation: null,
    homeTeam: 'Alpha',
    awayTeam: 'Beta',
    status: 'running',
    score: '1-0',
    period: '2',
    live: true,
    ended: false,
    raw: {},
    ...overrides,
  };
}

const wsProvider: LiveStatusProvider = {
  id: 'polymarket-sports-ws',
  displayName: 'Polymarket Sports WS',
  configured: true,
  status: 'connected',
  reason: 'Sports WebSocket connected',
  lastSuccessAt: NOW.toISOString(),
  lastError: null,
};

class FakeSocket implements SportsWebSocketLike {
  readyState = 1;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close', {});
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  message(data: unknown): void {
    this.emit('message', { data });
  }
}

describe('Polymarket sports frame parsing and status mapping', () => {
  it('parses game frames, batches and PING/PONG heartbeats', () => {
    const single = parsePolymarketSportsMessage(JSON.stringify({
      gameId: 123,
      status: 'live',
      live: true,
      ended: false,
    }));
    expect(single.kind).toBe('update');
    if (single.kind !== 'update') throw new Error('expected update');
    expect(single.frames[0]?.gameId).toBe('123');

    const batch = parsePolymarketSportsMessage(JSON.stringify([
      { gameId: 'g1', status: 'live' },
      { gameId: 'g2', status: 'ended' },
      { status: 'no-id' },
    ]));
    expect(batch.kind).toBe('update');
    if (batch.kind !== 'update') throw new Error('expected update');
    expect(batch.frames).toHaveLength(2);

    expect(parsePolymarketSportsMessage('PING').kind).toBe('ping');
    expect(parsePolymarketSportsMessage(JSON.stringify({ type: 'ping' })).kind).toBe('ping');
    expect(parsePolymarketSportsMessage('PONG').kind).toBe('pong');
    expect(parsePolymarketSportsMessage('not-json').kind).toBe('ignore');
  });

  it('maps provider words conservatively and never uses the clock', () => {
    expect(mapPolymarketSportsStatus({ status: 'live', live: true, ended: false })).toBe('running');
    expect(mapPolymarketSportsStatus({ status: 'running', live: null, ended: null })).toBe('running');
    expect(mapPolymarketSportsStatus({ status: 'finished', live: false, ended: true })).toBe('finished');
    expect(mapPolymarketSportsStatus({ status: null, live: false, ended: true })).toBe('finished');
    expect(mapPolymarketSportsStatus({ status: 'canceled', live: true, ended: true })).toBe('canceled');
    expect(mapPolymarketSportsStatus({ status: 'postponed', live: false, ended: false })).toBe('postponed');
    expect(mapPolymarketSportsStatus({ status: 'delayed', live: null, ended: null })).toBe('postponed');
    expect(mapPolymarketSportsStatus({ status: 'paused', live: true, ended: false })).toBe('paused');
    expect(mapPolymarketSportsStatus({ status: 'scheduled', live: false, ended: false })).toBe('scheduled');
    expect(mapPolymarketSportsStatus({ status: 'strange', live: null, ended: null })).toBeNull();
  });
});

describe('Gamma catalogue mapping by gameId', () => {
  it('classifies fixtures, futures and outrights without inferring status', () => {
    const fixture = mapGammaEvent(gammaFixture());
    expect(fixture?.kind).toBe('match');
    expect(fixture?.externalEventId).toBe('game-1');
    expect(fixture?.event.status).toBeUndefined();
    expect(fixture?.event.scheduledStartAt).toBe(FUTURE);
    expect(fixture?.pandascoreMatchId).toBe('4242');

    const future = mapGammaEvent({
      id: 'gamma-future',
      title: 'LoL World Championship Winner',
      sport: { tags: '64' },
    });
    expect(future?.kind).toBe('future');
    expect(future?.externalEventId).toBe('gamma-future');

    const outright = mapGammaEvent({
      id: 'gamma-outright',
      title: 'Alpha vs Beta - Player Props',
      sport: { tags: '64' },
    });
    expect(outright?.kind).toBe('outright');

    // Two teams without a gameId are not a match: the reliable join key is absent.
    const noGameId = mapGammaEvent(gammaFixture({ id: 'gamma-no-game', gameId: undefined }));
    expect(noGameId?.kind).not.toBe('match');
  });

  it('upserts refs for gameId, markets and PandaScore', () => {
    const result = syncGammaCatalog([gammaFixture()], db, NOW);
    expect(result.matches).toBe(1);
    expect(result.pandascoreRefs).toBe(1);

    const stored = findCanonicalEventByRef('polymarket', 'game-1', null, db);
    expect(stored?.sport).toBe('esports');
    expect(stored?.status).toBe('scheduled');
    expect(stored?.kind).toBe('match');
    const refs = listCanonicalEventRefs(db, stored?.id);
    expect(refs).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'polymarket', externalEventId: 'game-1', externalMarketId: null }),
      expect.objectContaining({ provider: 'polymarket', externalEventId: 'game-1', externalMarketId: 'gamma-market-1' }),
      expect.objectContaining({ provider: 'pandascore', externalEventId: '4242' }),
    ]));
  });
});

describe('sports status into the canonical registry', () => {
  it('does not mark a future running fixture live', () => {
    syncGammaCatalog([gammaFixture()], db, NOW);
    const applied = applyPolymarketSportsFrames([frame()], db, NOW);
    expect(applied.updated).toBe(1);

    const stored = findCanonicalEventByRef('polymarket', 'game-1', null, db)!;
    expect(stored.status).toBe('running');
    expect(stored.statusSource).toBe('polymarket-sports-ws');
    expect(stored.statusUpdatedAt).toBe(NOW.toISOString());
    expect(isCanonicalEventLive(stored, NOW)).toBe(false);
  });

  it('marks a delayed provider-running match live', () => {
    syncGammaCatalog([gammaFixture({
      id: 'gamma-delayed',
      gameId: 'game-delayed',
      startDate: PAST,
    })], db, NOW);
    applyPolymarketSportsFrames([frame({
      gameId: 'game-delayed',
      status: 'running',
      live: true,
    })], db, NOW);

    const stored = findCanonicalEventByRef('polymarket', 'game-delayed', null, db)!;
    expect(stored.statusUpdatedAt).toMatch(/Z$/);
    expect(isCanonicalEventLive(stored, NOW)).toBe(true);
  });

  it('never marks finished, canceled or outright events live', () => {
    syncGammaCatalog([
      gammaFixture({ id: 'gamma-finish', gameId: 'game-finish', startDate: PAST }),
      gammaFixture({ id: 'gamma-cancel', gameId: 'game-cancel', startDate: PAST }),
      { id: 'gamma-outright', title: 'LoL World Championship Winner', sport: { tags: '64' } },
    ], db, NOW);

    applyPolymarketSportsFrames([
      frame({ gameId: 'game-finish', status: 'finished', ended: true, live: false }),
      frame({ gameId: 'game-cancel', status: 'canceled', ended: true, live: false }),
      frame({ gameId: 'gamma-outright', status: 'running', live: true }),
    ], db, NOW);

    expect(isCanonicalEventLive(findCanonicalEventByRef('polymarket', 'game-finish', null, db)!, NOW))
      .toBe(false);
    expect(isCanonicalEventLive(findCanonicalEventByRef('polymarket', 'game-cancel', null, db)!, NOW))
      .toBe(false);
    expect(getCanonicalEvent('polymarket:gamma-outright', db)?.kind).toBe('future');
    expect(isCanonicalEventLive(getCanonicalEvent('polymarket:gamma-outright', db)!, NOW))
      .toBe(false);
  });

  it('returns no_live for a future running fixture and live for a provider-backed past fixture', () => {
    syncGammaCatalog([
      gammaFixture({ id: 'gamma-future-live', gameId: 'game-future-live', startDate: FUTURE }),
      gammaFixture({ id: 'gamma-past-live', gameId: 'game-past-live', startDate: PAST }),
    ], db, NOW);
    applyPolymarketSportsFrames([
      frame({ gameId: 'game-future-live', status: 'running' }),
      frame({ gameId: 'game-past-live', status: 'running' }),
    ], db, NOW);

    const events = [
      findCanonicalEventByRef('polymarket', 'game-future-live', null, db)!,
      findCanonicalEventByRef('polymarket', 'game-past-live', null, db)!,
    ];
    const refs = listCanonicalEventRefs(db);
    const noLive = buildLiveStatus({
      enabled: true,
      now: NOW,
      events: [events[0]!],
      refs: refs.filter((ref) => ref.canonicalEventId === events[0]!.id),
      providers: [wsProvider],
    });
    expect(noLive.status).toBe('no_live');
    expect(noLive.liveMatchEventCount).toBe(0);
    expect(noLive.noLiveMatchMarkets[0]?.reason).toMatch(/scheduled start is still in the future/i);

    const live = buildLiveStatus({
      enabled: true,
      now: NOW,
      events: [events[1]!],
      refs: refs.filter((ref) => ref.canonicalEventId === events[1]!.id),
      providers: [wsProvider],
    });
    expect(live.status).toBe('live');
    expect(live.liveMatchEventCount).toBe(1);
    expect(live.liveMatchMarketCount).toBe(1);
    expect(live.liveEvents[0]?.statusSource).toBe('polymarket-sports-ws');
  });
});

describe('Polymarket sports WebSocket client', () => {
  it('answers PING with PONG and reconnects after close', () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const client = new PolymarketSportsWsClient({
      url: 'wss://example.invalid/ws',
      onFrames: () => undefined,
      webSocketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      reconnectBaseMs: 100,
      reconnectMaxMs: 100,
      pingTimeoutMs: 10_000,
      now: () => NOW,
      random: () => 0.5,
    });

    client.start();
    expect(sockets).toHaveLength(1);
    sockets[0]!.emit('open', {});

    sockets[0]!.message('PING');
    sockets[0]!.message(JSON.stringify({ type: 'PING' }));
    expect(sockets[0]!.sent).toEqual(['PONG', 'PONG']);
    expect(client.status()).toMatchObject({
      state: 'connected',
      connected: true,
      lastPingAt: NOW.toISOString(),
      lastPongAt: NOW.toISOString(),
    });

    sockets[0]!.close();
    expect(client.status().state).toBe('reconnecting');
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);

    client.stop();
    expect(client.status().state).toBe('stopped');
  });

  it('delivers parsed frames and tracks the last message in UTC', () => {
    vi.useFakeTimers();
    const received: PolymarketSportsFrame[] = [];
    const sockets: FakeSocket[] = [];
    const client = new PolymarketSportsWsClient({
      url: 'wss://example.invalid/ws',
      onFrames: (frames) => received.push(...frames),
      webSocketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      pingTimeoutMs: 10_000,
      now: () => NOW,
    });

    client.start();
    sockets[0]!.emit('open', {});
    sockets[0]!.message(JSON.stringify({ gameId: 'g1', status: 'live', live: true }));

    expect(received[0]?.gameId).toBe('g1');
    expect(client.status().lastMessageAt).toBe(NOW.toISOString());
    expect(client.status().framesReceived).toBe(1);
    client.stop();
  });
});
