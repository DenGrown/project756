import { describe, expect, it } from 'vitest';
import { parseStakeDate, stakeRowsToQuotes } from './stake.js';

const now = new Date(2026, 9, 29, 12, 0, 0);

describe('Stake date parsing', () => {
  it('reads a weekday date with a 12-hour clock', () => {
    const parsed = parseStakeDate('Sat, Oct 31 1:00 AM', now);
    expect(parsed).not.toBeNull();
    expect(new Date(parsed!).getTime()).toBe(new Date(2026, 9, 31, 1, 0, 0).getTime());
  });

  it('reads today and tomorrow', () => {
    expect(parseStakeDate('Today 21:00', now)).toBe(new Date(2026, 9, 29, 21, 0, 0).toISOString());
    expect(parseStakeDate('Tomorrow 18:30', now)).toBe(
      new Date(2026, 9, 30, 18, 30, 0).toISOString(),
    );
  });

  it('returns null without a time', () => {
    expect(parseStakeDate('Sat, Oct 31', now)).toBeNull();
  });
});

const baseRow = {
  href: '/sports/soccer/argentina/superliga/46797920-huracan-tigre',
  title: 'Huracan - Tigre',
  date: 'Sat, Oct 31 1:00 AM',
};

describe('Stake rows -> quotes', () => {
  it('emits a three-way soccer 1X2 with a deep link', () => {
    const quotes = stakeRowsToQuotes(
      [
        {
          ...baseRow,
          odds: [
            { label: 'Huracan', price: 2.13 },
            { label: 'Draw', price: 2.95 },
            { label: 'Tigre', price: 3.85 },
          ],
        },
      ],
      'soccer',
      now,
    );
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Draw', 'Away']);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([2.13, 2.95, 3.85]);
    expect(quotes[0]!.eventUrl).toBe(
      'https://stake.com/sports/soccer/argentina/superliga/46797920-huracan-tigre',
    );
    expect(quotes[0]!.metadata?.league).toBe('argentina / superliga');
    expect(quotes[2]!.side).toBe('no');
  });

  it('emits a two-way basketball winner', () => {
    const quotes = stakeRowsToQuotes(
      [
        {
          ...baseRow,
          href: '/sports/basketball/usa/nba/46797921-lakers-celtics',
          title: 'Lakers - Celtics',
          odds: [
            { label: 'Lakers', price: 1.8 },
            { label: 'Celtics', price: 2.05 },
          ],
        },
      ],
      'basketball',
      now,
    );
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes[0]!.metadata?.outcomes).toEqual(['home', 'away']);
  });

  it('skips a two-way hockey price instead of comparing it with 1X2', () => {
    const quotes = stakeRowsToQuotes(
      [
        {
          ...baseRow,
          href: '/sports/ice-hockey/usa/nhl/46797922-rangers-bruins',
          title: 'Rangers - Bruins',
          odds: [
            { label: 'Rangers', price: 1.9 },
            { label: 'Bruins', price: 2.0 },
          ],
        },
      ],
      'ice-hockey',
      now,
    );
    expect(quotes).toEqual([]);
  });

  it('drops a past fixture', () => {
    const quotes = stakeRowsToQuotes(
      [
        {
          ...baseRow,
          date: 'Sat, Oct 25 1:00 AM',
          odds: [
            { label: 'Huracan', price: 2.13 },
            { label: 'Draw', price: 2.95 },
            { label: 'Tigre', price: 3.85 },
          ],
        },
      ],
      'soccer',
      now,
    );
    expect(quotes).toEqual([]);
  });
});
