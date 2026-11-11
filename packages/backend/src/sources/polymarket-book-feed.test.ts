import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PolymarketBookFeed,
  type BookWebSocketLike,
  type CachedClobBook,
} from './polymarket-book-feed.js';

const NOW = new Date('2026-11-05T12:00:00.000Z');

class FakeSocket implements BookWebSocketLike {
  readyState = 0;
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

  open(): void {
    this.readyState = 1;
    this.emit('open', {});
  }

  message(data: unknown): void {
    this.emit('message', { data });
  }
}

function fixture() {
  const sockets: FakeSocket[] = [];
  const books: CachedClobBook[] = [];
  const feed = new PolymarketBookFeed({
    url: 'wss://example.invalid/ws/market',
    now: () => NOW,
    random: () => 0.5,
    reconnectBaseMs: 100,
    reconnectMaxMs: 100,
    pingIntervalMs: 10_000,
    pingTimeoutMs: 30_000,
    webSocketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    onBook: (book) => books.push(book),
  });
  return { feed, sockets, books };
}

function bookMessage(
  assetId: string,
  overrides: { bids?: Array<{ price: string; size: string }>; asks?: Array<{ price: string; size: string }> } = {},
): string {
  return JSON.stringify({
    event_type: 'book',
    market: 'market-1',
    asset_id: assetId,
    timestamp: String(NOW.getTime()),
    bids: overrides.bids ?? [
      { price: '0.40', size: '100' },
      { price: '0.39', size: '50' },
    ],
    asks: overrides.asks ?? [
      { price: '0.52', size: '30' },
      { price: '0.53', size: '70' },
      { price: '0.55', size: '200' },
    ],
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Polymarket CLOB book feed', () => {
  it('applies an initial full book and price_change deltas without truncating levels', () => {
    const { feed, sockets, books } = fixture();
    feed.setAssets(['token-a', 'token-b']);
    feed.start();
    const socket = sockets[0]!;
    socket.open();

    const subscription = JSON.parse(socket.sent[0]!) as {
      assets_ids: string[];
      type: string;
    };
    expect(subscription).toEqual({ assets_ids: ['token-a', 'token-b'], type: 'market' });

    socket.message(JSON.stringify([
      JSON.parse(bookMessage('token-a')),
      JSON.parse(bookMessage('token-b', {
        bids: [{ price: '0.47', size: '10' }],
        asks: [{ price: '0.51', size: '5' }],
      })),
    ]));

    expect(books).toHaveLength(2);
    const initial = feed.getFreshBook('token-a')!;
    expect(initial.source).toBe('ws');
    expect(initial.timestamp).toBe(String(NOW.getTime()));
    expect(initial.bids).toEqual([
      { price: '0.40', size: '100' },
      { price: '0.39', size: '50' },
    ]);
    expect(initial.asks).toHaveLength(3);

    socket.message(JSON.stringify({
      event_type: 'price_change',
      market: 'market-1',
      timestamp: String(NOW.getTime() + 1_000),
      price_changes: [
        { asset_id: 'token-a', price: '0.52', size: '0', side: 'SELL' },
        { asset_id: 'token-a', price: '0.51', size: '25', side: 'SELL' },
        { asset_id: 'token-a', price: '0.40', size: '0', side: 'BUY' },
        { asset_id: 'token-a', price: '0.41', size: '75', side: 'BUY' },
      ],
    }));

    const changed = feed.getFreshBook('token-a')!;
    expect(changed.asks).toEqual([
      { price: '0.53', size: '70' },
      { price: '0.55', size: '200' },
      { price: '0.51', size: '25' },
    ]);
    expect(changed.bids).toEqual([
      { price: '0.39', size: '50' },
      { price: '0.41', size: '75' },
    ]);

    const health = feed.healthSnapshot();
    expect(health).toMatchObject({
      enabled: true,
      state: 'connected',
      connected: true,
      subscribedAssets: 2,
      cachedBooks: 2,
      freshBooks: 2,
      booksReceived: 2,
      priceChangesApplied: 4,
      priceChangesIgnored: 0,
    });
    feed.stop();
  });

  it('ignores deltas that have no full snapshot instead of inventing a book', () => {
    const { feed, sockets } = fixture();
    feed.setAssets(['token-a']);
    feed.start();
    sockets[0]!.open();

    sockets[0]!.message(JSON.stringify({
      event_type: 'price_change',
      asset_id: 'token-a',
      timestamp: String(NOW.getTime()),
      price_changes: [
        { asset_id: 'token-a', price: '0.42', size: '100', side: 'SELL' },
      ],
    }));

    expect(feed.getFreshBook('token-a')).toBeNull();
    expect(feed.healthSnapshot().cachedBooks).toBe(0);
    expect(feed.healthSnapshot().priceChangesIgnored).toBe(1);
    feed.stop();
  });

  it('answers PING with PONG, reconnects with backoff and rebuilds from a new book', () => {
    vi.useFakeTimers();
    const { feed, sockets } = fixture();
    feed.setAssets(['token-a']);
    feed.start();
    const first = sockets[0]!;
    first.open();

    vi.advanceTimersByTime(10_000);
    expect(first.sent).toContain('PING');
    expect(feed.healthSnapshot().pingsSent).toBe(1);

    first.message('PONG');
    expect(feed.healthSnapshot().lastPongAt).toBe(NOW.toISOString());

    first.message(bookMessage('token-a'));
    expect(feed.getFreshBook('token-a')).not.toBeNull();

    first.message('PING');
    expect(first.sent).toContain('PONG');

    first.close();
    expect(feed.healthSnapshot().state).toBe('reconnecting');
    expect(feed.healthSnapshot().connected).toBe(false);
    expect(feed.getFreshBook('token-a')).toBeNull();

    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    const second = sockets[1]!;
    second.open();
    expect(JSON.parse(second.sent[0]!)).toEqual({
      assets_ids: ['token-a'],
      type: 'market',
    });

    // No replay: the old book is still cached but cannot be used until a new
    // snapshot arrives, and a delta must not be applied to it.
    second.message(JSON.stringify({
      event_type: 'price_change',
      asset_id: 'token-a',
      price_changes: [
        { asset_id: 'token-a', price: '0.10', size: '999', side: 'SELL' },
      ],
    }));
    expect(feed.getFreshBook('token-a')).toBeNull();
    expect(feed.healthSnapshot().priceChangesIgnored).toBe(1);

    second.message(bookMessage('token-a', {
      asks: [{ price: '0.60', size: '10' }],
    }));
    expect(feed.getFreshBook('token-a')!.asks).toEqual([{ price: '0.60', size: '10' }]);
    expect(feed.healthSnapshot().reconnects).toBe(1);

    feed.stop();
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(2);
  });

  it('replaces the subscription when the wanted token set changes', () => {
    const { feed, sockets } = fixture();
    feed.setAssets(['token-b', 'token-a']);
    feed.start();
    const socket = sockets[0]!;
    socket.open();

    const messages = (): unknown[] => socket.sent.map((sent) => JSON.parse(sent));
    expect(messages()[0]).toEqual({ assets_ids: ['token-a', 'token-b'], type: 'market' });

    socket.message(bookMessage('token-a'));
    socket.message(bookMessage('token-b'));
    expect(feed.healthSnapshot().cachedBooks).toBe(2);

    // No change: no second subscription message.
    feed.setAssets(['token-b', 'token-a']);
    expect(messages()).toHaveLength(1);

    feed.setAssets(['token-b']);
    expect(messages()[1]).toEqual({ assets_ids: ['token-b'], type: 'market' });
    expect(feed.getFreshBook('token-a')).toBeNull();
    expect(feed.healthSnapshot().cachedBooks).toBe(1);

    feed.setAssets(['token-b', 'token-c']);
    expect(messages()[2]).toEqual({ assets_ids: ['token-b', 'token-c'], type: 'market' });
    expect(feed.healthSnapshot().subscribedAssets).toBe(2);
    // token-c has no snapshot yet.
    expect(feed.getFreshBook('token-c')).toBeNull();
    feed.stop();
  });

  it('recycles a silent socket after the PONG timeout and reconnects', () => {
    vi.useFakeTimers();
    const { feed, sockets } = fixture();
    feed.setAssets(['token-a']);
    feed.start();
    const socket = sockets[0]!;
    socket.open();

    vi.advanceTimersByTime(30_000);
    expect(feed.healthSnapshot().state).toBe('reconnecting');
    expect(feed.healthSnapshot().lastError).toMatch(/No PONG or book frame/);
    expect(feed.healthSnapshot().reconnects).toBe(1);

    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    feed.stop();
  });
});
