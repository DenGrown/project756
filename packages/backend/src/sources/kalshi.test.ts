import { describe, expect, it } from 'vitest';
import {
  KalshiAdapter,
  kalshiNestedRestEnabled,
  shiftFromEventWindow,
  tickerStartTime,
} from './kalshi.js';

/**
 * Kalshi timestamps are the whole reason this project once reported a fake
 * Rays-Guardians arbitrage, and then a second time silently stopped matching
 * every soccer fixture. Both cases are pinned here.
 */
describe('Kalshi kickoff extraction', () => {
  it('reads the time out of a ticker that carries one, as America/New_York', () => {
    // KXBSLGAME-26OCT181330 -> 2026-10-18 13:30 ET -> 17:30Z (EDT).
    expect(tickerStartTime('KXBSLGAME-26OCT181330GSNBJK')).toBe('2026-10-18T17:30:00.000Z');
    // KXMLBGAME-26OCT172000 -> 20:00 ET -> 00:00Z the next day.
    expect(tickerStartTime('KXMLBGAME-26OCT172000TBCLE')).toBe('2026-10-18T00:00:00.000Z');
  });

  it('returns null for a soccer ticker, which has no time at all', () => {
    expect(tickerStartTime('KXUCLGAME-26OCT21LILGAL')).toBeNull();
    expect(tickerStartTime('KXELITESERIENGAME-26OCT18SANLSK')).toBeNull();
  });

  it('turns a soccer event-window end back into the kickoff', () => {
    // Verified live: books say 16:45Z, Kalshi's occurrence_datetime says 19:45Z.
    expect(shiftFromEventWindow('2026-10-21T19:45:00Z', 'soccer')).toBe('2026-10-21T16:45:00.000Z');
    expect(shiftFromEventWindow('2026-10-22T22:00:00Z', 'soccer')).toBe('2026-10-22T19:00:00.000Z');
  });

  it('leaves sports with an unknown window untouched', () => {
    expect(shiftFromEventWindow('2026-10-21T19:45:00Z', 'basketball')).toBeNull();
    expect(shiftFromEventWindow('2026-10-21T19:45:00Z', 'esports')).toBeNull();
    expect(shiftFromEventWindow(undefined, 'soccer')).toBeNull();
    expect(shiftFromEventWindow('not a date', 'soccer')).toBeNull();
  });
});

const NOW = new Date('2026-11-08T10:00:00.000Z');
const SERIES = 'KXCS2GAME';
const EVENT_A = `${SERIES}-26NOV081200ALPHABETA`;
const EVENT_B = `${SERIES}-26NOV081300GAMMADELTA`;

function kalshiEvent(eventTicker: string, title: string) {
  return {
    event_ticker: eventTicker,
    series_ticker: SERIES,
    title,
    sub_title: 'Best of 3',
    category: 'Sports',
    mutually_exclusive: true,
    product_metadata: { competition: 'Test Cup' },
  };
}

function kalshiMarket(
  eventTicker: string,
  suffix: string,
  yesLabel: string,
  noLabel: string,
  ask: string,
) {
  return {
    ticker: `${eventTicker}-${suffix}`,
    event_ticker: eventTicker,
    market_type: 'binary',
    title: `${yesLabel} wins`,
    yes_sub_title: yesLabel,
    no_sub_title: noLabel,
    status: 'active',
    yes_ask_dollars: ask,
    no_ask_dollars: '0.5500',
    yes_ask_size_fp: '120.00',
    no_ask_size_fp: '90.00',
    notional_value_dollars: '1.0000',
    volume_24h_fp: '500.00',
    volume_fp: '900.00',
    open_interest_fp: '50.00',
    occurrence_datetime: '2026-11-08T17:00:00Z',
    expected_expiration_time: '2026-11-08T20:00:00Z',
    open_time: '2026-11-07T00:00:00Z',
    close_time: '2026-11-09T00:00:00Z',
  };
}

