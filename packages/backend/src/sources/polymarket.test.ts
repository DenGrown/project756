import { afterEach, describe, expect, it, vi } from 'vitest';
import { PolymarketAdapter } from './polymarket.js';
import {
  PolymarketBookFeed,
  type BookWebSocketLike,
  type ClobBook,
} from './polymarket-book-feed.js';

const NOW = new Date('2026-11-05T12:00:00.000Z');
const TOKEN_A = 'token-alpha';
const TOKEN_B = 'token-beta';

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

function gammaEvent() {
  return {
    id: 'gamma-event-1',
    slug: 'alpha-vs-beta',
    title: 'Alpha vs Beta',
    startDate: '2026-11-05T11:00:00.000Z',
    endDate: '2026-11-05T13:00:00.000Z',
    sport: { sport: 'cs2', name: 'ESL', tags: '64' },
    teams: [
      { name: 'Alpha', ordering: 'home' },
      { name: 'Beta', ordering: 'away' },
    ],
    markets: [{
      id: 'gamma-market-1',
      question: 'Will Alpha win?',
      conditionId: 'condition-1',
      slug: 'alpha-vs-beta',
      outcomes: '["Alpha","Beta"]',
      outcomePrices: '["0.5","0.5"]',
      clobTokenIds: `["${TOKEN_A}","${TOKEN_B}"]`,
      volume24hr: 5_000,
      active: true,
      closed: false,
      acceptingOrders: true,
      sportsMarketType: 'moneyline',
      gameStartTime: '2026-11-05T11:00:00.000Z',
      endDateIso: '2026-11-05T13:00:00.000Z',
      eventMetadata: { pandascoreMatchId: 4242 },
    }],
  };
}

function ladder(count: number): Array<{ price: string; size: string }> {
  return Array.from({ length: count }, (_, index) => ({
    price: (0.30 + index * 0.01).toFixed(2),
    size: String(100 + index),
  }));
}

function clobBook(assetId: string, asks = ladder(30)): ClobBook {
  return {
    market: 'gamma-market-1',
    asset_id: assetId,
    timestamp: String(NOW.getTime()),
    bids: [
      { price: '0.20', size: '500' },
      { price: '0.19', size: '600' },
    ],
    asks,
  };
}

interface FetchMock {
  fetch: ReturnType<typeof vi.fn>;
  setBooks: (books: ClobBook[] | (() => ClobBook[])) => void;
  setBooksStatus: (status: number) => void;
  booksCalls: () => number;
}

