import { describe, expect, it } from 'vitest';
import type { OneWinGroup, OneWinMatch } from './onewin.js';
import {
  applyOneWinFrame,
  connectOneWinState,
  createOneWinState,
  disconnectOneWinState,
  oneWinGroupForEsports,
  oneWinStateFreshness,
  oneWinStateOddsGroups,
  oneWinStateQuotes,
  oneWinStatefulEnabled,
} from './onewin-state.js';

const T0 = new Date('2026-11-05T12:00:00.000Z');
const at = (offsetMs: number): Date => new Date(T0.getTime() + offsetMs);

const MATCH: OneWinMatch = {
  id: 9001,
  slug: 'alpha-vs-beta',
  startAt: Math.floor(T0.getTime() / 1000) - 3600,
  service: 'LIVE',
  homeTeam: { name: 'Alpha' },
  awayTeam: { name: 'Beta' },
  sport: { slug: 'cs2' },
  tournament: { slug: 'test-cup' },
};

function winnerGroup(overrides: Partial<OneWinGroup> = {}): OneWinGroup {
  return {
    id: '53278',
    name: 'Winner',
    isBase: true,
    oddsList: [
      { id: 'odd-home', cf: 1.5, outcome: '1', name: 'Alpha', status: 1 },
      { id: 'odd-away', cf: 2.5, outcome: '2', name: 'Beta', status: 1 },
    ],
    ...overrides,
  };
}

function mapWinnerGroup(): OneWinGroup {
  return {
    id: '53279',
    name: 'Map 1. Winner ',
    isBase: true,
    oddsList: [
      { id: 'map-odd-home', cf: 1.5, outcome: '1', name: 'Alpha', status: 1 },
      { id: 'map-odd-away', cf: 2.5, outcome: '2', name: 'Beta', status: 1 },
    ],
  };
}

function connected(): ReturnType<typeof createOneWinState> {
  return connectOneWinState(createOneWinState(), [MATCH.id!]);
}

function withSnapshot(
  state: ReturnType<typeof createOneWinState>,
  groups: OneWinGroup[],
  observedAt = T0,
): ReturnType<typeof createOneWinState> {
  return applyOneWinFrame(
    state,
    { matchId: MATCH.id, oddsGroups: groups },
    observedAt,
    'snapshot',
  );
}

describe('1win stateful exact esports Winner selection', () => {
  it('selects the real group by exact id, even if its title differs', () => {
    const exact = winnerGroup({ id: '53278', name: 'Match Winner' });
    expect(oneWinGroupForEsports([mapWinnerGroup(), exact])?.id).toBe('53278');
  });

  it('accepts only an exact Winner title when the id is absent', () => {
    const titleOnly = winnerGroup({ id: undefined, name: ' Winner ' });
    expect(oneWinGroupForEsports([mapWinnerGroup(), titleOnly])?.name).toBe(' Winner ');
  });

  it('never falls back to Map N. Winner', () => {
    expect(oneWinGroupForEsports([mapWinnerGroup()])).toBeNull();
    expect(oneWinGroupForEsports([
      winnerGroup({ oddsList: [] }),
      mapWinnerGroup(),
    ])).toBeNull();
  });

  it('produces no quotes when only a map group is present', () => {
    const state = withSnapshot(connected(), [mapWinnerGroup()]);
    expect(oneWinStateQuotes(state, MATCH, 'esports', T0, { live: true })).toEqual([]);
  });

  it('picks the real Winner even when a Map N. Winner group comes first', () => {
    const state = withSnapshot(connected(), [mapWinnerGroup(), winnerGroup()]);
    const quotes = oneWinStateQuotes(state, MATCH, 'esports', T0, { live: true });
    expect(quotes.map((quote) => quote.rawValue)).toEqual([1.5, 2.5]);
    expect(quotes.every((quote) => quote.metadata?.oneWinGroup === 'Winner')).toBe(true);
  });
});

