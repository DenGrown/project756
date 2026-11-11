import { describe, it, expect } from 'vitest';
import { isNameLike, outcomesFor, parseOdds, rolesForRow, rowsToQuotes, splitTitle } from './extract.js';
import type { RawMarketRow } from './extract.js';

describe('parseOdds', () => {
  it('accepts real odds formats', () => {
    expect(parseOdds('1.85')).toBeCloseTo(1.85, 10);
    expect(parseOdds('2,10')).toBeCloseTo(2.1, 10);
    expect(parseOdds('12.00')).toBeCloseTo(12, 10);
    expect(parseOdds(' 3.40 ')).toBeCloseTo(3.4, 10);
  });

  it('rejects values that are not odds', () => {
    expect(parseOdds('1')).toBeNull(); // bare 1 is a price delta
    expect(parseOdds('0.99')).toBeNull();
    expect(parseOdds('1001')).toBeNull();
    expect(parseOdds('abc')).toBeNull();
    expect(parseOdds('')).toBeNull();
    expect(parseOdds('-1.85')).toBeNull();
  });
});

describe('isNameLike', () => {
  it('accepts team names', () => {
    expect(isNameLike('Benfica')).toBe(true);
    expect(isNameLike('Селік')).toBe(true);
  });

  it('rejects numbers and junk', () => {
    expect(isNameLike('1.85')).toBe(false);
    expect(isNameLike('ab')).toBe(false);
    expect(isNameLike('')).toBe(false);
  });
});

describe('splitTitle', () => {
  it('splits common separators', () => {
    expect(splitTitle('Benfica - Celik')).toEqual(['Benfica', 'Celik']);
    expect(splitTitle('Lyon v Brest')).toEqual(['Lyon', 'Brest']);
    expect(splitTitle('Arsenal vs Chelsea')).toEqual(['Arsenal', 'Chelsea']);
  });

  it('returns null without a separator', () => {
    expect(splitTitle('Tottenham Hotspur')).toBeNull();
  });
});

describe('rolesForRow', () => {
  it('maps three prices to 1X2', () => {
    const r = rolesForRow([1.19, 7.2, 12.0]);
    expect(r?.marketType).toBe('match_winner');
    expect(r?.odds).toEqual({ home: 1.19, draw: 7.2, away: 12 });
  });

  it('maps two prices to 12', () => {
    const r = rolesForRow([1.17, 7.2]);
    expect(r?.marketType).toBe('match_winner_no_draw');
    expect(r?.odds).toEqual({ home: 1.17, away: 7.2 });
  });

  it('rejects any other width', () => {
    expect(rolesForRow([1.5])).toBeNull();
    expect(rolesForRow([1.5, 2, 3, 4])).toBeNull();
  });
});

describe('outcomesFor', () => {
  it('declares the full outcome set per market type', () => {
    expect(outcomesFor('match_winner')).toEqual(['home', 'draw', 'away']);
    expect(outcomesFor('match_winner_no_draw')).toEqual(['home', 'away']);
  });
});

describe('rowsToQuotes', () => {
  const rows: RawMarketRow[] = [
    {
      title: 'Benfica v Celik',
      participants: ['Benfica', 'Celik'],
      values: [1.19, 7.2, 12.0],
      league: null,
      startTime: null,
    },
    {
      title: 'Benfica v Celik',
      participants: ['Benfica', 'Celik'],
      values: [1.19, 7.2, 12.0],
      league: null,
      startTime: null,
    },
  ];

  it('expands a 1X2 row into three quotes', () => {
    const out = rowsToQuotes(rows.slice(0, 1), (a) => a) as Array<{ role: string; price: number }>;
    expect(out).toHaveLength(3);
    expect(out.map((o) => o.role)).toEqual(['home', 'draw', 'away']);
    expect(out[0]!.price).toBeCloseTo(1.19, 10);
  });

  it('dedupes repeated DOM rows for the same market', () => {
    const out = rowsToQuotes(rows, (a) => a);
    expect(out).toHaveLength(3);
  });

  it('assigns a stable event id from the participants', () => {
    const out = rowsToQuotes(rows.slice(0, 1), (a) => a) as Array<{ eventId: string }>;
    expect(out[0]!.eventId).toBe('ev_benfica_vs_celik');
  });

  it('skips rows of an unusable width', () => {
    const out = rowsToQuotes(
      [{ title: 'X v Y', participants: ['X', 'Y'], values: [1.5], league: null, startTime: null }],
      (a) => a,
    );
    expect(out).toHaveLength(0);
  });
});