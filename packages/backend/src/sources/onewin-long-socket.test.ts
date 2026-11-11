import { describe, expect, it } from 'vitest';
import type { OneWinGroup, OneWinMatch } from './onewin.js';
import {
  OneWinLongSession,
  OneWinLongSocket,
  oneWinLongSocketEnabled,
  type OneWinSocketLike,
} from './onewin-long-socket.js';

const T0 = new Date('2026-11-05T12:00:00.000Z');
const at = (offsetMs: number): Date => new Date(T0.getTime() + offsetMs);

const MATCH: OneWinMatch = {
  id: 9101,
  slug: 'alpha-vs-beta',
  startAt: Math.floor(T0.getTime() / 1000) - 3600,
  service: 'LIVE',
  homeTeam: { name: 'Alpha' },
  awayTeam: { name: 'Beta' },
  sport: { slug: 'cs2' },
  tournament: { slug: 'test-cup' },
};

const MATCH_2: OneWinMatch = {
  ...MATCH,
  id: 9102,
  slug: 'gamma-vs-delta',
  homeTeam: { name: 'Gamma' },
  awayTeam: { name: 'Delta' },
};

function winnerGroup(overrides: Partial<OneWinGroup> = {}): OneWinGroup {
  return {
    id: '53278',
    name: 'Winner',
    isBase: true,
    oddsList: [
      { id: 'odd-home', cf: 1.5, outcome: '1', name: 'Alpha', status: 1 },
      { id: 'odd-away', cf: 2.5, outcome: '2', name: 'Beta', status: 1 },
    ],
    ...overrides,
  };
}

function mapWinnerGroup(): OneWinGroup {
  return {
    id: '53279',
    name: 'Map 1. Winner ',
    isBase: true,
    oddsList: [
      { id: 'map-odd-home', cf: 1.5, outcome: '1', name: 'Alpha', status: 1 },
      { id: 'map-odd-away', cf: 2.5, outcome: '2', name: 'Beta', status: 1 },
    ],
  };
}

function frameRaw(matchId: number, oddsGroups: OneWinGroup[]): string {
  return '42' + JSON.stringify(['u', { data: { matchId, oddsGroups } }]);
}

