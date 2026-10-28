import { describe, expect, it } from 'vitest';
import type { OneWinGroup, OneWinMatch } from './onewin.js';
import { oneWinGroupForSport, oneWinQuotes } from './onewin.js';

const groups: OneWinGroup[] = [
  {
    name: 'Winner (incl. OT)',
    isBase: true,
    oddsList: [
      { cf: 1.34, outcome: '2', name: 'Philadelphia 76ers', status: 1 },
      { cf: 3.18, outcome: '1', name: 'Indiana Pacers', status: 1 },
    ],
  },
  {
    name: 'Full time result',
    isBase: true,
    oddsList: [
      { cf: 1.97, outcome: '1', name: 'CSKA Moscow', status: 1 },
      { cf: 3.7, outcome: 'x', name: 'Draw', status: 1 },
      { cf: 3.75, outcome: '2', name: 'Lokomotiv Moscow', status: 1 },
    ],
  },
];

function match(overrides: Partial<OneWinMatch> = {}): OneWinMatch {
  return {
    id: 41585415,
    name: 'CSKA Moscow - Lokomotiv Moscow',
    slug: 'cska-moscow-vs-lokomotiv-moscow',
    startAt: 1793228400,
    service: 'PREMATCH',
    homeTeam: { name: 'CSKA Moscow' },
    awayTeam: { name: 'Lokomotiv Moscow' },
    sport: { slug: 'football' },
    tournament: { slug: 'russia-premier-league' },
    ...overrides,
  };
}

const now = new Date('2026-10-28T12:00:00Z');

describe('1win base group selection', () => {
  it('uses Full time result for soccer', () => {
    expect(oneWinGroupForSport(groups, 'soccer')?.name).toBe('Full time result');
  });

  it('uses Winner for basketball and tennis', () => {
    expect(oneWinGroupForSport(groups, 'basketball')?.name).toBe('Winner (incl. OT)');
    expect(oneWinGroupForSport(groups, 'tennis')?.name).toBe('Winner (incl. OT)');
  });

  it('keeps regulation-time 1X2 for ice hockey', () => {
    expect(oneWinGroupForSport(groups, 'ice-hockey')?.name).toBe('Full time result');
  });

  it('returns null without a usable base group', () => {
    expect(oneWinGroupForSport([], 'soccer')).toBeNull();
    expect(
      oneWinGroupForSport([{ name: 'Full time result', isBase: false, oddsList: [] }], 'soccer'),
    ).toBeNull();
  });
});

describe('1win event -> quotes', () => {
  it('emits a role-tagged 1X2 in roubles', () => {
    const quotes = oneWinQuotes(match(), { matchId: 41585415, oddsGroups: groups }, 'soccer', now);
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Draw', 'Away']);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([1.97, 3.7, 3.75]);
    expect(quotes[0]!.currency).toBe('RUB');
    expect(quotes[0]!.eventUrl).toBe(
      'https://1win.com/betting/match/sport/cska-moscow-vs-lokomotiv-moscow-41585415',
    );
    expect(quotes[0]!.metadata?.outcomes).toEqual(['home', 'draw', 'away']);
    expect(quotes[2]!.side).toBe('no');
  });

  it('emits a two-way moneyline without a draw', () => {
    const event = match({
      id: 42120177,
      slug: 'indiana-pacers-vs-philadelphia-76ers',
      homeTeam: { name: 'Indiana Pacers' },
      awayTeam: { name: 'Philadelphia 76ers' },
      sport: { slug: 'basketball' },
    });
    const quotes = oneWinQuotes(event, { matchId: 42120177, oddsGroups: groups }, 'basketball', now);
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([3.18, 1.34]);
    expect(quotes[0]!.metadata?.outcomes).toEqual(['home', 'away']);
  });

  it('drops a match that already started', () => {
    const past = match({ startAt: 1793000000 });
    expect(oneWinQuotes(past, { oddsGroups: groups }, 'soccer', now)).toEqual([]);
  });

  it('drops a disabled outcome', () => {
    const disabled: OneWinGroup[] = [
      {
        name: 'Full time result',
        isBase: true,
        oddsList: [
          { cf: 1.97, outcome: '1', status: 0 },
          { cf: 3.7, outcome: 'x', status: 1 },
          { cf: 3.75, outcome: '2', status: 1 },
        ],
      },
    ];
    expect(oneWinQuotes(match(), { oddsGroups: disabled }, 'soccer', now)).toEqual([]);
  });
});
