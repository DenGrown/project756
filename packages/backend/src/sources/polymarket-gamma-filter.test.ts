import { afterEach, describe, expect, it, vi } from 'vitest';
import { PolymarketAdapter } from './polymarket.js';

const NOW = new Date('2026-11-08T12:00:00.000Z');
const TOKEN_A = 'token-alpha';
const TOKEN_B = 'token-beta';
const LOOKBACK_MS = 24 * 60 * 60_000;

function gammaEvent() {
  return {
    id: 'gamma-event-filter-1',
    slug: 'alpha-vs-beta',
    title: 'Alpha vs Beta',
    startDate: '2026-11-08T11:00:00.000Z',
    endDate: '2026-11-08T14:00:00.000Z',
    sport: { sport: 'cs2', name: 'ESL', tags: '64' },
    teams: [
      { name: 'Alpha', ordering: 'home' },
      { name: 'Beta', ordering: 'away' },
    ],
    markets: [{
      id: 'gamma-market-filter-1',
      question: 'Will Alpha win?',
      conditionId: 'condition-filter-1',
      slug: 'alpha-vs-beta',
      outcomes: '["Alpha","Beta"]',
      outcomePrices: '["0.5","0.5"]',
      clobTokenIds: `["${TOKEN_A}","${TOKEN_B}"]`,
      volume24hr: 5_000,
      active: true,
      closed: false,
      acceptingOrders: true,
      sportsMarketType: 'moneyline',
      gameStartTime: '2026-11-08T11:00:00.000Z',
      endDateIso: '2026-11-08T14:00:00.000Z',
    }],
  };
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function clobBook(assetId: string) {
  return {
    market: 'gamma-market-filter-1',
    asset_id: assetId,
    timestamp: String(NOW.getTime()),
    bids: [{ price: '0.20', size: '500' }],
    asks: [{ price: '0.40', size: '100' }],
  };
}

interface FetchHarness {
  eventsCalls: string[];
  booksCalls: () => number;
}

function installFetch(
  eventResponse?: (url: URL) => unknown | Promise<unknown>,
): FetchHarness {
  const eventsCalls: string[] = [];
  let booksCalls = 0;

  const fetchMock = vi.fn(async (input: unknown, init?: { body?: string }) => {
    const raw = String(input);
    const url = new URL(raw);

    if (url.pathname.endsWith('/events')) {
      eventsCalls.push(raw);
      if (eventResponse) return json(await eventResponse(url));
      return json(url.searchParams.get('offset') === '0' ? [gammaEvent()] : []);
    }

    if (url.pathname.endsWith('/books')) {
      booksCalls += 1;
      const requested = JSON.parse(String(init?.body ?? '[]')) as Array<{ token_id: string }>;
      return json(requested.map(({ token_id }) => clobBook(token_id)));
    }

    throw new Error(`Unexpected fetch: ${raw}`);
  });

  vi.stubGlobal('fetch', fetchMock);
  return { eventsCalls, booksCalls: () => booksCalls };
}

function eventUrls(calls: readonly string[]): URL[] {
  return calls.map((call) => new URL(call));
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.POLYMARKET_GAMMA_FILTER;
});

