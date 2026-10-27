import { describe, expect, it } from 'vitest';
import { csgoStartTime, parseCsgoRows, type CsgoRow } from './csgopositive.js';

const NOW = new Date('2026-10-28T01:00:00.000Z');

/** Row copied from the live DOM (Off Chops vs NEXVOID, DFRAG BO3). */
const ROW: CsgoRow = {
  id: '233917',
  home: 'Off Chops',
  away: 'NEXVOID',
  homeOdds: '2.406',
  awayOdds: '1.481',
  start: '10/28/2026 06:00:00',
  tournament: 'DFRAG',
  game: 'csgo_event',
};

describe('CSGOPositive rows', () => {
  it('parses the data-start stamp as UTC', () => {
    expect(csgoStartTime('10/28/2026 06:00:00')).toBe('2026-10-28T06:00:00.000Z');
    expect(csgoStartTime('nonsense')).toBeNull();
  });

  it('emits a two-way winner with decimal odds and the tournament', () => {
    const quotes = parseCsgoRows([ROW], NOW);
    expect(quotes).toHaveLength(2);
    expect(quotes.map((q) => q.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes.map((q) => q.rawValue)).toEqual([2.406, 1.481]);
    expect(quotes[0]!.rawEventTitle).toBe('Off Chops - NEXVOID');
    expect(quotes[0]!.metadata?.sport).toBe('esports');
    expect(quotes[0]!.metadata?.league).toBe('DFRAG');
    expect(quotes[0]!.metadata?.competitorName).toBe('Off Chops');
    expect(quotes[1]!.metadata?.competitorName).toBe('NEXVOID');
    expect(quotes[0]!.externalEventId).toBe('csgopositive_233917');
  });

  it('drops started matches and broken prices', () => {
    expect(parseCsgoRows([{ ...ROW, start: '10/27/2026 20:00:00' }], NOW)).toEqual([]);
    expect(parseCsgoRows([{ ...ROW, homeOdds: '-' }], NOW)).toEqual([]);
  });
});