function installFetch(): FetchMock {
  let bookProvider: () => ClobBook[] = () => [];
  let booksStatus = 200;
  let booksCalls = 0;

  const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes('/events')) {
      const offset = new URL(url).searchParams.get('offset');
      return new Response(JSON.stringify(offset === '0' ? [gammaEvent()] : []), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/books')) {
      booksCalls += 1;
      if (booksStatus !== 200) {
        return new Response('upstream failure', {
          status: booksStatus,
          statusText: 'Server Error',
        });
      }
      return new Response(JSON.stringify(bookProvider()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);

  return {
    fetch: fetchMock,
    setBooks: (books) => {
      bookProvider = typeof books === 'function' ? books : () => books;
    },
    setBooksStatus: (status) => {
      booksStatus = status;
    },
    booksCalls: () => booksCalls,
  };
}

function loadedFeed(clock: { value: Date }) {
  const sockets: FakeSocket[] = [];
  const feed = new PolymarketBookFeed({
    url: 'wss://example.invalid/ws/market',
    now: () => clock.value,
    reconnectBaseMs: 60_000,
    reconnectMaxMs: 60_000,
    pingIntervalMs: 10_000,
    pingTimeoutMs: 30_000,
    webSocketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  });
  feed.setAssets([TOKEN_A, TOKEN_B]);
  feed.start();
  const socket = sockets[0]!;
  socket.open();
  socket.message(JSON.stringify({
    event_type: 'book',
    market: 'gamma-market-1',
    asset_id: TOKEN_A,
    timestamp: String(NOW.getTime()),
    bids: clobBook(TOKEN_A).bids,
    asks: ladder(30),
  }));
  socket.message(JSON.stringify({
    event_type: 'book',
    market: 'gamma-market-1',
    asset_id: TOKEN_B,
    timestamp: String(NOW.getTime()),
    bids: clobBook(TOKEN_B).bids,
    asks: [{ price: '0.45', size: '80' }],
  }));
  return { feed, socket, sockets };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Polymarket adapter with the CLOB WS feed', () => {
  it('produces the same full ask ladder and depth flags as HTTP /books', async () => {
    const http = installFetch();
    http.setBooks([clobBook(TOKEN_A), clobBook(TOKEN_B, [{ price: '0.45', size: '80' }])]);
    const viaHttp = await new PolymarketAdapter().fetchQuotes(NOW, 'live');
    expect(viaHttp).toHaveLength(2);
    expect(http.booksCalls()).toBe(1);

    const alphaHttp = viaHttp.find((quote) => quote.externalOutcomeId.endsWith(':home'))!;
    expect(alphaHttp.metadata?.askLevels).toHaveLength(25);
    expect((alphaHttp.metadata?.askLevels as unknown[])[0]).toEqual({ price: 0.30, size: 100 });
    expect(alphaHttp.metadata?.askDepthCapped).toBe(true);
    expect(alphaHttp.liquidity).toBe(100);

    const clock = { value: new Date(NOW) };
    const { feed } = loadedFeed(clock);
    // The feed cache stores every published level; only the adapter's existing
    // 25-level ladder cap is applied afterwards.
    expect(feed.getFreshBook(TOKEN_A)!.asks).toHaveLength(30);

    const booksBefore = http.booksCalls();
    const viaFeed = await new PolymarketAdapter({ bookFeed: feed }).fetchQuotes(NOW, 'live');
    expect(viaFeed).toHaveLength(2);
    expect(http.booksCalls()).toBe(booksBefore);

    const alphaFeed = viaFeed.find((quote) => quote.externalOutcomeId.endsWith(':home'))!;
    expect(alphaFeed.metadata?.askLevels).toEqual(alphaHttp.metadata?.askLevels);
    expect(alphaFeed.metadata?.askDepthCapped).toBe(true);
    expect(alphaFeed.rawValue).toBe(alphaHttp.rawValue);
    expect(alphaFeed.liquidity).toBe(alphaHttp.liquidity);
    expect(alphaFeed.sourceUpdatedAt).toBe(alphaHttp.sourceUpdatedAt);
    feed.stop();
  });

  it('falls back to HTTP /books when the cached book is stale', async () => {
    const http = installFetch();
    http.setBooks([clobBook(TOKEN_A), clobBook(TOKEN_B, [{ price: '0.45', size: '80' }])]);
    const clock = { value: new Date(NOW) };
    const { feed } = loadedFeed(clock);
    expect(feed.getFreshBook(TOKEN_A)).not.toBeNull();

    clock.value = new Date(NOW.getTime() + 10_001);
    expect(feed.getFreshBook(TOKEN_A)).toBeNull();

    const quotes = await new PolymarketAdapter({ bookFeed: feed }).fetchQuotes(NOW, 'live');
    expect(quotes).toHaveLength(2);
    expect(http.booksCalls()).toBe(1);
    expect(feed.healthSnapshot().cachedBooks).toBe(2);
    feed.stop();
  });

  it('falls back to HTTP /books when the feed is disconnected', async () => {
    const http = installFetch();
    http.setBooks([clobBook(TOKEN_A), clobBook(TOKEN_B, [{ price: '0.45', size: '80' }])]);
    const clock = { value: new Date(NOW) };
    const { feed, socket } = loadedFeed(clock);
    socket.close();
    expect(feed.healthSnapshot().connected).toBe(false);
    expect(feed.getFreshBook(TOKEN_A)).toBeNull();

    const quotes = await new PolymarketAdapter({ bookFeed: feed }).fetchQuotes(NOW, 'live');
    expect(quotes).toHaveLength(2);
    expect(http.booksCalls()).toBe(1);
    feed.stop();
  });

  it('returns no quotes (and no invented levels) when both the feed and HTTP have no book', async () => {
    const http = installFetch();
    http.setBooks([]);
    const clock = { value: new Date(NOW) };
    const { feed, socket } = loadedFeed(clock);
    socket.close();

    const quotes = await new PolymarketAdapter({ bookFeed: feed }).fetchQuotes(NOW, 'live');
    expect(quotes).toEqual([]);
    expect(http.booksCalls()).toBe(1);
    expect(feed.getFreshBook(TOKEN_A)).toBeNull();
    expect(feed.healthSnapshot().cachedBooks).toBe(2); // stale cache only, never served
    feed.stop();
  });

  it('surfaces an HTTP failure rather than manufacturing a quote', async () => {
    const http = installFetch();
    http.setBooksStatus(503);
    const clock = { value: new Date(NOW) };
    const { feed, socket } = loadedFeed(clock);
    socket.close();

    await expect(
      new PolymarketAdapter({ bookFeed: feed }).fetchQuotes(NOW, 'live'),
    ).rejects.toMatchObject({ status: 503 });
    expect(http.booksCalls()).toBe(1);
    feed.stop();
  });
});
