import { describe, expect, it } from 'vitest';
import { shuffleDecimal, shuffleMarketToQuotes, shuffleRole, type ShuffleFixture } from './shuffle.js';

/**
 * Shapes copied from the live Shuffle GraphQL payload: the 1x2 group carries
 * selections with a Sportradar provider id, the odds live in a separate array
 * keyed by marketId, and prices are fractional.
 */
const FIXTURE: ShuffleFixture = {
  slug: '72221334-aston-villa-vs-manchester-city',
  name: 'Aston Villa vs Manchester City',
  competitors: [
    { displayName: 'Aston Villa', isHome: true },
    { displayName: 'Manchester City', isHome: false },
  ],
  startTime: '2026-10-24T11:30:00.000Z',
};

const MARKET_ID = 'a457a900-3ef8-4f4c-9be3-c95232a7cb5c';

const PAYLOAD = {
  display: [
    {
      groupName: '1x2',
      layout: { marketDisplayType: 'WIN_DRAW_WIN' },
      selectionGroups: [{
        selections: [
          { id: 's1', name: 'Manchester City', providerId: 'sr:match:72221334/1/3', marketId: MARKET_ID },
          { id: 's2', name: 'Draw', providerId: 'sr:match:72221334/1/2', marketId: MARKET_ID },
          { id: 's3', name: 'Aston Villa', providerId: 'sr:match:72221334/1/1', marketId: MARKET_ID },
        ],
      }],
    },
  ],
  odds: [{
    id: MARKET_ID,
    status: 'OPEN',
    inPlay: false,
    selections: [
      { id: 's1', oddsNumerator: '62', oddsDenominator: '100', status: 'TRADING' },
      { id: 's2', oddsNumerator: '360', oddsDenominator: '100', status: 'TRADING' },
      { id: 's3', oddsNumerator: '390', oddsDenominator: '100', status: 'TRADING' },
    ],
  }],
};

const NOW = new Date('2026-10-24T10:00:00.000Z');

describe('Shuffle GraphQL parsing', () => {
  it('converts fractional odds to decimal', () => {
    expect(shuffleDecimal('62', '100')).toBeCloseTo(1.62, 6);
    expect(shuffleDecimal('390', '100')).toBeCloseTo(4.9, 6);
    expect(shuffleDecimal('0', '0')).toBeNull();
  });

  it('maps the provider id suffix to home/draw/away', () => {
    expect(shuffleRole({ id: 'a', name: 'X', providerId: 'sr:match:1/1/1' })).toBe('home');
    expect(shuffleRole({ id: 'b', name: 'X', providerId: 'sr:match:1/1/2' })).toBe('draw');
    expect(shuffleRole({ id: 'c', name: 'X', providerId: 'sr:match:1/1/3' })).toBe('away');
    expect(shuffleRole({ id: 'd', name: 'Draw' })).toBe('draw');
  });

  it('emits a full 1X2 with English names and real prices', () => {
    const quotes = shuffleMarketToQuotes(FIXTURE, PAYLOAD, 'Soccer', 'premier league', NOW);
    expect(quotes).toHaveLength(3);
    expect(quotes.map((q) => q.rawOutcomeLabel)).toEqual(['Home', 'Draw', 'Away']);
    expect(quotes.map((q) => q.rawValue)).toEqual([4.9, 4.6, 1.62]);
    expect(quotes[0]!.rawEventTitle).toBe('Aston Villa - Manchester City');
    expect(quotes[0]!.metadata?.competitorName).toBe('Aston Villa');
    expect(quotes[2]!.metadata?.competitorName).toBe('Manchester City');
    expect(quotes[0]!.metadata?.sport).toBe('soccer');
  });

  it('skips in-play and non-trading markets', () => {
    const inPlay = { ...PAYLOAD, odds: [{ ...PAYLOAD.odds[0]!, inPlay: true }] };
    expect(shuffleMarketToQuotes(FIXTURE, inPlay, 'Soccer', 'epl', NOW)).toEqual([]);
    const closed = { ...PAYLOAD, odds: [{ ...PAYLOAD.odds[0]!, selections: PAYLOAD.odds[0]!.selections.map((s) => ({ ...s, status: 'SUSPENDED' })) }] };
    expect(shuffleMarketToQuotes(FIXTURE, closed, 'Soccer', 'epl', NOW)).toEqual([]);
  });

  it('drops started fixtures', () => {
    expect(shuffleMarketToQuotes(FIXTURE, PAYLOAD, 'Soccer', 'epl', new Date('2026-10-24T12:00:00.000Z'))).toEqual([]);
  });
});
