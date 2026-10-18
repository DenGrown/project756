import { describe, it, expect } from 'vitest';
import {
  eventsToQuotes,
  parseDescriptions,
  parsePrematch,
  parsePrematchChunk,
  selectMatchWinner,
} from './betby.js';

// Shape copied from the live Riobet engine (/api/v3/descriptions/.../markets/uk).
const DESCRIPTIONS = {
  '1': {
    id: '1',
    name: '1x2',
    market_type: 'Result',
    variants: { '': [{ outcomes: [{ id: '1', name: '{$competitor1}' }, { id: '2', name: 'X' }, { id: '3', name: '{$competitor2}' }] }] },
  },
  '219': {
    id: '219',
    name: 'Переможець (включно з овертаймом)',
    market_type: 'Result',
    variants: { '': [{ outcomes: [{ id: '4', name: '{$competitor1}' }, { id: '5', name: '{$competitor2}' }] }] },
  },
  '223': {
    id: '223',
    name: 'Фора',
    market_type: 'Handicap',
    specifiers: ['hcp'],
    variants: { '': [{ outcomes: [{ id: '1714', name: '{$competitor1} ({+hcp})' }, { id: '1715', name: '{$competitor2} ({-hcp})' }] }] },
  },
};

// Shape copied from the live prematch chunk (basketball event).
const BASKETBALL_CHUNK = {
  events: {
    '2721821757999816749': {
      desc: {
        scheduled: 1792139400,
        type: 'match',
        slug: 'tasmania-jackjumpers-adelaide-36ers',
        sport: '2',
        category: '1669819083174055936',
        tournament: '1669819083228581888',
        competitors: [
          { id: '762562', sport_id: '2', name: 'Тасманія Джекджамперс', country_code: 'AUS' },
          { id: '3612', sport_id: '2', name: 'Аделаїда 36ers', country_code: 'AUS' },
        ],
      },
      markets: {
        '219': { '': { '4': { k: '1.67' }, '5': { k: '2.14' } } },
        '223': { 'hcp=15.5': { '1714': { k: '1.05' }, '1715': { k: '9.2' } } },
      },
      state: {},
    },
  },
};

const SOCCER_CHUNK = {
  events: {
    '777': {
      desc: {
        scheduled: 1792140000,
        sport: '1',
        category: 'cat1',
        tournament: 'tour1',
        competitors: [{ id: 'a', name: 'Benfica' }, { id: 'b', name: 'Celik' }],
      },
      markets: {
        '1': { '': { '1': { k: '1.19' }, '2': { k: '7.20' }, '3': { k: '12.00' } } },
      },
      state: {},
    },
  },
};

describe('parseDescriptions', () => {
  it('reads market name, type and outcome templates', () => {
    const d = parseDescriptions(DESCRIPTIONS);
    expect(d.size).toBe(3);
    expect(d.get('1')?.name).toBe('1x2');
    expect(d.get('1')?.marketType).toBe('Result');
    expect(d.get('1')?.outcomes.map((o) => o.id)).toEqual(['1', '2', '3']);
    expect(d.get('223')?.specifiers).toEqual(['hcp']);
  });

  it('never throws on junk', () => {
    expect(parseDescriptions(null).size).toBe(0);
    expect(parseDescriptions({ x: 5 }).size).toBe(0);
  });
});

describe('parsePrematchChunk', () => {
  it('extracts event, competitors and odds', () => {
    const [e] = parsePrematchChunk(BASKETBALL_CHUNK);
    expect(e?.id).toBe('2721821757999816749');
    expect(e?.sportId).toBe('2');
    expect(e?.competitors).toEqual(['Тасманія Джекджамперс', 'Аделаїда 36ers']);
    expect(e?.scheduled).toBe(1792139400);
    expect(e?.markets['219']?.['']).toEqual({ '4': 1.67, '5': 2.14 });
  });

  it('drops prices that cannot be odds', () => {
    const [e] = parsePrematchChunk({
      events: { z: { desc: { competitors: [] }, markets: { '1': { '': { '1': { k: '0' }, '2': { k: 'abc' } } } } } },
    });
    expect(e?.markets['1']).toBeUndefined();
  });
});