describe('Polymarket Gamma date filter', () => {
  it('keeps the original unfiltered request when the flag is off', async () => {
    const http = installFetch();

    const quotes = await new PolymarketAdapter({ gammaFilter: false })
      .fetchQuotes(NOW, 'prematch');

    expect(quotes).toHaveLength(2);
    const urls = eventUrls(http.eventsCalls);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      expect(url.searchParams.has('start_time_min')).toBe(false);
      expect(url.searchParams.has('start_time_max')).toBe(false);
      expect(url.searchParams.has('start_date_min')).toBe(false);
      expect(url.searchParams.has('start_date_max')).toBe(false);
      expect(url.searchParams.get('ascending')).toBe('false');
      expect(url.searchParams.get('order')).toBe('startDate');
      expect(url.searchParams.get('limit')).toBe('100');
    }
  });

  it('cuts the historical backlog by actual start time and keeps all future fixtures', async () => {
    const http = installFetch();

    await new PolymarketAdapter({ gammaFilter: true }).fetchQuotes(NOW, 'prematch');

    const urls = eventUrls(http.eventsCalls);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      expect(url.searchParams.get('closed')).toBe('false');
      expect(url.searchParams.get('ascending')).toBe('true');
      // `start_time` is the fixture start; `start_date` is the listing date and
      // would silently drop a match that was listed before the window.
      expect(url.searchParams.get('order')).toBe('startTime');
      expect(url.searchParams.get('limit')).toBe('100');
      expect(url.searchParams.has('start_time_min')).toBe(true);
      // No upper bound: every future fixture stays in the catalogue.
      expect(url.searchParams.has('start_time_max')).toBe(false);
      expect(url.searchParams.has('start_date_min')).toBe(false);
      expect(url.searchParams.has('start_date_max')).toBe(false);
    }

    const esports = urls.find((url) => url.searchParams.get('tag_id') === '64');
    expect(esports).toBeDefined();
    expect(Date.parse(esports!.searchParams.get('start_time_min')!)).toBe(
      NOW.getTime() - LOOKBACK_MS,
    );
  });

  it('serves the prematch catalogue from cache for 45 seconds', async () => {
    const http = installFetch();
    const adapter = new PolymarketAdapter({ gammaFilter: true });

    expect(await adapter.fetchQuotes(NOW, 'prematch')).toHaveLength(2);
    const callsAfterFirst = http.eventsCalls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    expect(await adapter.fetchQuotes(
      new Date(NOW.getTime() + 10_000),
      'prematch',
    )).toHaveLength(2);
    expect(http.eventsCalls.length).toBe(callsAfterFirst);

    // The books are still fetched every poll; only Gamma is cached.
    expect(http.booksCalls()).toBe(2);

    expect(await adapter.fetchQuotes(
      new Date(NOW.getTime() + 46_000),
      'prematch',
    )).toHaveLength(2);
    expect(http.eventsCalls.length).toBeGreaterThan(callsAfterFirst);
    expect(http.booksCalls()).toBe(3);
  });

  it('treats an empty filtered response as empty, not as an error', async () => {
    const http = installFetch(() => []);
    const adapter = new PolymarketAdapter({ gammaFilter: true });

    expect(await adapter.fetchQuotes(NOW, 'prematch')).toEqual([]);
    const callsAfterFirst = http.eventsCalls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);
    for (const url of eventUrls(http.eventsCalls)) {
      expect(url.searchParams.has('start_time_min')).toBe(true);
    }
    expect(http.booksCalls()).toBe(0);

    // An empty catalogue is not cached: the next poll retries the cheap read
    // instead of hiding a newly listed fixture for the whole TTL.
    expect(await adapter.fetchQuotes(
      new Date(NOW.getTime() + 5_000),
      'prematch',
    )).toEqual([]);
    expect(http.eventsCalls.length).toBeGreaterThan(callsAfterFirst);
    expect(eventUrls(http.eventsCalls).every(
      (url) => url.searchParams.has('start_time_min'),
    )).toBe(true);
  });

  it('falls back to the unbounded request when the filtered request fails', async () => {
    const http = installFetch((url) => {
      if (url.searchParams.has('start_time_min')) throw new Error('filtered unavailable');
      return url.searchParams.get('offset') === '0' ? [gammaEvent()] : [];
    });
    const adapter = new PolymarketAdapter({ gammaFilter: true });

    const quotes = await adapter.fetchQuotes(NOW, 'prematch');
    expect(quotes).toHaveLength(2);
    expect(http.booksCalls()).toBe(1);

    const urls = eventUrls(http.eventsCalls);
    expect(urls.some((url) => url.searchParams.has('start_time_min'))).toBe(true);
    expect(urls.some((url) => !url.searchParams.has('start_time_min'))).toBe(true);
  });

  it('applies the window to live reads without changing the 5-second live cache', async () => {
    const http = installFetch();
    const adapter = new PolymarketAdapter({
      gammaFilter: true,
      liveStatusGating: false,
    });

    expect(await adapter.fetchQuotes(NOW, 'live')).toHaveLength(2);
    const callsAfterFirst = http.eventsCalls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);
    for (const url of eventUrls(http.eventsCalls)) {
      expect(url.searchParams.get('ascending')).toBe('true');
      expect(url.searchParams.has('start_time_min')).toBe(true);
    }

    // Inside 5 s the live catalogue cache serves the same events.
    expect(await adapter.fetchQuotes(
      new Date(NOW.getTime() + 4_000),
      'live',
    )).toHaveLength(2);
    expect(http.eventsCalls.length).toBe(callsAfterFirst);

    // After 5 s the live path refreshes independently of the 45 s prematch cache.
    expect(await adapter.fetchQuotes(
      new Date(NOW.getTime() + 6_000),
      'live',
    )).toHaveLength(2);
    expect(http.eventsCalls.length).toBeGreaterThan(callsAfterFirst);
  });

  it('reads POLYMARKET_GAMMA_FILTER and defaults to off', async () => {
    const previous = process.env.POLYMARKET_GAMMA_FILTER;
    try {
      delete process.env.POLYMARKET_GAMMA_FILTER;
      const off = installFetch();
      await new PolymarketAdapter().fetchQuotes(NOW, 'prematch');
      expect(eventUrls(off.eventsCalls).every(
        (url) => !url.searchParams.has('start_time_min'),
      )).toBe(true);

      vi.unstubAllGlobals();
      process.env.POLYMARKET_GAMMA_FILTER = 'true';
      const on = installFetch();
      await new PolymarketAdapter().fetchQuotes(NOW, 'prematch');
      expect(eventUrls(on.eventsCalls).some(
        (url) => url.searchParams.has('start_time_min'),
      )).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.POLYMARKET_GAMMA_FILTER;
      else process.env.POLYMARKET_GAMMA_FILTER = previous;
    }
  });
});
