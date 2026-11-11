import { describe, expect, it } from 'vitest';
import {
  parseWinlineCards,
  winlineSlug,
  winlineSport,
  winlineStartTime,
  type WinlineCard,
} from './winline.js';

const NOW = new Date('2026-10-28T12:00:00.000Z');

const CARD: WinlineCard = {
  id: '17030647',
  names: ['Наполи', 'Интер'],
  timeText: 'через 02:06',
  sportSlug: 'football',
  odds: ['2.30', '3.40', '3.10'],
  isLive: false,
  eventPath: '/nearest/event/17030647',
};

const VIRTUAL_CARD: WinlineCard = {
  ...CARD,
  id: '17030648',
  names: ['Ливерпуль (Uruchi)', 'Реал М (Fantazer)'],
  sportSlug: 'cyber-football',
  odds: ['4.90', '5.35', '1.45'],
  eventPath: '/nearest/event/17030648',
};

const ESPORTS_CARD: WinlineCard = {
  ...CARD,
  id: '17030649',
  names: ['NAVI', 'G2'],
  sportSlug: 'cybersport',
  odds: ['1.80', '2.00'],
  eventPath: '/nearest/event/17030649',
};

describe('Winline card parsing', () => {
  it('reads a countdown as a future kickoff', () => {
    expect(winlineStartTime('через 02:06', NOW)).toBe('2026-10-28T12:02:06.000Z');
  });

  it('reads tomorrow and explicit dates', () => {
    const tomorrow = winlineStartTime('Завтра 11:00', NOW)!;
    expect(tomorrow.slice(0, 10)).toBe('2026-10-29');
    // Compared as a local wall clock, so the test does not depend on the host TZ.
    const expected = new Date(2026, 9, 30, 18, 45).toISOString();
    expect(winlineStartTime('30.10 18:45', NOW)).toBe(expected);
  });

  it('marks virtual cyber products separately from real sports', () => {
    expect(winlineSport('cyber-football')).toBe('virtual');
    expect(winlineSport('football')).toBe('soccer');
    expect(winlineSport('hockey')).toBe('ice-hockey');
    expect(winlineSport('cybersport')).toBe('esports');
    expect(winlineSport('unknown-thing')).toBeNull();
  });

  it('drops virtual nickname fixtures and keeps real esports', () => {
    expect(parseWinlineCards([VIRTUAL_CARD], NOW)).toEqual([]);
    const football = parseWinlineCards([CARD], NOW);
    expect(football[0]!.metadata?.sport).toBe('soccer');
    const esports = parseWinlineCards([ESPORTS_CARD], NOW);
    expect(esports).toHaveLength(2);
    expect(esports[0]!.metadata?.sport).toBe('esports');
  });

  it('emits a full 1X2 with the real teams and a deep link', () => {
    const quotes = parseWinlineCards([CARD], NOW);
    expect(quotes).toHaveLength(3);
    expect(quotes.map((q) => q.rawOutcomeLabel)).toEqual(['Home', 'Draw', 'Away']);
    expect(quotes.map((q) => q.rawValue)).toEqual([2.3, 3.4, 3.1]);
    expect(quotes[0]!.rawEventTitle).toBe('Наполи - Интер');
    expect(quotes[0]!.metadata?.sport).toBe('soccer');
    expect(quotes[0]!.metadata?.startTime).toBe('2026-10-28T12:02:06.000Z');
    expect(quotes[0]!.eventUrl).toBe('https://winline.ru/nearest/event/17030647');
  });

  it('skips live cards and started matches', () => {
    expect(parseWinlineCards([{ ...CARD, isLive: true }], NOW)).toEqual([]);
    const past = winlineStartTime('10:00', NOW)!;
    expect(Date.parse(past)).toBeGreaterThan(NOW.getTime());
  });

  it('keeps a two-way market without inventing a draw', () => {
    const quotes = parseWinlineCards([{ ...CARD, odds: ['1.90', '1.95'] }], NOW);
    expect(quotes).toHaveLength(2);
    expect(quotes[0]!.metadata?.outcomes).toEqual(['home', 'away']);
  });

  it('builds the real esports route instead of the SPA fallback /event/<id>', () => {
    expect(winlineSlug('Counter-Strike')).toBe('counter-strike');
    const quotes = parseWinlineCards(
      [
        {
          ...ESPORTS_CARD,
          id: '17037835',
          game: 'counter-strike',
          section: 'Counter-Strike | Ranked',
          eventPath: '/stavki/event/17037835',
        },
      ],
      NOW,
    );
    expect(quotes[0]!.eventUrl).toBe(
      'https://winline.ru/stavki/sport/kibersport/counter-strike/ranked/17037835',
    );
  });
});