describe('parsePrematch', () => {
  it('merges markets published across several version chunks', () => {
    const a = { events: { e1: { desc: { competitors: [{ name: 'A' }, { name: 'B' }] }, markets: { '1': { '': { '1': { k: '2.0' } } } } } } };
    const b = { events: { e1: { desc: { competitors: [{ name: 'A' }, { name: 'B' }] }, markets: { '219': { '': { '5': { k: '3.0' } } } } } } };
    const merged = parsePrematch([a, b]);
    expect(merged).toHaveLength(1);
    expect(Object.keys(merged[0]!.markets).sort()).toEqual(['1', '219']);
  });
});

describe('selectMatchWinner', () => {
  const d = parseDescriptions(DESCRIPTIONS);

  it('maps a two-way Result market to home/away', () => {
    const [e] = parsePrematchChunk(BASKETBALL_CHUNK);
    const s = selectMatchWinner(e!, d);
    expect(s?.marketId).toBe('219');
    expect(s?.marketType).toBe('match_winner_no_draw');
    expect(s?.declaredOutcomes).toEqual(['home', 'away']);
    expect(s?.legs.home?.odds).toBeCloseTo(1.67, 10);
    expect(s?.legs.away?.odds).toBeCloseTo(2.14, 10);
    expect(s?.legs.draw).toBeUndefined();
  });

  it('maps a three-way 1x2 market to home/draw/away', () => {
    const [e] = parsePrematchChunk(SOCCER_CHUNK);
    const s = selectMatchWinner(e!, d);
    expect(s?.marketId).toBe('1');
    expect(s?.marketType).toBe('match_winner');
    expect(s?.declaredOutcomes).toEqual(['home', 'draw', 'away']);
    expect(s?.legs.home?.odds).toBeCloseTo(1.19, 10);
    expect(s?.legs.draw?.odds).toBeCloseTo(7.2, 10);
    expect(s?.legs.away?.odds).toBeCloseTo(12, 10);
  });

  it('ignores handicap markets even with a same-named outcome', () => {
    const [e] = parsePrematchChunk(BASKETBALL_CHUNK);
    const s = selectMatchWinner(e!, d);
    expect(s?.marketId).not.toBe('223');
  });
});

describe('eventsToQuotes', () => {
  const d = parseDescriptions(DESCRIPTIONS);

  it('emits one quote per match-winner outcome', () => {
    const quotes = eventsToQuotes(parsePrematchChunk(BASKETBALL_CHUNK), d, {
      sourceId: 'riobet',
      currency: 'USD',
      commissionRate: 0,
    });
    expect(quotes).toHaveLength(2);
    expect(quotes.map((q) => q.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes[0]!.oddsType).toBe('decimal');
    expect(quotes[0]!.metadata?.outcomes).toEqual(['home', 'away']);
    expect(quotes[0]!.metadata?.sport).toBe('2');
  });

  it('emits three quotes for 1x2 and keeps raw decimal odds untouched', () => {
    const quotes = eventsToQuotes(parsePrematchChunk(SOCCER_CHUNK), d, {
      sourceId: 'riobet',
      currency: 'USD',
      commissionRate: 0,
      sportSlugs: { '1': 'soccer' },
    });
    expect(quotes).toHaveLength(3);
    expect(quotes.map((q) => q.rawValue)).toEqual([1.19, 7.2, 12]);
    expect(quotes[0]!.metadata?.sport).toBe('soccer');
    expect(quotes[0]!.metadata?.outcomes).toEqual(['home', 'draw', 'away']);
    expect(quotes[0]!.rawMarketTitle).toBe('Match Winner (1X2)');
  });

  it('puts both outcomes of one market in the same externalMarketId', () => {
    const quotes = eventsToQuotes(parsePrematchChunk(BASKETBALL_CHUNK), d, {
      sourceId: 'riobet',
      currency: 'USD',
      commissionRate: 0,
    });
    expect(quotes[0]!.externalMarketId).toBe(quotes[1]!.externalMarketId);
    expect(quotes[0]!.externalOutcomeId).not.toBe(quotes[1]!.externalOutcomeId);
    expect(quotes[0]!.rawMarketTitle).toBe('Match Winner (12)');
  });
});