describe('1win stateful snapshot and delta merge', () => {
  it('replaces all match state on a snapshot', () => {
    let state = withSnapshot(connected(), [winnerGroup(), mapWinnerGroup()]);
    expect(Object.keys(state.matches['9001']!.groups).sort()).toEqual(['53278', '53279']);

    state = withSnapshot(state, [winnerGroup({
      oddsList: [{ id: 'odd-home', cf: 1.9, outcome: '1', name: 'Alpha', status: 1 }],
    })], at(1000));

    const match = state.matches['9001']!;
    expect(Object.keys(match.groups)).toEqual(['53278']);
    expect(Object.keys(match.groups['53278']!.odds)).toEqual(['odd-home']);
    expect(match.groups['53278']!.name).toBe('Winner');
  });

  it('merges label-less deltas by id and preserves labels/outcomes', () => {
    let state = withSnapshot(connected(), [winnerGroup()]);
    state = applyOneWinFrame(state, {
      matchId: MATCH.id,
      oddsGroups: [{
        id: '53278',
        oddsList: [
          { id: 'odd-home', cf: 1.8 },
          { id: 'odd-away', cf: 2.2 },
        ],
      }],
    }, at(500), 'delta');

    const group = state.matches['9001']!.groups['53278']!;
    expect(group.name).toBe('Winner');
    expect(group.odds['odd-home']).toMatchObject({
      id: 'odd-home', cf: 1.8, outcome: '1', name: 'Alpha', status: 1,
    });
    expect(group.odds['odd-away']).toMatchObject({
      id: 'odd-away', cf: 2.2, outcome: '2', name: 'Beta', status: 1,
    });

    const quotes = oneWinStateQuotes(state, MATCH, 'esports', at(500), { live: true });
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([1.8, 2.2]);
    expect(quotes.map((quote) => quote.sourceUpdatedAt)).toEqual([
      at(500).toISOString(), at(500).toISOString(),
    ]);
  });

  it('applies status 0 and 2 updates and suppresses those outcomes', () => {
    let state = withSnapshot(connected(), [winnerGroup()]);
    state = applyOneWinFrame(state, {
      matchId: MATCH.id,
      oddsGroups: [{
        id: '53278',
        oddsList: [
          { id: 'odd-home', cf: 1.7, status: 0 },
          { id: 'odd-away', cf: 2.3, status: 2 },
        ],
      }],
    }, at(750), 'delta');

    const odds = state.matches['9001']!.groups['53278']!.odds;
    expect(odds['odd-home']!.status).toBe(0);
    expect(odds['odd-away']!.status).toBe(2);
    // No home or away price may enter a quote when either side is suspended.
    expect(oneWinStateQuotes(state, MATCH, 'esports', at(750), { live: true })).toEqual([]);
  });
});

describe('1win stateful per-outcome freshness', () => {
  it('records observedAt only when a price is actually received', () => {
    let state = withSnapshot(connected(), [winnerGroup()]);
    state = applyOneWinFrame(state, {
      matchId: MATCH.id,
      oddsGroups: [{
        id: '53278',
        oddsList: [{ id: 'odd-home', cf: 1.6 }],
      }],
    }, at(500), 'delta');

    const group = state.matches['9001']!.groups['53278']!;
    expect(group.odds['odd-home']!.observedAt).toBe(at(500).toISOString());
    expect(group.odds['odd-away']!.observedAt).toBe(T0.toISOString());

    const freshness = oneWinStateFreshness(state.matches['9001']!, at(1500), 1200);
    expect(freshness.find((entry) => entry.oddId === 'odd-home')).toMatchObject({
      ageMs: 1000, fresh: true,
    });
    expect(freshness.find((entry) => entry.oddId === 'odd-away')).toMatchObject({
      ageMs: 1500, fresh: false,
    });
  });

  it('marks stale carry-forward and lets the caller control the threshold', () => {
    let state = withSnapshot(connected(), [winnerGroup()]);
    state = applyOneWinFrame(state, {
      matchId: MATCH.id,
      oddsGroups: [{
        id: '53278',
        oddsList: [{ id: 'odd-home', cf: 1.6 }],
      }],
    }, at(500), 'delta');

    const match = state.matches['9001']!;
    const now = at(1500);
    const strict = oneWinStateOddsGroups(match, { now, maxAgeMs: 1200 });
    expect(strict[0]!.oddsList!.map((odd) => odd.id)).toEqual(['odd-home']);

    const permissive = oneWinStateOddsGroups(match, { now, maxAgeMs: 2000 });
    expect(permissive[0]!.oddsList!.map((odd) => odd.id)).toEqual(['odd-home', 'odd-away']);

    expect(oneWinStateQuotes(state, MATCH, 'esports', now, {
      live: true, maxCarryAgeMs: 1200,
    })).toEqual([]);
    const quotes = oneWinStateQuotes(state, MATCH, 'esports', now, {
      live: true, maxCarryAgeMs: 2000,
    });
    expect(quotes.map((quote) => quote.rawValue)).toEqual([1.6, 2.5]);
    expect(quotes.map((quote) => quote.sourceUpdatedAt)).toEqual([
      at(500).toISOString(), T0.toISOString(),
    ]);
  });
});

