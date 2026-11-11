import { describe, expect, it } from 'vitest';
import { parsePari, pariRowToQuotes, pariSportSlug, rootSport, type PariPayload } from './pari.js';

/**
 * Shape copied from the live PARI /events/listBase?lang=en packet: events carry
 * a tournament "segment" id (not the root sport), factors live separately and
 * the full-time result is 921/922/923.
 */
const PAYLOAD: PariPayload = {
  sports: [
    { id: 1, kind: 'sport', name: 'Football' },
    { id: 11934, parentId: 1, kind: 'segment', name: 'Russia' },
    { id: 11935, parentId: 11934, kind: 'segment', name: 'Russia. Premier League. Season 26/27' },
    { id: 3, kind: 'sport', name: 'Basketball' },
    { id: 29086, kind: 'sport', name: 'Esports' },
    { id: 37145, kind: 'sport', name: 'Mix. Fights' },
  ],
  events: [
    {
      id: 68893540,
      sportId: 11935,
      team1: 'Akron Tolyatti',
      team2: 'Dynamo Moscow',
      startTime: Math.floor(Date.parse('2026-10-28T16:00:00.000Z') / 1000),
      place: 'line',
    },
    {
      id: 1,
      sportId: 11935,
      team1: 'Old Match',
      team2: 'Past',
      startTime: Math.floor(Date.parse('2026-10-01T16:00:00.000Z') / 1000),
      place: 'line',
    },
    {
      id: 2,
      sportId: 11935,
      team1: 'Live Match',
      team2: 'Now',
      startTime: Math.floor(Date.parse('2026-10-28T16:00:00.000Z') / 1000),
      place: 'live',
    },
  ],
  customFactors: [
    { e: 68893540, factors: [{ f: 921, v: 5.2 }, { f: 922, v: 4.15 }, { f: 923, v: 1.63 }, { f: 989, v: 1.45, p: 150 }] },
    { e: 1, factors: [{ f: 921, v: 2 }, { f: 922, v: 3 }, { f: 923, v: 4 }] },
    { e: 2, factors: [{ f: 921, v: 2 }, { f: 922, v: 3 }, { f: 923, v: 4 }] },
  ],
};

const NOW = new Date('2026-10-24T10:00:00.000Z');