describe('1win long-lived session lifecycle', () => {
  it('answers Engine.IO pings and sends the subscription on namespace open', () => {
    const session = new OneWinLongSession([MATCH]);
    session.connectionOpened();
    expect(session.handleRawMessage('2')).toEqual({ kind: 'pong', payload: '3' });
    expect(session.handleRawMessage('2probe')).toEqual({ kind: 'pong', payload: '3probe' });
    expect(session.handleRawMessage('40')).toEqual({ kind: 'subscribe', matchIds: [MATCH.id] });
  });

  it('merges snapshot then label-less delta through the raw protocol frames', () => {
    const session = new OneWinLongSession([MATCH]);
    session.connectionOpened();
    expect(session.handleRawMessage(frameRaw(MATCH.id!, [winnerGroup()]), T0))
      .toMatchObject({ kind: 'frame', snapshot: true });
    const first = session.quotes(T0, { live: true });
    expect(first.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(first.map((quote) => quote.rawValue)).toEqual([1.5, 2.5]);

    const delta = frameRaw(MATCH.id!, [{
      id: '53278',
      oddsList: [
        { id: 'odd-home', cf: 1.8 },
        { id: 'odd-away', cf: 2.2 },
      ],
    }]);
    expect(session.handleRawMessage(delta, at(500)))
      .toMatchObject({ kind: 'frame', snapshot: false });
    const merged = session.quotes(at(500), { live: true });
    expect(merged.map((quote) => quote.rawValue)).toEqual([1.8, 2.2]);
    expect(merged.map((quote) => quote.sourceUpdatedAt))
      .toEqual([at(500).toISOString(), at(500).toISOString()]);
  });

  it('never falls back to Map N. Winner in the long path', () => {
    const session = new OneWinLongSession([MATCH]);
    session.connectionOpened();
    session.handleRawMessage(frameRaw(MATCH.id!, [mapWinnerGroup()]), T0);
    expect(session.quotes(T0, { live: true })).toEqual([]);
    expect(session.statsSnapshot().snapshots).toBe(1);
  });

  it('suppresses quotes across reconnect until the first fresh snapshot', () => {
    const session = new OneWinLongSession([MATCH]);
    session.connectionOpened();
    session.handleRawMessage(frameRaw(MATCH.id!, [winnerGroup()]), T0);
    expect(session.quotes(T0, { live: true })).toHaveLength(2);

    session.connectionClosed();
    expect(session.quotes(T0, { live: true })).toEqual([]);

    session.connectionOpened();
    expect(session.quotes(T0, { live: true })).toEqual([]);

    // A delta before the post-reconnect snapshot must not revive old prices.
    session.handleRawMessage(frameRaw(MATCH.id!, [{
      id: '53278',
      oddsList: [{ id: 'odd-home', cf: 1.2 }],
    }]), at(1000));
    expect(session.quotes(at(1000), { live: true })).toEqual([]);
    expect(session.statsSnapshot().ignoredDeltas).toBe(1);

    session.handleRawMessage(
      frameRaw(MATCH.id!, [winnerGroup({
        oddsList: [
          { id: 'odd-home', cf: 1.9, outcome: '1', name: 'Alpha', status: 1 },
          { id: 'odd-away', cf: 2.1, outcome: '2', name: 'Beta', status: 1 },
        ],
      })]),
      at(1200),
    );
    expect(session.quotes(at(1200), { live: true })).toHaveLength(2);
  });

  it('updates the catalogue without losing connection readiness', () => {
    const session = new OneWinLongSession([MATCH]);
    session.connectionOpened();
    session.handleRawMessage(frameRaw(MATCH.id!, [winnerGroup()]), T0);
    expect(session.quotes(T0, { live: true })).toHaveLength(2);

    expect(session.setMatches([MATCH, MATCH_2])).toBe(true);
    expect(session.activeMatchIds).toEqual([MATCH.id, MATCH_2.id]);
    // The existing match remains ready; the new one waits for its snapshot.
    expect(session.readyMatchCount()).toBe(1);
    expect(session.quotes(T0, { live: true })).toHaveLength(2);
    expect(session.setMatches([MATCH, MATCH_2])).toBe(false);
  });

  it('defaults the long-socket flag off and accepts explicit opt-in', () => {
    expect(oneWinLongSocketEnabled({})).toBe(false);
    expect(oneWinLongSocketEnabled({ SCRAPE_LIVE_1WIN_LONG_SOCKET: 'false' })).toBe(false);
    expect(oneWinLongSocketEnabled({ SCRAPE_LIVE_1WIN_LONG_SOCKET: '0' })).toBe(false);
    expect(oneWinLongSocketEnabled({ SCRAPE_LIVE_1WIN_LONG_SOCKET: 'true' })).toBe(true);
    expect(oneWinLongSocketEnabled({ SCRAPE_LIVE_1WIN_LONG_SOCKET: ' TRUE ' })).toBe(true);
  });
});

class FakeSocket implements OneWinSocketLike {
  readonly sent: string[] = [];
  readonly closed: boolean[] = [];
  private listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed.push(true);
  }

  emit(type: string, event: { data?: unknown } = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  findSubscribe(): unknown[] | null {
    const packet = this.sent.find((entry) => entry.startsWith('42') && entry.includes('subscribe-match-odds'));
    return packet ? JSON.parse(packet.slice(2)) as unknown[] : null;
  }
}

describe('1win long-lived socket transport', () => {
  it('reconnects, resubscribes and suppresses quotes until a new snapshot', async () => {
    const sockets: FakeSocket[] = [];
    const transport = new OneWinLongSocket([MATCH], {
      socketFactory: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      reconnectDelayMs: 250,
      heartbeatTimeoutMs: 60_000,
    });

    try {
      transport.start();
      expect(sockets).toHaveLength(1);
      sockets[0]!.emit('open');
      expect(sockets[0]!.sent).toContain('40');

      sockets[0]!.emit('message', { data: '40' });
      expect(sockets[0]!.findSubscribe()).not.toBeNull();

      sockets[0]!.emit('message', { data: '2' });
      expect(sockets[0]!.sent).toContain('3');

      sockets[0]!.emit('message', { data: frameRaw(MATCH.id!, [winnerGroup()]) });
      expect(transport.quotes(T0, { live: true })).toHaveLength(2);

      sockets[0]!.emit('close');
      expect(transport.quotes(T0, { live: true })).toEqual([]);

      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(sockets.length).toBeGreaterThanOrEqual(2);
      const second = sockets[sockets.length - 1]!;
      second.emit('open');
      expect(second.sent).toContain('40');
      second.emit('message', { data: '40' });
      expect(second.findSubscribe()).not.toBeNull();

      // Delta before the post-reconnect snapshot must not emit.
      second.emit('message', { data: frameRaw(MATCH.id!, [{
        id: '53278',
        oddsList: [{ id: 'odd-home', cf: 1.2 }],
      }]) });
      expect(transport.quotes(at(500), { live: true })).toEqual([]);

      second.emit('message', { data: frameRaw(MATCH.id!, [winnerGroup()]) });
      expect(transport.quotes(at(600), { live: true })).toHaveLength(2);
      expect(transport.stats().reconnects).toBe(1);
    } finally {
      transport.stop();
    }
  });
});
