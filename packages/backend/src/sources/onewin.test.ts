import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalEvent, RawQuote } from '../domain/types.js';
import type { OneWinGroup, OneWinMatch } from './onewin.js';
import {
  oneWinGroupForSport,
  oneWinQuotes,
  oneWinQuietMs,
  readPushedOdds,
} from './onewin.js';
import { normalizeQuote } from '../normalization/normalize.js';
import { runEngine } from '../engine/arbitrage.js';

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

/** The real full-match esports group, as seen on the live feed. */
const esportsWinner: OneWinGroup = {
  id: '53278',
  name: 'Winner',
  isBase: true,
  oddsList: [
    { id: 'winner-home', cf: 1.42, outcome: '1', name: 'Nordic Valor', status: 1 },
    { id: 'winner-away', cf: 2.75, outcome: '2', name: 'boyband', status: 1 },
  ],
};

/** A per-map group whose `Map N. Winner` title also contains "Winner". */
const esportsMap2Winner: OneWinGroup = {
  id: '53280',
  name: 'Map 2. Winner',
  isBase: true,
  oddsList: [
    { id: 'map2-home', cf: 2.68, outcome: '1', name: 'Nordic Valor', status: 1 },
    { id: 'map2-away', cf: 1.41, outcome: '2', name: 'boyband', status: 1 },
  ],
};