describe('PARI line parsing', () => {
  it('resolves the root sport through tournament segments', () => {
    const sports = new Map(PAYLOAD.sports!.map((s) => [s.id, s]));
    expect(rootSport(sports, 11935)?.name).toBe('Football');
    expect(pariSportSlug('Mix. Fights')).toBe('mixed-martial-arts');
    expect(pariSportSlug('Football')).toBe('soccer');
  });

  it('keeps only prematch events with a full 1X2 and the right teams', () => {
    const rows = parsePari(PAYLOAD, NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.event.team1).toBe('Akron Tolyatti');
    expect(rows[0]!.sport).toBe('soccer');
    expect(rows[0]!.league).toBe('Russia. Premier League. Season 26/27');
    expect(rows[0]!.roles).toEqual({ home: 5.2, away: 1.63, draw: 4.15 });
  });

  it('emits home/draw/away quotes with the real team behind each role', () => {
    const quotes = pariRowToQuotes(parsePari(PAYLOAD, NOW)[0]!);
    expect(quotes).toHaveLength(3);
    expect(quotes.map((q) => q.rawValue)).toEqual([5.2, 4.15, 1.63]);
    expect(quotes[0]!.rawEventTitle).toBe('Akron Tolyatti - Dynamo Moscow');
    expect(quotes[0]!.metadata?.competitorName).toBe('Akron Tolyatti');
    expect(quotes[2]!.metadata?.competitorName).toBe('Dynamo Moscow');
    expect(quotes[0]!.metadata?.outcomes).toEqual(['home', 'draw', 'away']);
    expect(quotes[0]!.externalEventId).toBe('pari_68893540');
    expect(quotes[0]!.eventUrl).toBe(
      'https://pari.ru/sports/football/category/football/11935/68893540',
    );
  });

  it('drops player-prop comparison events instead of merging them with the match', () => {
    const payload: PariPayload = {
      sports: [
        { id: 6, kind: 'sport', name: 'American football', alias: 'am-football' },
        {
          id: 96284,
          parentId: 6,
          kind: 'segment',
          name: 'NFL. Recieving yards comparisons',
        },
      ],
      events: [
        {
          id: 69427620,
          sportId: 96284,
          team1: 'Tucker Kraft (Green Bay Packers)',
          team2: 'Tommy Tremble (Carolina Panthers)',
          startTime: Math.floor(Date.parse('2026-10-30T00:15:00.000Z') / 1000),
          place: 'line',
        },
      ],
      customFactors: [
        {
          e: 69427620,
          factors: [{ f: 921, v: 1.14 }, { f: 923, v: 4.6 }],
        },
      ],
    };
    expect(parsePari(payload, new Date('2026-10-29T00:00:00.000Z'))).toEqual([]);
  });

  it('builds the exact PARI event URL from the root sport alias', () => {
    const payload: PariPayload = {
      sports: [
        { id: 6, kind: 'sport', name: 'American football', alias: 'am-football' },
        { id: 13178, parentId: 6, kind: 'segment', name: 'NFL. Regular season' },
      ],
      events: [
        {
          id: 69330219,
          sportId: 13178,
          team1: 'Green Bay Packers',
          team2: 'Carolina Panthers',
          startTime: Math.floor(Date.parse('2026-10-30T00:15:00.000Z') / 1000),
          place: 'line',
        },
      ],
      customFactors: [
        { e: 69330219, factors: [{ f: 921, v: 1.5 }, { f: 922, v: 2.5 }, { f: 923, v: 3.5 }] },
      ],
    };
    const row = parsePari(payload, new Date('2026-10-29T00:00:00.000Z'))[0]!;
    expect(row.sportAlias).toBe('am-football');
    expect(row.categorySlug).toBe('americanfootball');
    const quotes = pariRowToQuotes(row);
    expect(quotes[0]!.eventUrl).toBe(
      'https://pari.ru/sports/am-football/category/americanfootball/13178/69330219',
    );
    expect(pariRowToQuotes(row, 'fonbet')[0]!.eventUrl).toBe(
      'https://fon.bet/sports/am-football/category/americanfootball/13178/69330219',
    );
  });

  it('ignores factors that carry a line parameter (handicaps)', () => {
    // 989 has p=150 and must not be read as a moneyline; only 921/923 count.
    const rows = parsePari(PAYLOAD, NOW);
    expect(rows[0]!.roles.home).toBe(5.2);
    expect(Object.keys(rows[0]!.roles).sort()).toEqual(['away', 'draw', 'home']);
  });

  it('drops placeholder bracket events such as "Home - Away"', () => {
    const placeholder: PariPayload = {
      ...PAYLOAD,
      events: [
        {
          id: 999,
          sportId: 11935,
          team1: 'Home',
          team2: 'Away',
          startTime: Math.floor(Date.parse('2026-10-28T16:00:00.000Z') / 1000),
          place: 'line',
        },
      ],
      customFactors: [{ e: 999, factors: [{ f: 921, v: 1.3 }, { f: 922, v: 11 }, { f: 923, v: 4.4 }] }],
    };
    expect(parsePari(placeholder, NOW)).toEqual([]);
  });

  it('can be emitted for Fonbet, which runs the same packet', () => {
    const quotes = pariRowToQuotes(parsePari(PAYLOAD, NOW)[0]!, 'fonbet');
    expect(quotes[0]!.sourceId).toBe('fonbet');
    expect(quotes[0]!.externalEventId).toBe('fonbet_68893540');
  });

  it('keeps a two-way sport without inventing a draw', () => {
    const twoWay: PariPayload = {
      ...PAYLOAD,
      customFactors: [{ e: 68893540, factors: [{ f: 921, v: 1.9 }, { f: 923, v: 1.95 }] }],
    };
    const quotes = pariRowToQuotes(parsePari(twoWay, NOW)[0]!);
    expect(quotes).toHaveLength(2);
    expect(quotes[0]!.metadata?.outcomes).toEqual(['home', 'away']);
  });
});
