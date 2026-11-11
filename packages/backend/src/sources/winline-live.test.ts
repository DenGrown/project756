import { describe, expect, it } from 'vitest';
import { parseWinlineLiveCards } from './winline-live.js';
import type { WinlineCard } from './winline.js';

const NOW = new Date('2026-11-08T17:30:00.000Z');

const LIVE_CARD: WinlineCard = {
  id: '69739684',
  names: ['SAW Youngsters', 'MASONIC'],
  timeText: '3rd map',
  sportSlug: 'cybersport',
  game: 'counter-strike',
  section: 'Counter-Strike | CCT EU',
  odds: ['2.25', '1.57'],
  oddsColumns: ['2.25', '1.57'],
  isLive: true,
  eventPath: '/stavki/event/69739684',
};

describe('Winline live card parsing', () => {
  it('emits a two-way live market with live metadata and a live deep link', () => {
    const quotes = parseWinlineLiveCards([LIVE_CARD], NOW);
    expect(quotes).toHaveLength(2);
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([2.25, 1.57]);
    expect(quotes.map((quote) => quote.side)).toEqual(['yes', 'no']);
    expect(quotes[0]!.rawEventTitle).toBe('SAW Youngsters - MASONIC');
    expect(quotes[0]!.rawMarketTitle).toBe('Match Winner (12)');
    expect(quotes[0]!.eventUrl).toBe('https://winline.ru/live/event/69739684');
    expect(quotes[0]!.metadata).toMatchObject({
      sport: 'esports',
      esportsGame: 'cs2',
      league: 'CCT EU',
      startTime: null,
      isLive: true,
      observedAt: NOW.toISOString(),
      outcomes: ['home', 'away'],
      livePeriod: '3rd map',
    });
  });

  it('keeps a genuine three-way live market and its draw', () => {
    const quotes = parseWinlineLiveCards(
      [{
        ...LIVE_CARD,
        id: '17115269',
        names: ['PUCKCHAMP', 'INNER CIRCLE'],
        game: undefined,
        section: 'DOTA 2 | DreamLeague, Division 2',
        odds: ['6.15', '3.20', '1.08'],
        oddsColumns: ['6.15', '3.20', '1.08'],
      }],
      NOW,
    );
    expect(quotes).toHaveLength(3);
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Draw', 'Away']);
    expect(quotes[0]!.rawMarketTitle).toBe('Match Winner (1X2)');
    expect(quotes[0]!.metadata?.esportsGame).toBe('dota-2');
    expect(quotes[0]!.metadata?.outcomes).toEqual(['home', 'draw', 'away']);
  });

  it('skips a market when one column is suspended instead of inventing a side', () => {
    const quotes = parseWinlineLiveCards(
      [{
        ...LIVE_CARD,
        odds: ['9.50'],
        oddsColumns: ['9.50', '-'],
      }],
      NOW,
    );
    expect(quotes).toEqual([]);
  });

  it('skips a three-way market with a suspended draw', () => {
    const quotes = parseWinlineLiveCards(
      [{
        ...LIVE_CARD,
        odds: ['2.00', '4.00'],
        oddsColumns: ['2.00', '-', '4.00'],
      }],
      NOW,
    );
    expect(quotes).toEqual([]);
  });

  it('never turns a prematch or a non-esports card into a live quote', () => {
    expect(parseWinlineLiveCards([{ ...LIVE_CARD, isLive: false }], NOW)).toEqual([]);
    expect(parseWinlineLiveCards([{ ...LIVE_CARD, sportSlug: 'football' }], NOW)).toEqual([]);
    expect(parseWinlineLiveCards([{
      ...LIVE_CARD,
      names: ['Liverpool (Uruchi)', 'Real M (Fantazer)'],
      sportSlug: 'cyber-football',
    }], NOW)).toEqual([]);
  });

  it('falls back to numeric labels for a card without column placeholders', () => {
    const quotes = parseWinlineLiveCards(
      [{
        ...LIVE_CARD,
        game: undefined,
        section: 'DOTA 2 | DreamLeague, Division 2',
        odds: ['1.80', '2.00'],
        oddsColumns: undefined,
      }],
      NOW,
    );
    expect(quotes).toHaveLength(2);
    expect(quotes[0]!.metadata?.esportsGame).toBe('dota-2');
  });

  it('deduplicates nothing at the parser level but keeps stable outcome ids', () => {
    const first = parseWinlineLiveCards([LIVE_CARD], NOW);
    const second = parseWinlineLiveCards([LIVE_CARD], NOW);
    expect(first.map((quote) => quote.externalOutcomeId))
      .toEqual(second.map((quote) => quote.externalOutcomeId));
    expect(new Set(first.map((quote) => quote.externalOutcomeId)).size).toBe(2);
  });
});
