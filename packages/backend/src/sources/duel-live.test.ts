import { describe, expect, it } from 'vitest';
import type { BetbyCapture } from '../session/betby-collect.js';
import { emptyCapture } from '../session/betby-collect.js';
import {
  clearDuelDescriptionsCache,
  duelLiveQuotes,
  fetchDuelLiveQuotes,
  readDuelLive,
} from './duel-live.js';

const NOW = new Date('2026-11-08T16:30:00.000Z');
const START = '2026-11-08T19:05:00.000Z';
const START_SECONDS = Math.floor(Date.parse(START) / 1000);

const DESCRIPTIONS = {
  '1': {
    id: '1',
    name: 'Match Winner',
    market_type: 'Result',
    variants: {
      '': [
        {
          outcomes: [
            { id: '1', name: '{$competitor1}' },
            { id: '3', name: '{$competitor2}' },
          ],
        },
      ],
    },
  },
};

const CS_EVENT_ID = '2731193442389614618';

const CS_CHUNK = {
  sports: { '9': { slug: 'counter-strike' } },
  tournaments: { t1: { name: 'CCT South America 2026 Series #8', slug: 'cct-south-america-2026-series-8' } },
  categories: { c1: { slug: 'counter-strike-2' } },
  events: {
    [CS_EVENT_ID]: {
      desc: {
        scheduled: START_SECONDS,
        sport: '9',
        category: 'c1',
        tournament: 't1',
        slug: 'red-canids-academy-bestia-academy',
        competitors: [{ name: 'RED Canids Academy' }, { name: 'Bestia Academy' }],
      },
      markets: {
        '1': {
          '': {
            '1': { k: '1.5' },
            '3': { k: '2.7' },
          },
        },
      },
    },
  },
};

function captureWith(...chunks: unknown[]): BetbyCapture {
  const capture = emptyCapture();
  capture.descriptions = DESCRIPTIONS;
  capture.sportSlugs = { '9': 'counter-strike', '1': 'soccer' };
  capture.liveChunks.push(...chunks);
  return capture;
}

const noSleep = async (): Promise<void> => undefined;

describe('Duel live quotes', () => {
  it('returns only live quotes, tagged with observedAt, teams, start time and URL', () => {
    const quotes = duelLiveQuotes(captureWith(CS_CHUNK), NOW);

    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => quote.metadata?.isLive === true)).toBe(true);
    expect(quotes.every((quote) => quote.metadata?.observedAt === NOW.toISOString())).toBe(true);
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([1.5, 2.7]);
    expect(quotes[0]!.rawEventTitle).toBe('RED Canids Academy - Bestia Academy');
    expect(quotes[0]!.externalEventId).toBe(`betby_duel_live_${CS_EVENT_ID}`);
    expect(quotes[0]!.metadata).toMatchObject({
      sport: 'esports',
      esportsGame: 'counter-strike',
      startTime: START,
      league: 'CCT South America 2026 Series #8',
      transport: 'betby-http',
    });
    expect(quotes[0]!.eventUrl).toBe(
      'https://duel.com/sports?bt-path=/counter-strike/counter-strike-2/cct-south-america-2026-series-8/red-canids-academy-bestia-academy-2731193442389614618',
    );
  });

  it('drops prematch chunks from a mixed capture', () => {
    const mixed = captureWith(CS_CHUNK);
    mixed.prematchChunks.push(CS_CHUNK);
    const quotes = duelLiveQuotes(mixed, NOW);
    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => quote.externalEventId.includes('_live_'))).toBe(true);
  });

  it('filters non-esports live events by default but can include them', () => {
    const soccerEvent = {
      ...CS_CHUNK,
      sports: { '1': { slug: 'soccer' } },
      events: {
        soccer: {
          desc: {
            scheduled: START_SECONDS,
            sport: '1',
            competitors: [{ name: 'Arsenal' }, { name: 'Chelsea' }],
          },
          markets: { '1': { '': { '1': { k: '2.1' }, '3': { k: '1.9' } } } },
        },
      },
    };
    const capture = captureWith(CS_CHUNK, soccerEvent);
    expect(duelLiveQuotes(capture, NOW)).toHaveLength(2);
    expect(duelLiveQuotes(capture, NOW, { esportsOnly: false })).toHaveLength(4);
  });

  it('returns [] when the capture has no live events', () => {
    expect(duelLiveQuotes(captureWith(), NOW)).toEqual([]);
  });
});

