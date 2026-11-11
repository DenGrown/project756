import { describe, expect, it } from 'vitest';
import type { RawQuote } from '../domain/types.js';
import {
  fonbetGame,
  FonbetLiveReader,
  parseFonbetLive,
  type FonbetLiveDelta,
  type FonbetLivePayload,
  type FonbetLiveTransport,
} from './fonbet-live.js';

const NOW = new Date('2026-11-08T17:30:00.000Z');
const STARTED = Math.floor(NOW.getTime() / 1000) - 600;

const PAYLOAD: FonbetLivePayload = {
  sports: [
    { id: 29086, kind: 'sport', name: 'Esports', alias: 'esports' },
    { id: 133266, parentId: 29086, kind: 'segment', name: 'Dota 2. DreamLeague. Division 2. Playoffs. Bo3' },
    { id: 148099, parentId: 29086, kind: 'segment', name: 'Counter-Strike. CCT. European Series 14. Bo3' },
    { id: 1, kind: 'sport', name: 'Football', alias: 'football' },
    { id: 11918, parentId: 1, kind: 'segment', name: 'England. Premier League. Season 26/27' },
  ],
  events: [
    {
      id: 69739777,
      sportId: 133266,
      team1: 'PuckChamp',
      team2: 'Inner Circle',
      startTime: STARTED,
      place: 'live',
      level: 1,
    },
    {
      id: 69739684,
      sportId: 148099,
      team1: 'SAW Youngsters',
      team2: 'MASONIC',
      startTime: STARTED,
      place: 'live',
      level: 1,
    },
    {
      id: 69739769,
      sportId: 133266,
      team1: 'Yakult Brothers',
      team2: 'Zero Tenacity',
      startTime: STARTED,
      place: 'live',
      level: 1,
    },
    {
      id: 69739770,
      sportId: 133266,
      team1: 'Amaru Gaming',
      team2: 'CyberHero',
      startTime: Math.floor(NOW.getTime() / 1000) + 600,
      place: 'live',
      level: 1,
    },
    {
      id: 69335840,
      sportId: 11918,
      team1: 'Baltika',
      team2: 'Dynamo Makhachkala',
      startTime: STARTED,
      place: 'line',
      level: 1,
    },
    {
      id: 69530785,
      sportId: 133266,
      team1: '',
      team2: '',
      startTime: STARTED,
      place: 'live',
      level: 2,
      name: 'First to happen',
    },
    {
      id: 70000001,
      sportId: 11918,
      team1: 'Arsenal',
      team2: 'Chelsea',
      startTime: STARTED,
      place: 'live',
      level: 1,
    },
    {
      id: 70000002,
      sportId: 133266,
      team1: 'No Factors',
      team2: 'No Odds',
      startTime: STARTED,
      place: 'live',
      level: 1,
    },
    {
      id: 70000003,
      sportId: 133266,
      team1: 'One Side',
      team2: 'Only Home',
      startTime: STARTED,
      place: 'live',
      level: 1,
    },
  ],
  customFactors: [
    { e: 69739777, factors: [{ f: 921, v: 5.8 }, { f: 923, v: 1.1 }] },
    { e: 69739684, factors: [{ f: 921, v: 2.25 }, { f: 922, v: 3.2 }, { f: 923, v: 1.57 }] },
    { e: 69739769, factors: [{ f: 921, v: 2.4 }, { f: 923, v: 1.5 }] },
    { e: 69739770, factors: [{ f: 921, v: 2.1 }, { f: 923, v: 1.7 }] },
    { e: 69335840, factors: [{ f: 921, v: 1.55 }, { f: 922, v: 3.85 }, { f: 923, v: 6.9 }] },
    { e: 70000001, factors: [{ f: 921, v: 1.7 }, { f: 922, v: 3.4 }, { f: 923, v: 4.8 }] },
    { e: 70000003, factors: [{ f: 921, v: 1.9 }] },
  ],
  eventBlocks: [{ eventId: 69739769, state: 'blocked' }],
  liveEventInfos: [
    { eventId: 69739777, timer: '38:26', scoreComment: '(23-19)' },
    { eventId: 69739684, scoreComment: '(13-2 10-13 6*-10)' },
  ],
};

