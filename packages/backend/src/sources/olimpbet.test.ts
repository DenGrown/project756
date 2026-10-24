import { describe, expect, it } from 'vitest';
import { eventToQuotes, resultOutcomes, type OlimpEvent } from './olimpbet.js';

/**
 * Shape copied from the live Olimpbet line (the site's own /api/v4/0/line
 * payload): the full-time result is the RESULT table with П1/Х/П2 short names,
 * and the English title lives in names["2"].
 */
const EVENT: OlimpEvent = {
  id: '86130083',
  sportId: '1',
  competitionId: '8337793',
  competitionName: 'UEFA Champions League',
  startDateTime: Math.floor(Date.parse('2026-10-28T20:00:00.000Z') / 1000),
  names: { '0': 'Галатасарай - Штутгарт', '2': 'Galatasaray - Stuttgart' },
  name: 'Галатасарай - Штутгарт',
  team1Name: 'Галатасарай',
  team2Name: 'Штутгарт',
  state: 'OPEN',
  outcomes: [
    { id: 'a', tableType: 'RESULT', shortName: 'П1', probability: '2.26', unprocessedName: 'Галатасарай' },
    { id: 'b', tableType: 'RESULT', shortName: 'Х', probability: '3.40', unprocessedName: 'Ничья' },
    { id: 'c', tableType: 'RESULT', shortName: 'П2', probability: '3.10', unprocessedName: 'Штутгарт' },
    { id: 'd', tableType: 'HANDICAP', shortName: 'Ф1', probability: '1.90', unprocessedName: 'Галатасарай' },
  ],
};

const NOW = new Date('2026-10-24T10:00:00.000Z');

describe('Olimpbet line parsing', () => {
  it('maps П1/Х/П2 to home/draw/away and ignores the handicap table', () => {
    const outcomes = resultOutcomes(EVENT, ['Galatasaray', 'Stuttgart']);
    expect(outcomes.home?.probability).toBe('2.26');
    expect(outcomes.draw?.probability).toBe('3.40');
    expect(outcomes.away?.probability).toBe('3.10');
    expect(Object.keys(outcomes).sort()).toEqual(['away', 'draw', 'home']);
  });

  it('emits English team names and a full 1X2 basket', () => {
    const quotes = eventToQuotes(EVENT, 'Soccer', 'UEFA Champions League', NOW);
    expect(quotes).toHaveLength(3);
    expect(quotes[0]!.rawEventTitle).toBe('Galatasaray - Stuttgart');
    expect(quotes.map((q) => q.rawValue)).toEqual([2.26, 3.4, 3.1]);
    expect(quotes.map((q) => q.rawOutcomeLabel)).toEqual(['Home', 'Draw', 'Away']);
    expect(quotes[0]!.metadata?.competitorName).toBe('Galatasaray');
    expect(quotes[2]!.metadata?.competitorName).toBe('Stuttgart');
    expect(quotes[0]!.metadata?.sport).toBe('soccer');
    expect(quotes[0]!.metadata?.league).toBe('UEFA Champions League');
  });

  it('drops started events and closed states', () => {
    expect(eventToQuotes(EVENT, 'Soccer', 'UCL', new Date('2026-10-28T21:00:00.000Z'))).toEqual([]);
    expect(eventToQuotes({ ...EVENT, state: 'CLOSED' }, 'Soccer', 'UCL', NOW)).toEqual([]);
  });

  it('drops team-statistics events that reuse the fixture title', () => {
    const stats: OlimpEvent = {
      ...EVENT,
      id: '86130384',
      names: { '2': 'Yellow Cards Arsenal - Yellow Cards Everton' },
      name: 'Yellow Cards Arsenal - Yellow Cards Everton',
    };
    expect(eventToQuotes(stats, 'Soccer', 'England. Premier League. Statistics', NOW)).toEqual([]);
    const corners: OlimpEvent = {
      ...EVENT,
      id: '86117772',
      names: { '2': 'Arsenal (corners) - Everton (corners)' },
    };
    expect(eventToQuotes(corners, 'Soccer', 'England. Premier League', NOW)).toEqual([]);
  });

  it('does not invent a draw for a two-way result', () => {
    const twoWay: OlimpEvent = {
      ...EVENT,
      outcomes: [
        { id: 'a', tableType: 'RESULT', shortName: 'П1', probability: '1.9' },
        { id: 'c', tableType: 'RESULT', shortName: 'П2', probability: '1.95' },
      ],
    };
    const quotes = eventToQuotes(twoWay, 'Basketball', 'Euroleague', NOW);
    expect(quotes).toHaveLength(2);
    expect(quotes[0]!.metadata?.outcomes).toEqual(['home', 'away']);
    expect(quotes[0]!.metadata?.sport).toBe('basketball');
  });
});