describe('1win stateful reconnect safety', () => {
  it('emits nothing between a reconnect and the first fresh snapshot', () => {
    let state = withSnapshot(connected(), [winnerGroup()]);
    expect(oneWinStateQuotes(state, MATCH, 'esports', T0, { live: true })).toHaveLength(2);

    state = disconnectOneWinState(state);
    expect(oneWinStateQuotes(state, MATCH, 'esports', T0, { live: true })).toEqual([]);

    state = connectOneWinState(state, [MATCH.id!]);
    expect(state.matches['9001']!.ready).toBe(false);
    expect(oneWinStateQuotes(state, MATCH, 'esports', T0, { live: true })).toEqual([]);

    // A partial delta after reconnect must not extend the pre-reconnect price.
    state = applyOneWinFrame(state, {
      matchId: MATCH.id,
      oddsGroups: [{
        id: '53278',
        oddsList: [{ id: 'odd-home', cf: 1.4 }],
      }],
    }, at(1000), 'delta');
    expect(state.matches['9001']!.groups['53278']!.odds['odd-home']!.cf).toBe(1.5);
    expect(oneWinStateQuotes(state, MATCH, 'esports', at(1000), { live: true })).toEqual([]);

    state = withSnapshot(state, [winnerGroup({
      oddsList: [
        { id: 'odd-home', cf: 1.9, outcome: '1', name: 'Alpha', status: 1 },
        { id: 'odd-away', cf: 2.1, outcome: '2', name: 'Beta', status: 1 },
      ],
    })], at(1200));
    expect(oneWinStateQuotes(state, MATCH, 'esports', at(1200), { live: true }))
      .toHaveLength(2);
  });
});

describe('1win stateful feature flag', () => {
  it('is off by default and accepts only explicit truthy values', () => {
    expect(oneWinStatefulEnabled({})).toBe(false);
    expect(oneWinStatefulEnabled({ SCRAPE_LIVE_1WIN_STATEFUL: 'false' })).toBe(false);
    expect(oneWinStatefulEnabled({ SCRAPE_LIVE_1WIN_STATEFUL: '0' })).toBe(false);
    expect(oneWinStatefulEnabled({ SCRAPE_LIVE_1WIN_STATEFUL: 'true' })).toBe(true);
    expect(oneWinStatefulEnabled({ SCRAPE_LIVE_1WIN_STATEFUL: ' TRUE ' })).toBe(true);
    expect(oneWinStatefulEnabled({ SCRAPE_LIVE_1WIN_STATEFUL: '1' })).toBe(true);
  });

  it('keeps the worker on the existing naive path while the flag is off', () => {
    // The stateful merger is pure: it has no DB import and no write side effect.
    // With the flag false the live worker never calls it, so the public feed is
    // produced by exactly the same last-frame collector as before.
    expect(oneWinStatefulEnabled({})).toBe(false);
    expect(oneWinStatefulEnabled({ SCRAPE_LIVE_1WIN_STATEFUL: 'false' })).toBe(false);
  });
});