describe('Fonbet live parsing', () => {
  it('emits started live esports markets only', () => {
    const quotes = parseFonbetLive(PAYLOAD, NOW);
    expect(quotes).toHaveLength(5);
    expect(quotes.map((quote) => quote.rawEventTitle)).toEqual([
      'PuckChamp - Inner Circle',
      'PuckChamp - Inner Circle',
      'SAW Youngsters - MASONIC',
      'SAW Youngsters - MASONIC',
      'SAW Youngsters - MASONIC',
    ]);
    expect(quotes.every((quote) => quote.metadata?.isLive === true)).toBe(true);
    expect(quotes.every((quote) => quote.metadata?.sport === 'esports')).toBe(true);
    expect(quotes.every((quote) => quote.marketStatus === 'open')).toBe(true);
    expect(quotes.every((quote) => quote.metadata?.observedAt === NOW.toISOString())).toBe(true);
  });

  it('keeps the two-way Dota market and its live clock/score', () => {
    const dota = parseFonbetLive(PAYLOAD, NOW).filter((quote) => quote.externalEventId === 'fonbet_69739777');
    expect(dota.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(dota.map((quote) => quote.rawValue)).toEqual([5.8, 1.1]);
    expect(dota[0]!.rawMarketTitle).toBe('Match Winner (12)');
    expect(dota[0]!.metadata).toMatchObject({
      esportsGame: 'dota-2',
      league: 'Dota 2. DreamLeague. Division 2. Playoffs. Bo3',
      startTime: new Date(STARTED * 1000).toISOString(),
      liveTimer: '38:26',
      liveScore: '(23-19)',
      outcomes: ['home', 'away'],
      competitorName: 'PuckChamp',
    });
    expect(dota[0]!.eventUrl).toBe(
      'https://fon.bet/sports/esports/category/esports/133266/69739777',
    );
  });

  it('keeps a three-way market when the draw is published', () => {
    const cs = parseFonbetLive(PAYLOAD, NOW).filter((quote) => quote.externalEventId === 'fonbet_69739684');
    expect(cs.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Draw', 'Away']);
    expect(cs.map((quote) => quote.rawValue)).toEqual([2.25, 3.2, 1.57]);
    expect(cs[0]!.rawMarketTitle).toBe('Match Winner (1X2)');
    expect(cs[0]!.metadata?.esportsGame).toBe('cs2');
    expect(cs[2]!.side).toBe('no');
    expect(cs[2]!.metadata?.competitorName).toBe('MASONIC');
  });

  it('skips line, future, blocked, sub-event and non-esports rows', () => {
    const ids = new Set(parseFonbetLive(PAYLOAD, NOW).map((quote) => quote.externalEventId));
    expect(ids.has('fonbet_69335840')).toBe(false); // place=line
    expect(ids.has('fonbet_69739770')).toBe(false); // future start
    expect(ids.has('fonbet_69739769')).toBe(false); // eventBlocks
    expect(ids.has('fonbet_69530785')).toBe(false); // level 2
    expect(ids.has('fonbet_70000001')).toBe(false); // football
    expect(ids.has('fonbet_70000002')).toBe(false); // no factors
    expect(ids.has('fonbet_70000003')).toBe(false); // only one side
  });

  it('returns nothing for an empty packet', () => {
    expect(parseFonbetLive({}, NOW)).toEqual([]);
  });

  it('maps Fonbet tournament names to the four supported games', () => {
    expect(fonbetGame('Dota 2. DreamLeague. Division 2. Bo3')).toBe('dota-2');
    expect(fonbetGame('Counter-Strike. CCT. Europe. Bo3')).toBe('cs2');
    expect(fonbetGame('CS2. ESEA')).toBe('cs2');
    expect(fonbetGame('League of Legends. World Championship')).toBe('lol');
    expect(fonbetGame('Valorant. Champions')).toBe('valorant');
    expect(fonbetGame('Standoff 2. Winline Epic Jumble')).toBeNull();
  });
});

const READER_NOW = new Date('2026-11-08T17:30:00.000Z');
const READER_START = Math.floor(READER_NOW.getTime() / 1000) - 600;
const READER_SPORTS = [
  { id: 29086, kind: 'sport', name: 'Esports', alias: 'esports' },
  { id: 133266, parentId: 29086, kind: 'segment', name: 'Dota 2. DreamLeague. Bo3' },
];

function readerPayload(overrides: Partial<FonbetLivePayload> = {}): FonbetLivePayload {
  return {
    packetVersion: 1000,
    sports: READER_SPORTS,
    events: [
      {
        id: 1,
        sportId: 133266,
        team1: 'Alpha',
        team2: 'Beta',
        startTime: READER_START,
        place: 'live',
        level: 1,
      },
      {
        id: 2,
        sportId: 133266,
        team1: 'Gamma',
        team2: 'Delta',
        startTime: READER_START,
        place: 'live',
        level: 1,
      },
    ],
    customFactors: [
      { e: 1, factors: [{ f: 921, v: 2 }, { f: 923, v: 1.8 }] },
      { e: 2, factors: [{ f: 921, v: 1.5 }, { f: 922, v: 3.4 }, { f: 923, v: 2.2 }] },
    ],
    liveEventInfos: [{ eventId: 1, timer: '10:00' }],
    ...overrides,
  };
}

function deltaPayload(
  packetVersion: number,
  fromVersion: number,
  body: Partial<FonbetLiveDelta> = {},
): FonbetLiveDelta {
  return { packetVersion, fromVersion, ...body };
}

function readerTransport(
  fullPayloads: FonbetLivePayload[],
  deltas: FonbetLiveDelta[] = [],
): {
  transport: FonbetLiveTransport;
  calls: { full: number; delta: number; deltaVersions: number[] };
} {
  const calls = { full: 0, delta: 0, deltaVersions: [] as number[] };
  let fullIndex = 0;
  let deltaIndex = 0;
  const transport: FonbetLiveTransport = {
    async fetchFull() {
      calls.full += 1;
      const payload = fullPayloads[Math.min(fullIndex, fullPayloads.length - 1)];
      fullIndex += 1;
      if (!payload) throw new Error('unexpected full fetch');
      return { payload, bytes: 200 };
    },
    async fetchDelta(version: number) {
      calls.delta += 1;
      calls.deltaVersions.push(version);
      const payload = deltas[Math.min(deltaIndex, deltas.length - 1)];
      deltaIndex += 1;
      if (!payload) throw new Error('unexpected delta fetch');
      return { payload, bytes: 50 };
    },
  };
  return { transport, calls };
}

function outcomeValues(quotes: readonly RawQuote[], externalEventId: string): Record<string, number> {
  return Object.fromEntries(
    quotes
      .filter((quote) => quote.externalEventId === externalEventId)
      .map((quote) => [quote.rawOutcomeLabel, quote.rawValue]),
  ) as Record<string, number>;
}

describe('Fonbet live delta reader', () => {
  it('merges event, factor and tournament patches without dropping unchanged outcomes', async () => {
    const { transport, calls } = readerTransport([readerPayload()], [
      deltaPayload(1001, 1000, {
        events: [{ id: 1, startTime: READER_START, place: 'live' }],
        customFactors: [{ e: 1, factors: [{ f: 921, v: 1.5 }] }],
        liveEventInfos: [{ eventId: 1, timer: '11:00', scoreComment: '(1-0)' }],
        sports: [{ id: 133266, parentId: 29086, kind: 'segment', name: 'Dota 2. Updated. Bo3' }],
      }),
      deltaPayload(1002, 1001, {
        customFactors: [{ e: 1, factors: [] }],
      }),
    ]);
    const reader = new FonbetLiveReader({ transport, fullSnapshotMs: 60_000 });

    const first = await reader.poll(READER_NOW);
    expect(first.mode).toBe('full');
    expect(first.fullSnapshots).toBe(1);
    expect(outcomeValues(first.quotes, 'fonbet_1')).toEqual({ Home: 2, Away: 1.8 });

    const second = await reader.poll(new Date(READER_NOW.getTime() + 1_000));
    expect(second.mode).toBe('delta');
    expect(second.fromVersion).toBe(1000);
    expect(second.packetVersion).toBe(1001);
    expect(second.deltaEvents).toBe(1);
    expect(second.deltaFactors).toBe(1);
    // 923 was not in the delta and must survive.
    expect(outcomeValues(second.quotes, 'fonbet_1')).toEqual({ Home: 1.5, Away: 1.8 });
    expect(second.quotes.find((quote) => quote.externalEventId === 'fonbet_1')?.metadata)
      .toMatchObject({ league: 'Dota 2. Updated. Bo3', liveTimer: '11:00', liveScore: '(1-0)' });

    const third = await reader.poll(new Date(READER_NOW.getTime() + 2_000));
    // An empty factor patch is a no-op, not a request to erase the book.
    expect(outcomeValues(third.quotes, 'fonbet_1')).toEqual({ Home: 1.5, Away: 1.8 });
    expect(third.deltaFactors).toBe(0);
    expect(calls.deltaVersions).toEqual([1000, 1001]);
  });

  it('deletes a notActive event and its factors so a stale price cannot return', async () => {
    const { transport } = readerTransport([readerPayload()], [
      deltaPayload(1001, 1000, {
        events: [{
          id: 1,
          sportId: 133266,
          team1: 'Alpha',
          team2: 'Beta',
          startTime: READER_START,
          place: 'notActive',
        }],
        customFactors: [{ e: 1, factors: [{ f: 921, v: 9 }] }],
      }),
      deltaPayload(1002, 1001, {
        events: [{
          id: 1,
          sportId: 133266,
          team1: 'Alpha',
          team2: 'Beta',
          startTime: READER_START,
          place: 'live',
          level: 1,
        }],
      }),
    ]);
    const reader = new FonbetLiveReader({ transport, fullSnapshotMs: 60_000 });

    expect(outcomeValues((await reader.poll(READER_NOW)).quotes, 'fonbet_1'))
      .toEqual({ Home: 2, Away: 1.8 });
    const removed = await reader.poll(new Date(READER_NOW.getTime() + 1_000));
    expect(removed.mode).toBe('delta');
    expect(removed.tombstones).toBe(1);
    expect(outcomeValues(removed.quotes, 'fonbet_1')).toEqual({});
    expect(outcomeValues(removed.quotes, 'fonbet_2')).toEqual({ Home: 1.5, Draw: 3.4, Away: 2.2 });

    const returned = await reader.poll(new Date(READER_NOW.getTime() + 2_000));
    // The event is live again but has no fresh factor packet; the old 9.0 must
    // not be resurrected from the deleted event's state.
    expect(outcomeValues(returned.quotes, 'fonbet_1')).toEqual({});
  });

  it('applies blocked and unblocked event states', async () => {
    const { transport } = readerTransport([readerPayload()], [
      deltaPayload(1001, 1000, { eventBlocks: [{ eventId: 1, state: 'blocked' }] }),
      deltaPayload(1002, 1001, { eventBlocks: [{ eventId: 1, state: 'unblocked' }] }),
    ]);
    const reader = new FonbetLiveReader({ transport, fullSnapshotMs: 60_000 });

    expect(outcomeValues((await reader.poll(READER_NOW)).quotes, 'fonbet_1'))
      .toEqual({ Home: 2, Away: 1.8 });
    const blocked = await reader.poll(new Date(READER_NOW.getTime() + 1_000));
    expect(outcomeValues(blocked.quotes, 'fonbet_1')).toEqual({});
    expect(outcomeValues(blocked.quotes, 'fonbet_2')).toEqual({ Home: 1.5, Draw: 3.4, Away: 2.2 });
    const unblocked = await reader.poll(new Date(READER_NOW.getTime() + 2_000));
    expect(outcomeValues(unblocked.quotes, 'fonbet_1')).toEqual({ Home: 2, Away: 1.8 });
  });

  it('treats a zero factor as a suspension and restores it on a later patch', async () => {
    const { transport } = readerTransport([readerPayload()], [
      deltaPayload(1001, 1000, { customFactors: [{ e: 1, factors: [{ f: 921, v: 0 }] }] }),
      deltaPayload(1002, 1001, { customFactors: [{ e: 1, factors: [{ f: 921, v: 2.4 }] }] }),
    ]);
    const reader = new FonbetLiveReader({ transport, fullSnapshotMs: 60_000 });

    await reader.poll(READER_NOW);
    const suspended = await reader.poll(new Date(READER_NOW.getTime() + 1_000));
    expect(outcomeValues(suspended.quotes, 'fonbet_1')).toEqual({});
    const restored = await reader.poll(new Date(READER_NOW.getTime() + 2_000));
    expect(outcomeValues(restored.quotes, 'fonbet_1')).toEqual({ Home: 2.4, Away: 1.8 });
  });

  it('falls back to a full snapshot when a delta is malformed', async () => {
    const malformed: FonbetLiveDelta = { fromVersion: 1000, events: [{ id: 1, place: 'live' }] };
    const { transport, calls } = readerTransport([readerPayload()], [malformed]);
    const reader = new FonbetLiveReader({ transport, fullSnapshotMs: 60_000 });

    await reader.poll(READER_NOW);
    const recovered = await reader.poll(new Date(READER_NOW.getTime() + 1_000));
    expect(recovered.mode).toBe('full-fallback');
    expect(recovered.fallbackReason).toContain('packetVersion');
    expect(recovered.fullSnapshots).toBe(2);
    expect(calls).toMatchObject({ full: 2, delta: 1 });
    expect(outcomeValues(recovered.quotes, 'fonbet_1')).toEqual({ Home: 2, Away: 1.8 });
  });

  it('rejects a delta with a non-numeric factor before mutating state', async () => {
    const malformed = deltaPayload(1001, 1000, {
      customFactors: [{ e: 1, factors: [{ f: 921, v: Number.NaN }] }],
    });
    const { transport } = readerTransport([readerPayload()], [malformed]);
    const reader = new FonbetLiveReader({ transport, fullSnapshotMs: 60_000 });

    await reader.poll(READER_NOW);
    const recovered = await reader.poll(new Date(READER_NOW.getTime() + 1_000));
    expect(recovered.mode).toBe('full-fallback');
    expect(recovered.fallbackReason).toContain('malformed factor');
    // The rejected NaN must not have replaced the previous 2.0 price.
    expect(outcomeValues(recovered.quotes, 'fonbet_1')).toEqual({ Home: 2, Away: 1.8 });
  });

  it('rejects a delta whose fromVersion is newer than the local cursor', async () => {
    const { transport, calls } = readerTransport([readerPayload()], [
      deltaPayload(1600, 1500, { events: [{ id: 1, place: 'notActive' }] }),
    ]);
    const reader = new FonbetLiveReader({ transport, fullSnapshotMs: 60_000 });

    await reader.poll(READER_NOW);
    const recovered = await reader.poll(new Date(READER_NOW.getTime() + 1_000));
    expect(recovered.mode).toBe('full-fallback');
    expect(recovered.fallbackReason).toContain('full resync required');
    expect(calls.full).toBe(2);
    expect(outcomeValues(recovered.quotes, 'fonbet_1')).toEqual({ Home: 2, Away: 1.8 });
  });

  it('keeps reading full snapshots when listBase carries no packetVersion', async () => {
    const { transport, calls } = readerTransport([readerPayload({ packetVersion: undefined })]);
    const reader = new FonbetLiveReader({ transport, fullSnapshotMs: 60_000 });

    const first = await reader.poll(READER_NOW);
    expect(first.mode).toBe('full');
    expect(first.packetVersion).toBeNull();
    const second = await reader.poll(new Date(READER_NOW.getTime() + 1_000));
    expect(second.mode).toBe('full');
    expect(calls.full).toBe(2);
    expect(calls.delta).toBe(0);
    expect(outcomeValues(second.quotes, 'fonbet_1')).toEqual({ Home: 2, Away: 1.8 });
  });

  it('forces a periodic full resync even while deltas are healthy', async () => {
    const { transport, calls } = readerTransport(
      [readerPayload(), readerPayload()],
      [deltaPayload(1001, 1000)],
    );
    const reader = new FonbetLiveReader({ transport, fullSnapshotMs: 1_000 });

    const modes = [];
    modes.push((await reader.poll(READER_NOW)).mode);
    modes.push((await reader.poll(new Date(READER_NOW.getTime() + 500))).mode);
    modes.push((await reader.poll(new Date(READER_NOW.getTime() + 1_500))).mode);
    expect(modes).toEqual(['full', 'delta', 'full']);
    expect(calls.full).toBe(2);
    expect(calls.delta).toBe(1);
  });
});