function esportsMatch(overrides: Partial<OneWinMatch> = {}): OneWinMatch {
  return {
    id: 42684263,
    name: 'Nordic Valor - boyband',
    slug: 'nordic-valor-vs-boyband',
    startAt: 1793901600,
    service: 'LIVE',
    homeTeam: { name: 'Nordic Valor' },
    awayTeam: { name: 'boyband' },
    sport: { slug: 'cs2' },
    tournament: { slug: 'cct-europe-series' },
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

  it('uses only the exact full-match Winner for esports', () => {
    expect(
      oneWinGroupForSport([esportsMap2Winner, esportsWinner], 'esports')?.id,
    ).toBe('53278');
    expect(
      oneWinGroupForSport([esportsMap2Winner], 'esports'),
    ).toBeNull();
    expect(
      oneWinGroupForSport([
        { ...esportsMap2Winner, name: 'Map 1. Winner ' },
        { ...esportsMap2Winner, id: '53281', name: 'Map 3. Winner' },
      ], 'esports'),
    ).toBeNull();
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

  it('can emit exact Map N. Winner groups when explicitly requested', () => {
    const quotes = oneWinQuotes(
      esportsMatch({ startAt: 1793000000 }),
      { oddsGroups: [esportsMap2Winner, esportsWinner] },
      'esports',
      now,
      { live: true, includeMaps: true },
    );
    const map = quotes.find((quote) => quote.rawMarketTitle === 'Map 2. Winner');
    expect(map).toBeDefined();
    expect(quotes.some((quote) => quote.rawMarketTitle === 'Winner')).toBe(true);
    const normalized = normalizeQuote(map!, { observedAt: now });
    expect(normalized.marketType).toBe('map_winner');
    expect(normalized.line).toBe(2);
  });

  it('does not let an enabled map group become a full-match match_winner', () => {
    const quotes = oneWinQuotes(
      esportsMatch({ startAt: 1793000000 }),
      { oddsGroups: [esportsMap2Winner] },
      'esports',
      now,
      { live: true, includeMaps: true },
    );
    expect(quotes).toHaveLength(2);
    for (const quote of quotes) {
      const normalized = normalizeQuote(quote, { observedAt: now });
      expect(normalized.marketType).toBe('map_winner');
      expect(normalized.line).toBe(2);
    }
  });

  it('keeps the default full-match-only behavior', () => {
    const quotes = oneWinQuotes(
      esportsMatch({ startAt: 1793000000 }),
      { oddsGroups: [esportsMap2Winner, esportsWinner] },
      'esports',
      now,
      { live: true },
    );
    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => quote.rawMarketTitle === 'Winner')).toBe(true);
  });

  it('drops a match that already started', () => {
    const past = match({ startAt: 1793000000 });
    expect(oneWinQuotes(past, { oddsGroups: groups }, 'soccer', now)).toEqual([]);
  });

  it('emits a started LIVE match when live mode is explicit', () => {
    const live = esportsMatch({ startAt: 1793000000 });
    const quotes = oneWinQuotes(
      live,
      { oddsGroups: [esportsMap2Winner, esportsWinner] },
      'esports',
      now,
      { live: true },
    );
    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => quote.metadata?.isLive === true)).toBe(true);
    expect(quotes[0]!.metadata?.esportsGame).toBe('cs2');
  });

  it('never emits a full-match leg from Map N. Winner', () => {
    const live = esportsMatch({ startAt: 1793000000 });
    expect(oneWinQuotes(
      live,
      { oddsGroups: [esportsMap2Winner] },
      'esports',
      now,
      { live: true },
    )).toEqual([]);

    const prematch = esportsMatch({
      startAt: 4102444800,
      service: 'PREMATCH',
    });
    expect(oneWinQuotes(
      prematch,
      { oddsGroups: [esportsMap2Winner] },
      'esports',
      now,
    )).toEqual([]);
  });

  it('uses the real Winner on both live and prematch esports paths', () => {
    const groupsWithMapFirst = [esportsMap2Winner, esportsWinner];

    const live = oneWinQuotes(
      esportsMatch({ startAt: 1793000000 }),
      { oddsGroups: groupsWithMapFirst },
      'esports',
      now,
      { live: true },
    );
    expect(live.map((quote) => quote.rawValue)).toEqual([1.42, 2.75]);
    expect(live.every((quote) => quote.metadata?.oneWinGroup === 'Winner')).toBe(true);
    expect(live.some((quote) => /^map\s+\d+/i.test(quote.rawMarketTitle))).toBe(false);

    const prematch = oneWinQuotes(
      esportsMatch({ startAt: 4102444800, service: 'PREMATCH' }),
      { oddsGroups: groupsWithMapFirst },
      'esports',
      now,
    );
    expect(prematch.map((quote) => quote.rawValue)).toEqual([1.42, 2.75]);
    expect(prematch.every((quote) => quote.metadata?.oneWinGroup === 'Winner')).toBe(true);
  });

  it('cannot supply a full-match 1win leg to a Polymarket basket via Map N', () => {
    const eventId = 'evt-nordic-valor-boyband';
    const start = new Date(1793000000 * 1000).toISOString();
    const event: CanonicalEvent = {
      id: eventId,
      sport: 'esports',
      participants: ['nordic valor', 'boyband'],
      titles: ['Nordic Valor vs Boyband'],
      startTime: start,
      league: 'CS2',
      externalRefs: [],
      confidence: 0.97,
      matchReason: 'Regression fixture for the 1win Map N. Winner misselection.',
      reviewStatus: 'auto',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };

    const oneWinRaw = oneWinQuotes(
      esportsMatch({ startAt: 1793000000 }),
      { oddsGroups: [esportsMap2Winner] },
      'esports',
      now,
      { live: true },
    );
    // The source must not emit the map group as a match-winner leg at all.
    expect(oneWinRaw).toEqual([]);

    const polymarketRaw: RawQuote = {
      sourceId: 'polymarket',
      externalEventId: 'pm-nordic',
      externalMarketId: 'pm-nordic:match',
      externalOutcomeId: 'pm-nordic:match:home',
      rawEventTitle: 'Nordic Valor vs Boyband',
      rawMarketTitle: 'Match Winner (12)',
      rawOutcomeLabel: 'home',
      rawValue: 0.14,
      oddsType: 'contract_price',
      side: 'yes',
      currency: 'USD',
      liquidity: 1_000,
      marketStatus: 'open',
      priceSide: 'ask',
      metadata: {
        sport: 'esports',
        startTime: start,
        outcomes: ['home', 'away'],
        payout: 1,
        volumeUsd: 50_000,
        isLive: true,
        competitorName: 'Nordic Valor',
      },
    };
    const polymarket = normalizeQuote(polymarketRaw, { observedAt: now });
    polymarket.canonicalEventId = eventId;
    const oneWin = oneWinRaw.map((raw) => {
      const quote = normalizeQuote(raw, { observedAt: now });
      quote.canonicalEventId = eventId;
      return quote;
    });

    const result = runEngine({
      quotes: [...oneWin, polymarket],
      events: [event],
      reachableSources: new Set(['1win', 'polymarket']),
      now,
    });
    expect(result.opportunities).toEqual([]);
  });

  it('pairs a 1win Map N. Winner only with the same map', () => {
    const eventId = 'evt-nordic-valor-boyband-map';
    const start = new Date(1793000000 * 1000).toISOString();
    const event: CanonicalEvent = {
      id: eventId,
      sport: 'esports',
      participants: ['nordic valor', 'boyband'],
      titles: ['Nordic Valor vs Boyband'],
      startTime: start,
      league: 'CS2',
      externalRefs: [],
      confidence: 0.97,
      matchReason: 'Positive regression fixture for 1win Map N. Winner support.',
      reviewStatus: 'auto',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };

    const oneWinRaw = oneWinQuotes(
      esportsMatch({ startAt: 1793000000 }),
      { oddsGroups: [esportsMap2Winner] },
      'esports',
      now,
      { live: true, includeMaps: true },
    );
    const oneWin = oneWinRaw.map((raw) => {
      const quote = normalizeQuote(raw, { observedAt: now });
      quote.canonicalEventId = eventId;
      return quote;
    });
    expect(oneWin).toHaveLength(2);
    expect(oneWin.every((quote) => quote.marketType === 'map_winner')).toBe(true);
    expect(oneWin.every((quote) => quote.line === 2)).toBe(true);

    const polymarketRaw: RawQuote = {
      sourceId: 'polymarket',
      externalEventId: 'pm-nordic-map2',
      externalMarketId: 'pm-nordic-map2:map2',
      externalOutcomeId: 'pm-nordic-map2:map2:away',
      rawEventTitle: 'Nordic Valor vs Boyband',
      rawMarketTitle: 'Map 2 Winner',
      rawOutcomeLabel: 'away',
      rawValue: 0.55,
      oddsType: 'contract_price',
      side: 'yes',
      currency: 'USD',
      liquidity: 1_000,
      marketStatus: 'open',
      priceSide: 'ask',
      metadata: {
        sport: 'esports',
        startTime: start,
        outcomes: ['home', 'away'],
        payout: 1,
        volumeUsd: 50_000,
        isLive: true,
        competitorName: 'boyband',
        mapMarket: true,
        mapNumber: 2,
        displayedLiquidityUsd: 100_000,
      },
    };
    const polymarket = normalizeQuote(polymarketRaw, { observedAt: now });
    polymarket.canonicalEventId = eventId;

    const result = runEngine({
      quotes: [...oneWin, polymarket],
      events: [event],
      reachableSources: new Set(['1win', 'polymarket']),
      now,
    });
    const map2 = result.opportunities.filter(
      (opportunity) => opportunity.marketType === 'map_winner' && opportunity.line === 2,
    );
    expect(map2.length).toBeGreaterThan(0);
    expect(map2.every((opportunity) =>
      opportunity.legs.some((leg) => leg.sourceId === '1win'),
    )).toBe(true);
  });

  it('does not treat a LIVE match as prematch by default', () => {
    const live = match({ startAt: 1793000000, service: 'LIVE' });
    expect(oneWinQuotes(live, { oddsGroups: groups }, 'soccer', now)).toEqual([]);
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

function pushedFrame(matchId: number, oddsGroups: OneWinGroup[] = groups): string {
  return '42' + JSON.stringify(['u', { data: { matchId, oddsGroups } }]);
}

class FakePushedSocket {
  readonly sent: string[] = [];
  closeCalls = 0;
  private listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closeCalls += 1;
  }

  emit(type: string, event: { data?: unknown } = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  findSubscribe(): unknown[] | null {
    const packet = this.sent.find(
      (entry) => entry.startsWith('42') && entry.includes('subscribe-match-odds'),
    );
    return packet ? (JSON.parse(packet.slice(2)) as unknown[]) : null;
  }
}

const ONE_WIN_MATCH_ID = 41585415;

/** Drive open -> subscribe -> one odds frame, then advance the quiet tail. */
async function openAndPush(socket: FakePushedSocket): Promise<void> {
  socket.emit('open');
  expect(socket.sent).toContain('40');
  socket.emit('message', { data: '40' });
  expect(socket.findSubscribe()).not.toBeNull();
  socket.emit('message', { data: pushedFrame(ONE_WIN_MATCH_ID) });
}

describe('1win quiet timer config', () => {
  it('defaults to the historical 2500 ms for an absent or invalid env', () => {
    expect(oneWinQuietMs({})).toBe(2500);
    expect(oneWinQuietMs({ ONEWIN_QUIET_MS: '' })).toBe(2500);
    expect(oneWinQuietMs({ ONEWIN_QUIET_MS: '   ' })).toBe(2500);
    expect(oneWinQuietMs({ ONEWIN_QUIET_MS: 'not-a-number' })).toBe(2500);
    expect(oneWinQuietMs({ ONEWIN_QUIET_MS: 'NaN' })).toBe(2500);
    expect(oneWinQuietMs({ ONEWIN_QUIET_MS: 'Infinity' })).toBe(2500);
    expect(oneWinQuietMs({ ONEWIN_QUIET_MS: '0' })).toBe(2500);
    expect(oneWinQuietMs({ ONEWIN_QUIET_MS: '-500' })).toBe(2500);
  });

  it('uses an explicit value and clamps it to 100..10000 ms', () => {
    expect(oneWinQuietMs({ ONEWIN_QUIET_MS: '500' })).toBe(500);
    expect(oneWinQuietMs({ ONEWIN_QUIET_MS: ' 500 ' })).toBe(500);
    expect(oneWinQuietMs({ ONEWIN_QUIET_MS: '500.9' })).toBe(500);
    expect(oneWinQuietMs({ ONEWIN_QUIET_MS: '99' })).toBe(100);
    expect(oneWinQuietMs({ ONEWIN_QUIET_MS: '10001' })).toBe(10_000);
  });
});

describe('1win pushed-odds quiet tail', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('keeps the 2500 ms quiet tail when ONEWIN_QUIET_MS is unset', async () => {
    vi.useFakeTimers();
    const socket = new FakePushedSocket();
    let settled = false;
    const run = readPushedOdds([ONE_WIN_MATCH_ID], 60_000, {
      socketFactory: () => socket,
    }).finally(() => {
      settled = true;
    });

    await openAndPush(socket);
    await vi.advanceTimersByTimeAsync(2_499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);

    const pushed = await run;
    expect([...pushed.keys()]).toEqual([ONE_WIN_MATCH_ID]);
    expect(pushed.get(ONE_WIN_MATCH_ID)?.oddsGroups).toEqual(groups);
    expect(socket.closeCalls).toBe(1);
  });

  it('finishes after ONEWIN_QUIET_MS=500 without losing the pushed match', async () => {
    vi.stubEnv('ONEWIN_QUIET_MS', '500');
    vi.useFakeTimers();
    const socket = new FakePushedSocket();
    const frames: number[] = [];
    let settled = false;
    const run = readPushedOdds([ONE_WIN_MATCH_ID], 60_000, {
      socketFactory: () => socket,
      onFrame: (frame) => {
        frames.push(frame.data.matchId ?? 0);
        expect(frame.snapshot).toBe(true);
      },
    }).finally(() => {
      settled = true;
    });

    await openAndPush(socket);
    await vi.advanceTimersByTimeAsync(499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);

    const pushed = await run;
    expect([...pushed.keys()]).toEqual([ONE_WIN_MATCH_ID]);
    expect(pushed.get(ONE_WIN_MATCH_ID)?.oddsGroups).toEqual(groups);
    expect(frames).toEqual([ONE_WIN_MATCH_ID]);
    expect(socket.closeCalls).toBe(1);
  });

  it('falls back to 2500 ms when ONEWIN_QUIET_MS is invalid', async () => {
    vi.stubEnv('ONEWIN_QUIET_MS', 'invalid');
    vi.useFakeTimers();
    const socket = new FakePushedSocket();
    let settled = false;
    const run = readPushedOdds([ONE_WIN_MATCH_ID], 60_000, {
      socketFactory: () => socket,
    }).finally(() => {
      settled = true;
    });

    await openAndPush(socket);
    await vi.advanceTimersByTimeAsync(2_499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect((await run).size).toBe(1);
  });

  it('leaves the hard waitMs timeout unchanged', async () => {
    vi.stubEnv('ONEWIN_QUIET_MS', '500');
    vi.useFakeTimers();
    const socket = new FakePushedSocket();
    let settled = false;
    const run = readPushedOdds([ONE_WIN_MATCH_ID], 3_000, {
      socketFactory: () => socket,
    }).finally(() => {
      settled = true;
    });

    // The socket never opens, so only the hard timeout may finish the call.
    await vi.advanceTimersByTimeAsync(2_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect((await run).size).toBe(0);
    expect(socket.closeCalls).toBe(1);
  });
});
