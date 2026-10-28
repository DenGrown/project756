import { describe, expect, it } from 'vitest';
import type { CloudbetEvent, CloudbetMarket } from './cloudbet.js';
import {
  cloudbetEventToQuotes,
  cloudbetEventUrl,
  cloudbetMatchSelections,
} from './cloudbet.js';

describe('Cloudbet submarket selection', () => {
  it('prefers the full-time market over a half', () => {
    const market: CloudbetMarket = {
      submarkets: {
        'period=1h': { selections: [{ outcome: 'home', price: 2.1 }] },
        'period=ft': { selections: [{ outcome: 'home', price: 1.8 }] },
      },
    };
    expect(cloudbetMatchSelections(market)).toEqual([{ outcome: 'home', price: 1.8 }]);
  });

  it('reads basketball overtime+full-time as the match market', () => {
    const market: CloudbetMarket = {
      submarkets: {
        'period=1h': { selections: [{ outcome: 'home', price: 2 }] },
        'period=ot&period=ft': { selections: [{ outcome: 'home', price: 1.7 }] },
      },
    };
    expect(cloudbetMatchSelections(market)).toEqual([{ outcome: 'home', price: 1.7 }]);
  });

  it('falls back to the tennis default submarket', () => {
    const market: CloudbetMarket = {
      submarkets: {
        'period=default&period=wo&period=set1': {
          selections: [{ outcome: 'away', price: 1.33 }],
        },
      },
    };
    expect(cloudbetMatchSelections(market)).toEqual([{ outcome: 'away', price: 1.33 }]);
  });

  it('returns nothing without a market', () => {
    expect(cloudbetMatchSelections(undefined)).toEqual([]);
    expect(cloudbetMatchSelections({})).toEqual([]);
  });
});

describe('Cloudbet deep link', () => {
  it('strips the sport prefix from the competition key', () => {
    expect(cloudbetEventUrl('soccer', 'soccer-england-premier-league', 36836625)).toBe(
      'https://www.cloudbet.com/en/sports/soccer/england-premier-league/36836625',
    );
    expect(cloudbetEventUrl('tennis', 'tennis-atp-atp-basel', 7)).toBe(
      'https://www.cloudbet.com/en/sports/tennis/atp-atp-basel/7',
    );
  });
});

function matchEvent(overrides: Partial<CloudbetEvent> = {}): CloudbetEvent {
  return {
    id: 36836625,
    home: { name: 'Chelsea' },
    away: { name: 'Manchester United' },
    startTime: '2026-10-28T13:00:00Z',
    status: 'TRADING',
    markets: {
      'soccer.match_odds': {
        submarkets: {
          'period=ft': {
            selections: [
              { outcome: 'home', price: 1.81, maxStake: 846.913, status: 'SELECTION_ENABLED' },
              { outcome: 'draw', price: 3.9, maxStake: 236.551, status: 'SELECTION_ENABLED' },
              { outcome: 'away', price: 4.1, maxStake: 221.29, status: 'SELECTION_ENABLED' },
            ],
          },
        },
      },
    },
    ...overrides,
  };
}

const competition = {
  key: 'soccer-england-premier-league',
  name: 'Premier League',
  eventCount: 1,
};
const now = new Date('2026-10-28T12:00:00Z');

describe('Cloudbet event -> quotes', () => {
  it('emits a role-tagged 1X2 with prices and max stake', () => {
    const quotes = cloudbetEventToQuotes(matchEvent(), 'soccer', competition, now);
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Draw', 'Away']);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([1.81, 3.9, 4.1]);
    const first = quotes[0]!;
    expect(first.eventUrl).toBe(
      'https://www.cloudbet.com/en/sports/soccer/england-premier-league/36836625',
    );
    expect(first.metadata?.maxStake).toBe(846.913);
    expect(first.metadata?.sport).toBe('soccer');
    expect(first.metadata?.outcomes).toEqual(['home', 'draw', 'away']);
    expect(quotes[2]!.side).toBe('no');
  });

  it('drops an event that already started', () => {
    const past = matchEvent({ startTime: '2026-10-28T11:00:00Z' });
    expect(cloudbetEventToQuotes(past, 'soccer', competition, now)).toEqual([]);
  });

  it('drops a suspended event', () => {
    const suspended = matchEvent({ status: 'SUSPENDED' });
    expect(cloudbetEventToQuotes(suspended, 'soccer', competition, now)).toEqual([]);
  });

  it('drops a disabled selection', () => {
    const event = matchEvent();
    const selections =
      event.markets!['soccer.match_odds']!.submarkets!['period=ft']!.selections!;
    selections[1]!.status = 'SELECTION_DISABLED';
    const quotes = cloudbetEventToQuotes(event, 'soccer', competition, now);
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes.map((quote) => quote.metadata?.outcomes)).toEqual([
      ['home', 'away'],
      ['home', 'away'],
    ]);
  });

  it('drops a market with no prices', () => {
    const event = matchEvent({
      markets: { 'soccer.match_odds': { submarkets: {} } },
    });
    expect(cloudbetEventToQuotes(event, 'soccer', competition, now)).toEqual([]);
  });

  it('drops a virtual football league', () => {
    const virtual = {
      key: 'soccer-virtual-virtual-football-champions-cup',
      name: 'Virtual Football Champions Cup',
      eventCount: 1,
    };
    expect(cloudbetEventToQuotes(matchEvent(), 'soccer', virtual, now)).toEqual([]);
  });
});
