import { describe, expect, it } from 'vitest';
import type {
  CloudbetLiveEvent,
  CloudbetLiveResponse,
} from './cloudbet-live.js';
import {
  CLOUDBET_LIVE_SPORTS,
  cloudbetLiveEventToQuotes,
  cloudbetLiveEventUrl,
  cloudbetLiveQuotesFromPayload,
  cloudbetLiveUrl,
  fetchCloudbetLiveQuotes,
} from './cloudbet-live.js';

const NOW = new Date('2026-11-08T16:30:00.000Z');
const COMPETITION = {
  key: 'counter-strike-international-t98a6-cct-europe',
  name: 'CCT Europe Series',
};

function selections(
  rows: Array<{ outcome: 'home' | 'draw' | 'away'; price: number; status?: string; maxStake?: number }>,
): any {
  return {
    submarkets: {
      'period=default': {
        selections: rows.map((row) => ({
          outcome: row.outcome,
          price: row.price,
          status: row.status ?? 'SELECTION_ENABLED',
          maxStake: row.maxStake ?? 100,
        })),
      },
    },
  };
}

function liveEvent(overrides: Partial<CloudbetLiveEvent> = {}): CloudbetLiveEvent {
  return {
    id: 37164736,
    home: { name: 'Masonic' },
    away: { name: 'Saw Youngsters' },
    startTime: '2026-11-08T15:13:57Z',
    status: 'TRADING_LIVE',
    markets: {
      'counter_strike.winner': selections([
        { outcome: 'home', price: 1.72, maxStake: 680.5555 },
        { outcome: 'away', price: 2.02, maxStake: 480.392 },
      ]),
    },
    metadata: {
      lastModified: '1794159266500',
      eventStatus: '3rd_map',
      score: [1, 1],
    },
    ...overrides,
  };
}

describe('Cloudbet live endpoint', () => {
  it('builds the live events URL used by the esports page', () => {
    const url = cloudbetLiveUrl(['counter-strike', 'dota-2']);
    const parsed = new URL(url);
    expect(parsed.origin).toBe('https://www.cloudbet.com');
    expect(parsed.pathname).toBe('/sports-api/c/v6/sports/events');
    expect(parsed.searchParams.get('live')).toBe('true');
    expect(parsed.searchParams.get('locale')).toBe('en');
    expect(parsed.searchParams.getAll('sports')).toEqual(['counter-strike', 'dota-2']);
    expect(parsed.searchParams.getAll('markets')).toEqual([
      'counter_strike.winner',
      'dota_2.winner',
    ]);
  });

  it('builds the esports event deep link, not the /sports one', () => {
    expect(cloudbetLiveEventUrl('counter-strike', COMPETITION.key, 37164736)).toBe(
      'https://www.cloudbet.com/en/esports/counter-strike/international-t98a6-cct-europe/37164736',
    );
    expect(cloudbetLiveEventUrl('dota-2', 'dota-2-international-t153c-dota-2-dreamleague', 7)).toBe(
      'https://www.cloudbet.com/en/esports/dota-2/international-t153c-dota-2-dreamleague/7',
    );
  });
});