function fixturesFor(eventTicker: string, title: string, home: string, away: string) {
  return {
    event: kalshiEvent(eventTicker, title),
    markets: [
      kalshiMarket(eventTicker, home.toUpperCase(), home, away, '0.4000'),
      kalshiMarket(eventTicker, away.toUpperCase(), away, home, '0.5500'),
    ],
  };
}

const FIXTURE_A = fixturesFor(EVENT_A, 'Alpha vs Beta', 'Alpha', 'Beta');
const FIXTURE_B = fixturesFor(EVENT_B, 'Gamma vs Delta', 'Gamma', 'Delta');

function seriesOf(url: string): string | null {
  return new URL(url).searchParams.get('series_ticker');
}

type JsonHandler = (url: string) => unknown;

function adapterWith(handler: JsonHandler, nestedRest: boolean): KalshiAdapter {
  return new KalshiAdapter({
    nestedRest,
    requestJson: async <T>(url: string): Promise<T> => handler(url) as T,
  });
}

describe('Kalshi nested REST flag', () => {
  it('is off unless explicitly enabled', () => {
    expect(kalshiNestedRestEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(kalshiNestedRestEnabled({ KALSHI_NESTED_REST: '' } as NodeJS.ProcessEnv)).toBe(false);
    expect(kalshiNestedRestEnabled({ KALSHI_NESTED_REST: '  ' } as NodeJS.ProcessEnv)).toBe(false);
    for (const value of ['false', '0', 'off', 'no', 'banana']) {
      expect(kalshiNestedRestEnabled({ KALSHI_NESTED_REST: value } as NodeJS.ProcessEnv)).toBe(false);
    }
    for (const value of ['1', 'true', 'TRUE', 'yes', 'on', ' true ']) {
      expect(kalshiNestedRestEnabled({ KALSHI_NESTED_REST: value } as NodeJS.ProcessEnv)).toBe(true);
    }
  });

  it('reads each series from one nested request and preserves every quote field', async () => {
    const sweepRequests: string[] = [];
    const sweep = adapterWith((url) => {
      sweepRequests.push(url);
      if (url.includes('/markets?')) {
        return {
          markets: seriesOf(url) === SERIES ? FIXTURE_A.markets : [],
          cursor: '',
        };
      }
      return {
        events: seriesOf(url) === SERIES ? [FIXTURE_A.event] : [],
        cursor: '',
      };
    }, false);

    const nestedRequests: string[] = [];
    const nested = adapterWith((url) => {
      nestedRequests.push(url);
      return {
        events: seriesOf(url) === SERIES
          ? [{ ...FIXTURE_A.event, markets: FIXTURE_A.markets }]
          : [],
        cursor: '',
      };
    }, true);

    const expected = await sweep.fetchQuotes(NOW);
    const actual = await nested.fetchQuotes(NOW);

    expect(expected).toHaveLength(2);
    // Identical sourceId, market/outcome ids, URL and metadata: only the
    // transport (one request vs two) changed.
    expect(actual).toEqual(expected);

    const nestedEventCalls = nestedRequests.filter((url) => url.includes('/events?'));
    const sweepEventCalls = sweepRequests.filter((url) => url.includes('/events?'));
    expect(nestedRequests.filter((url) => url.includes('/markets?'))).toHaveLength(0);
    expect(nestedEventCalls).toHaveLength(sweepEventCalls.length);
    expect(nestedEventCalls.every((url) => {
      return new URL(url).searchParams.get('with_nested_markets') === 'true';
    })).toBe(true);
    expect(new Set(actual.map((quote) => quote.externalMarketId)).size).toBe(actual.length);
  });

  it('falls back to the classic sweep on a nested HTTP error, without duplicates', async () => {
    const requests: string[] = [];
    const adapter = adapterWith((url) => {
      requests.push(url);
      if (url.includes('with_nested_markets=true')) {
        throw new Error('HTTP 503 Service Unavailable');
      }
      if (url.includes('/markets?')) {
        return { markets: seriesOf(url) === SERIES ? FIXTURE_A.markets : [], cursor: '' };
      }
      return {
        events: seriesOf(url) === SERIES ? [FIXTURE_A.event] : [],
        cursor: '',
      };
    }, true);

    const quotes = await adapter.fetchQuotes(NOW);
    const classic = await adapterWith((url) => {
      if (url.includes('/markets?')) {
        return { markets: seriesOf(url) === SERIES ? FIXTURE_A.markets : [], cursor: '' };
      }
      return {
        events: seriesOf(url) === SERIES ? [FIXTURE_A.event] : [],
        cursor: '',
      };
    }, false).fetchQuotes(NOW);

    expect(quotes).toEqual(classic);
    expect(quotes).toHaveLength(2);
    expect(new Set(quotes.map((quote) => quote.externalMarketId)).size).toBe(2);
    expect(requests.some((url) => url.includes('/events?') &&
      new URL(url).searchParams.get('with_nested_markets') === 'true')).toBe(true);
    expect(requests.some((url) =>
      url.includes('/events?') &&
      new URL(url).searchParams.get('with_nested_markets') === null &&
      seriesOf(url) === SERIES)).toBe(true);
    expect(requests.some((url) => url.includes('/markets?') && seriesOf(url) === SERIES)).toBe(true);
  });

  it('rejects an event with no nested markets and falls back instead of inventing data', async () => {
    const requests: string[] = [];
    const adapter = adapterWith((url) => {
      requests.push(url);
      if (url.includes('with_nested_markets=true')) {
        // The venue dropped the child array: the event alone carries no prices.
        return {
          events: seriesOf(url) === SERIES ? [FIXTURE_A.event] : [],
          cursor: '',
        };
      }
      if (url.includes('/markets?')) {
        return { markets: seriesOf(url) === SERIES ? FIXTURE_A.markets : [], cursor: '' };
      }
      return {
        events: seriesOf(url) === SERIES ? [FIXTURE_A.event] : [],
        cursor: '',
      };
    }, true);

    const quotes = await adapter.fetchQuotes(NOW);

    expect(quotes).toHaveLength(2);
    expect(quotes.map((quote) => quote.externalOutcomeId).sort()).toEqual([
      `${EVENT_A}-ALPHA:home`,
      `${EVENT_A}-BETA:away`,
    ]);
    expect(new Set(quotes.map((quote) => quote.externalMarketId)).size).toBe(2);
    expect(requests.some((url) => url.includes('/markets?') && seriesOf(url) === SERIES)).toBe(true);
  });

  it('follows nested cursors so a second page of events is not lost', async () => {
    const requests: string[] = [];
    const adapter = adapterWith((url) => {
      requests.push(url);
      if (!url.includes('with_nested_markets=true')) {
        throw new Error(`unexpected classic request: ${url}`);
      }
      const cursor = new URL(url).searchParams.get('cursor');
      if (seriesOf(url) !== SERIES) return { events: [], cursor: '' };
      return cursor === 'page-2'
        ? { events: [{ ...FIXTURE_B.event, markets: FIXTURE_B.markets }], cursor: '' }
        : { events: [{ ...FIXTURE_A.event, markets: FIXTURE_A.markets }], cursor: 'page-2' };
    }, true);

    const quotes = await adapter.fetchQuotes(NOW);

    expect(quotes).toHaveLength(4);
    expect(new Set(quotes.map((quote) => quote.externalEventId))).toEqual(
      new Set([EVENT_A, EVENT_B]),
    );
    expect(requests.filter((url) => seriesOf(url) === SERIES)).toHaveLength(2);
    expect(requests.some((url) => new URL(url).searchParams.get('cursor') === 'page-2')).toBe(true);
  });

  it('throws rather than reporting a healthy empty source when every path fails', async () => {
    const adapter = adapterWith(() => {
      throw new Error('HTTP 503 Service Unavailable');
    }, true);

    await expect(adapter.fetchQuotes(NOW)).rejects.toThrow(
      /none of the \d+ sports series could be read/,
    );
  });
});