describe('Duel live HTTP wrapper', () => {
  it('reads the /live/ stream through the injected fetch and never prematch', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push(url);
      if (/\/api\/v4\/live\/brand\/2482975601191952386\/en\/0$/.test(url)) {
        return new Response(
          JSON.stringify({ top_events_versions: [7], rest_events_versions: [] }),
          { status: 200 },
        );
      }
      if (/\/api\/v4\/live\/brand\/2482975601191952386\/en\/7$/.test(url)) {
        return new Response(JSON.stringify(CS_CHUNK), { status: 200 });
      }
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;

    clearDuelDescriptionsCache();
    const quotes = await fetchDuelLiveQuotes(NOW, {
      fetchImpl,
      sleep: noSleep,
      descriptions: DESCRIPTIONS,
    });

    expect(quotes).toHaveLength(2);
    expect(calls.every((url) => url.includes('/api/v4/live/'))).toBe(true);
    expect(calls.some((url) => url.includes('/prematch/'))).toBe(false);
    expect(quotes.every((quote) => quote.metadata?.observedAt === NOW.toISOString())).toBe(true);
  });

  it('reports an unchanged version list without downloading chunks again', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push(url);
      if (url.endsWith('/en/0')) {
        return new Response(
          JSON.stringify({ top_events_versions: [7], rest_events_versions: [] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify(CS_CHUNK), { status: 200 });
    }) as unknown as typeof fetch;

    const first = await readDuelLive(NOW, {
      fetchImpl,
      sleep: noSleep,
      descriptions: DESCRIPTIONS,
    });
    expect(first.quotes).toHaveLength(2);

    calls.length = 0;
    const second = await readDuelLive(NOW, {
      fetchImpl,
      sleep: noSleep,
      descriptions: DESCRIPTIONS,
      knownVersions: new Set(first.versions),
    });
    expect(second.unchanged).toBe(true);
    expect(second.quotes).toEqual([]);
    expect(calls).toEqual([
      'https://api-a-c7818b61-600.sptpub.com/api/v4/live/brand/2482975601191952386/en/0',
    ]);
  });

  it('returns [] when BetBy has an empty live version list', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ top_events_versions: [], rest_events_versions: [] }), {
        status: 200,
      })) as unknown as typeof fetch;

    const result = await readDuelLive(NOW, {
      fetchImpl,
      sleep: noSleep,
      descriptions: DESCRIPTIONS,
    });
    expect(result.quotes).toEqual([]);
    expect(result.notes.join(' ')).toContain('version list was empty');
  });

  it('throws on a network failure instead of pretending the book is empty', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;

    await expect(
      fetchDuelLiveQuotes(NOW, {
        fetchImpl,
        sleep: noSleep,
        descriptions: DESCRIPTIONS,
      }),
    ).rejects.toThrow(/Duel live: BetBy HTTP transport failed/);
  });

  it('throws when every advertised live chunk fails', async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/en/0')) {
        return new Response(
          JSON.stringify({ top_events_versions: [7], rest_events_versions: [] }),
          { status: 200 },
        );
      }
      return new Response('chunk unavailable', { status: 500 });
    }) as unknown as typeof fetch;

    await expect(
      fetchDuelLiveQuotes(NOW, {
        fetchImpl,
        sleep: noSleep,
        descriptions: DESCRIPTIONS,
      }),
    ).rejects.toThrow(/no live chunks answered/);
  });

  it('throws when market descriptions are unavailable', async () => {
    const fetchImpl = (async () =>
      new Response('not found', { status: 404 })) as unknown as typeof fetch;

    clearDuelDescriptionsCache();
    await expect(
      fetchDuelLiveQuotes(NOW, { fetchImpl, sleep: noSleep, refreshDescriptions: true }),
    ).rejects.toThrow(/market descriptions did not answer/);
  });
});