describe('Cloudbet live event -> quotes', () => {
  it('emits live match-winner quotes with start time, teams, metadata and URL', () => {
    const quotes = cloudbetLiveEventToQuotes(liveEvent(), 'counter-strike', COMPETITION, NOW);
    expect(quotes).toHaveLength(2);
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([1.72, 2.02]);
    expect(quotes[0]!.rawEventTitle).toBe('Masonic - Saw Youngsters');
    expect(quotes[0]!.externalEventId).toBe('cloudbet_live_37164736');
    expect(quotes[0]!.eventUrl).toBe(
      'https://www.cloudbet.com/en/esports/counter-strike/international-t98a6-cct-europe/37164736',
    );
    expect(quotes[0]!.metadata).toMatchObject({
      sport: 'esports',
      esportsGame: 'cs2',
      isLive: true,
      startTime: '2026-11-08T15:13:57.000Z',
      observedAt: NOW.toISOString(),
      league: 'CCT Europe Series',
      liveEventStatus: '3rd_map',
      liveScore: [1, 1],
    });
    expect(quotes[0]!.sourceUpdatedAt).toBe(new Date(1794159266500).toISOString());
    expect(quotes[0]!.marketStatus).toBe('open');
    for (const quote of quotes) {
      expect(Number(quote.rawValue)).toBeGreaterThan(1);
      expect(quote.oddsType).toBe('decimal');
    }
  });

  it('maps each supported esports title to its game and winner market', () => {
    const cases = [
      ['dota-2', 'dota-2', 'dota_2.winner'],
      ['league-of-legends', 'lol', 'league_of_legends.winner'],
      ['esport-valorant', 'valorant', 'esport_valorant.winner'],
    ] as const;
    for (const [sportKey, game, marketKey] of cases) {
      const event = liveEvent({
        id: 100,
        markets: {
          [marketKey]: selections([
            { outcome: 'home', price: 1.8 },
            { outcome: 'away', price: 2.0 },
          ]),
          // A different market on the same event must not leak into the quotes.
          [`${marketKey}.map_handicap`]: selections([
            { outcome: 'home', price: 9.9 },
            { outcome: 'away', price: 1.01 },
          ]),
        },
      });
      const quotes = cloudbetLiveEventToQuotes(event, sportKey, COMPETITION, NOW);
      expect(quotes).toHaveLength(2);
      expect(quotes[0]!.metadata?.esportsGame).toBe(game);
      expect(quotes.map((quote) => quote.rawValue)).toEqual([1.8, 2.0]);
    }
  });

  it('drops suspended, interrupted, closed and resulted events', () => {
    for (const status of ['SUSPENDED', 'INTERRUPTED', 'CLOSED', 'RESULTED', 'CANCELLED']) {
      expect(
        cloudbetLiveEventToQuotes(liveEvent({ status }), 'counter-strike', COMPETITION, NOW),
      ).toEqual([]);
    }
  });

  it('drops disabled or suspended selections', () => {
    const disabledAway = liveEvent({
      markets: {
        'counter_strike.winner': selections([
          { outcome: 'home', price: 1.72 },
          { outcome: 'away', price: 2.02, status: 'SELECTION_SUSPENDED' },
        ]),
      },
    });
    expect(
      cloudbetLiveEventToQuotes(disabledAway, 'counter-strike', COMPETITION, NOW),
    ).toEqual([]);

    const disabledHome = liveEvent({
      markets: {
        'counter_strike.winner': selections([
          { outcome: 'home', price: 1.72, status: 'SELECTION_DISABLED' },
          { outcome: 'away', price: 2.02 },
        ]),
      },
    });
    expect(
      cloudbetLiveEventToQuotes(disabledHome, 'counter-strike', COMPETITION, NOW),
    ).toEqual([]);
  });

  it('drops a market with no submarkets or non-positive prices', () => {
    expect(
      cloudbetLiveEventToQuotes(
        liveEvent({ markets: { 'counter_strike.winner': { submarkets: {} } } }),
        'counter-strike',
        COMPETITION,
        NOW,
      ),
    ).toEqual([]);

    const badPrice = liveEvent({
      markets: {
        'counter_strike.winner': selections([
          { outcome: 'home', price: 0 },
          { outcome: 'away', price: 1 },
        ]),
      },
    });
    expect(cloudbetLiveEventToQuotes(badPrice, 'counter-strike', COMPETITION, NOW)).toEqual([]);
  });

  it('keeps only the supported live esports sports when parsing a payload', () => {
    const payload: CloudbetLiveResponse = {
      data: {
        sports: [
          {
            key: 'counter_strike',
            competitions: [
              {
                key: COMPETITION.key,
                name: COMPETITION.name,
                events: [liveEvent()],
              },
            ],
          },
          {
            key: 'soccer',
            competitions: [
              {
                key: 'soccer-england-premier-league',
                name: 'Premier League',
                events: [
                  liveEvent({
                    id: 1,
                    markets: {
                      'soccer.match_odds': selections([
                        { outcome: 'home', price: 1.9 },
                        { outcome: 'away', price: 2.0 },
                      ]),
                    },
                  }),
                ],
              },
            ],
          },
        ],
      },
    };
    const quotes = cloudbetLiveQuotesFromPayload(payload, NOW);
    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => quote.sourceId === 'cloudbet')).toBe(true);
    // Underscore sport keys from v7 are normalized to the v6 hyphen form.
    expect(quotes[0]!.metadata?.esportsGame).toBe('cs2');
    expect(CLOUDBET_LIVE_SPORTS).toContain('counter-strike');
  });
});

describe('fetchCloudbetLiveQuotes', () => {
  it('requests the live slice and returns parsed quotes', async () => {
    let requested = '';
    const fetchImpl = (async (input: string | URL | Request) => {
      requested = typeof input === 'string' ? input : input.toString();
      const payload: CloudbetLiveResponse = {
        data: {
          sports: [
            {
              key: 'counter-strike',
              competitions: [
                {
                  key: COMPETITION.key,
                  name: COMPETITION.name,
                  events: [liveEvent()],
                },
              ],
            },
          ],
        },
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const quotes = await fetchCloudbetLiveQuotes(NOW, { fetchImpl });
    const parsed = new URL(requested);
    expect(parsed.searchParams.get('live')).toBe('true');
    expect(parsed.searchParams.getAll('sports')).toEqual([...CLOUDBET_LIVE_SPORTS]);
    expect(parsed.searchParams.getAll('markets')).toHaveLength(CLOUDBET_LIVE_SPORTS.length);
    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => quote.metadata?.isLive === true)).toBe(true);
    expect(quotes.every((quote) => quote.metadata?.observedAt === NOW.toISOString())).toBe(true);
  });

  it('returns [] when there are no live events, without inventing quotes', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ data: { sports: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    await expect(fetchCloudbetLiveQuotes(NOW, { fetchImpl })).resolves.toEqual([]);
  });

  it('throws on an HTTP failure instead of returning an empty book', async () => {
    const fetchImpl = (async () =>
      new Response('upstream error', { status: 503 })) as unknown as typeof fetch;
    await expect(fetchCloudbetLiveQuotes(NOW, { fetchImpl })).rejects.toThrow(/503/);
  });
});
