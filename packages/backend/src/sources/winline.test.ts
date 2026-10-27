import { describe, expect, it } from 'vitest';
import { parseWinlineCards, winlineSport, winlineStartTime, type WinlineCard } from './winline.js';

const NOW = new Date('2026-10-28T12:00:00.000Z');

const CARD: WinlineCard = {
  id: '17030647',
  names: ['Ливерпуль (Uruchi)', 'Реал М (Fantazer)'],
  timeText: 'через 02:06',
  sportSlug: 'cyber-football',
  odds: ['4.90', '5.35', '1.45'],
  isLive: false,
  eventPath: '/nearest/event/17030647',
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

  it('maps cyber products to esports and normal sports normally', () => {
    expect(winlineSport('cyber-football')).toBe('esports');
    expect(winlineSport('football')).toBe('soccer');
    expect(winlineSport('hockey')).toBe('ice-hockey');
    expect(winlineSport('unknown-thing')).toBeNull();
  });

  it('treats a nickname fixture as esports, not football', () => {
    const cyber = parseWinlineCards([CARD], NOW);
    expect(cyber[0]!.metadata?.sport).toBe('esports');
    const real = parseWinlineCards([
      { ...CARD, names: ['Ливерпуль', 'Реал Мадрид'], sportSlug: 'football' },
    ], NOW);
    expect(real[0]!.metadata?.sport).toBe('soccer');
  });

  it('emits a full 1X2 with the real teams and a deep link', () => {
    const quotes = parseWinlineCards([CARD], NOW);
    expect(quotes).toHaveLength(3);
    expect(quotes.map((q) => q.rawOutcomeLabel)).toEqual(['Home', 'Draw', 'Away']);
    expect(quotes.map((q) => q.rawValue)).toEqual([4.9, 5.35, 1.45]);
    expect(quotes[0]!.rawEventTitle).toBe('Ливерпуль (Uruchi) - Реал М (Fantazer)');
    expect(quotes[0]!.metadata?.sport).toBe('esports');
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
});
