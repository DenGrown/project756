import { describe, expect, it } from 'vitest';
import type { RawQuote } from '../domain/types.js';
import {
  BetbyLiveCursorReader,
  createBetbyLiveCursorReader,
  readBetbyLiveCursorConfig,
  type BetbyLiveCursorConfig,
} from './betby-live-cursor.js';
import type { BetbyEndpoint } from './betby-http.js';

const endpoint: BetbyEndpoint = {
  venue: 'riobet',
  apiOrigin: 'https://book.example',
  brandId: '1234567890',
  lang: 'en',
  pageOrigin: 'https://riobet.com',
};

const DESCRIPTIONS = {
  '1': {
    id: '1',
    name: 'Result',
    market_type: 'Result',
    variants: {
      '': [{
        outcomes: [
          { id: '10', name: '{$competitor1}' },
          { id: '20', name: '{$competitor2}' },
        ],
      }],
    },
  },
  '330': {
    id: '330',
    name: '{!mapnr} map - winner',
    market_type: 'Result',
    variants: {
      '': [{
        outcomes: [
          { id: '10', name: '{$competitor1}' },
          { id: '20', name: '{$competitor2}' },
        ],
      }],
    },
  },
};

function event(id: number, odds = 2) {
  return {
    desc: {
      scheduled: 1_800_000_000,
      sport: 1,
      category: 1,
      tournament: 1,
      slug: `alpha-beta-${id}`,
      competitors: [{ id: `c${id}a`, name: `Alpha ${id}` }, { id: `c${id}b`, name: `Beta ${id}` }],
    },
    markets: {
      '1': { '': { '10': { k: odds }, '20': { k: 1.9 } } },
      '330': {
        'mapnr=1': { '10': { k: 1.7 }, '20': { k: 2.1 } },
      },
    },
  };
}

function baseline(chunkVersion = 11, generated = 1_000): unknown {
  return {
    // A chunk's `version` is the cursor to follow next, not its own id.
    version: chunkVersion + 1,
    generated,
    sports: { 1: { slug: 'counter-strike' } },
    categories: { 1: { slug: 'counter-strike-2' } },
    tournaments: { 1: { slug: 'test-cup', name: 'Test Cup' } },
    events: { e1: event(1), e2: event(2, 1.8) },
  };
}

function delta(nextVersion = 13, generated = 2_000): unknown {
  return {
    version: nextVersion,
    generated,
    events: {
      e1: {
        markets: {
          '1': { '': { '10': { k: 2.2 }, '20': { k: 1.7 } } },
          '330': null,
        },
      },
      e2: null,
    },
  };
}

interface FakeAnswer {
  body?: unknown;
  status?: number;
  timeout?: boolean;
}

function fakeFetch(handler: (url: string) => FakeAnswer):
  { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL ? input.href : input.url;
    calls.push(url);
    const answer = handler(url);
    if (answer.timeout) {
      throw Object.assign(new Error('cursor timed out'), { name: 'TimeoutError' });
    }
    return new Response(JSON.stringify(answer.body ?? {}), {
      status: answer.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function testConfig(overrides: Partial<BetbyLiveCursorConfig> = {}): BetbyLiveCursorConfig {
  return {
    enabled: true,
    venues: ['riobet', 'duel', 'bcgame', 'roobet', '500casino'],
    resyncMs: 60_000,
    staleMs: 0,
    eventTtlMs: 0,
    snapshotSyncMs: 0,
    retryMs: 0,
    maxDeltasPerCycle: 20,
    cycleBudgetMs: 1_500,
    maxDeltaBytes: 8_000_000,
    maxEvents: 50_000,
    cursorTimeoutMs: 1_000,
    fullTimeoutMs: 5_000,
    fullBudgetMs: 10_000,
    maxChunks: 40,
    gapMs: 0,
    mergeMode: 'spec',
    ...overrides,
  };
}

function makeReader(
  handler: (url: string) => FakeAnswer,
  overrides: Partial<BetbyLiveCursorConfig> = {},
  now: () => number = () => 10_000,
): { reader: BetbyLiveCursorReader; calls: string[] } {
  const { fetchImpl, calls } = fakeFetch(handler);
  const reader = new BetbyLiveCursorReader(endpoint, testConfig(overrides), DESCRIPTIONS, {
    fetchImpl,
    now,
    sleep: async () => undefined,
  });
  return { reader, calls };
}

const VERSION_LIST = { top_events_versions: [11], rest_events_versions: [] };

describe('Betby live cursor config', () => {
  it('is off by default and creates no reader, fetch or state', () => {
    const cfg = readBetbyLiveCursorConfig({});
    expect(cfg.enabled).toBe(false);
    expect(cfg.mergeMode).toBe('spec');
    expect(cfg.eventTtlMs).toBe(60_000);
    expect(cfg.snapshotSyncMs).toBe(5_000);
    expect(cfg.venues).toEqual(['duel', 'riobet', 'roobet', 'bcgame', '500casino']);

    let fetched = false;
    const reader = createBetbyLiveCursorReader(endpoint, {
      env: {},
      descriptions: DESCRIPTIONS,
      runtime: {
        fetchImpl: (async () => {
          fetched = true;
          throw new Error('must not fetch');
        }) as unknown as typeof fetch,
      },
    });
    expect(reader).toBeNull();
    expect(fetched).toBe(false);
  });

  it('parses the flag, venue allowlist and merge mode', () => {
    const cfg = readBetbyLiveCursorConfig({
      BETBY_LIVE_CURSOR: 'true',
      BETBY_LIVE_CURSOR_VENUES: 'duel, bcgame,duel,unknown',
      BETBY_LIVE_CURSOR_MERGE: 'market',
      BETBY_LIVE_CURSOR_RESYNC_MS: '120000',
      BETBY_LIVE_CURSOR_EVENT_TTL_MS: '90000',
      BETBY_LIVE_CURSOR_SNAPSHOT_SYNC_MS: '3000',
      BETBY_LIVE_CURSOR_TIMEOUT_MS: '1500',
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.venues).toEqual(['duel', 'bcgame']);
    expect(cfg.mergeMode).toBe('market');
    expect(cfg.resyncMs).toBe(120_000);
    expect(cfg.eventTtlMs).toBe(90_000);
    expect(cfg.snapshotSyncMs).toBe(3_000);
  });

  it('does not create a reader for a venue outside the allowlist', () => {
    const reader = createBetbyLiveCursorReader(endpoint, {
      config: testConfig({ venues: ['duel'] }),
      descriptions: DESCRIPTIONS,
    });
    expect(reader).toBeNull();
  });

  it('treats an explicit but unknown allowlist as disabled, not as all venues', () => {
    const cfg = readBetbyLiveCursorConfig({
      BETBY_LIVE_CURSOR: 'true',
      BETBY_LIVE_CURSOR_VENUES: 'not-a-venue',
    });
    expect(cfg.venues).toEqual([]);
    const reader = createBetbyLiveCursorReader(endpoint, {
      config: cfg,
      descriptions: DESCRIPTIONS,
    });
    expect(reader).toBeNull();
  });
});

describe('Betby live cursor state', () => {
  it('builds a complete baseline, then merges delta prices and tombstones', async () => {
    const { reader, calls } = makeReader((url) => {
      if (url.endsWith('/en/0')) return { body: VERSION_LIST };
      if (url.endsWith('/en/11')) return { body: baseline() };
      if (url.endsWith('/en/12')) return { body: delta(13) };
      return { body: { version: 13, generated: 2_000, events: {} } };
    });

    const first = await reader.poll();
    expect(first.status).toBe('baseline');
    expect(first.publish).toBe(true);
    expect(first.cursor).toBe(12);
    expect(first.eventCount).toBe(2);
    expect(first.quotes).toHaveLength(8); // two events x (match winner + map winner)
    expect(first.quotes.find((quote) => quote.externalOutcomeId.endsWith(':mw:home'))?.rawValue)
      .toBe(2);

    const second = await reader.poll();
    expect(second.status).toBe('delta');
    expect(second.publish).toBe(true);
    expect(second.cursor).toBe(13);
    expect(second.appliedThisCycle).toBe(1);
    expect(second.behind).toBe(false);
    expect(second.eventCount).toBe(1);
    expect(second.deletedEventsTotal).toBe(1);
    expect(second.deletedMarketsTotal).toBe(1);
    expect(second.quotes).toHaveLength(2); // e1 match winner only, map market deleted
    expect(second.quotes.find((quote) => quote.externalOutcomeId.endsWith(':mw:home'))?.rawValue)
      .toBe(2.2);
    expect(second.quotes.some((quote) => quote.externalEventId.includes('e2'))).toBe(false);

    const third = await reader.poll();
    expect(third.status).toBe('idle');
    expect(third.publish).toBe(true);
    expect(third.cursor).toBe(13);
    expect(third.eventCount).toBe(1);
    expect(third.quotes).toHaveLength(2);

    // The baseline read only happens once; later cycles are cursor requests.
    expect(calls.filter((url) => url.endsWith('/en/0'))).toHaveLength(1);
    expect(calls.filter((url) => url.endsWith('/en/11'))).toHaveLength(1);
    expect(calls.filter((url) => url.endsWith('/en/12'))).toHaveLength(1); // delta
    expect(calls.filter((url) => url.endsWith('/en/13'))).toHaveLength(2); // heartbeat + idle heartbeat
  });

  it('rejects a partial baseline and keeps the previous complete state', async () => {
    let complete = false;
    const { reader } = makeReader((url) => {
      if (url.endsWith('/en/0')) {
        return {
          body: complete
            ? VERSION_LIST
            : { top_events_versions: [11, 12], rest_events_versions: [] },
        };
      }
      if (url.endsWith('/en/11')) return { body: baseline() };
      if (url.endsWith('/en/12') && !complete) return { status: 404 };
      return { body: { version: 12, generated: 2_000, events: {} } };
    });

    const failed = await reader.poll();
    expect(failed.status).toBe('error');
    expect(failed.publish).toBe(false);
    expect(failed.quotes).toHaveLength(0);
    expect(failed.cursor).toBeNull();
    expect(failed.notes.join(' ')).toContain('partial full read');
    expect(reader.cursor()).toBeNull();

    complete = true;
    const recovered = await reader.poll();
    expect(recovered.status).toBe('baseline');
    expect(recovered.publish).toBe(true);
    expect(recovered.cursor).toBe(12);
    expect(recovered.eventCount).toBe(2);
    expect(reader.cursor()).toBe(12);
  });

  it('treats a cursor timeout as idle and keeps the complete state', async () => {
    let timeout = false;
    const { reader, calls } = makeReader((url) => {
      if (url.endsWith('/en/0')) return { body: VERSION_LIST };
      if (url.endsWith('/en/11')) return { body: baseline() };
      if (url.endsWith('/en/12')) {
        return timeout ? { timeout: true } : { body: delta(13) };
      }
      return { body: { version: 13, generated: 2_000, events: {} } };
    });

    // First cycle is the full snapshot; make the cursor request time out only
    // after the baseline has been established.
    const first = await reader.poll();
    expect(first.status).toBe('baseline');
    expect(first.cursor).toBe(12);

    timeout = true;
    const timedOut = await reader.poll();
    expect(timedOut.status).toBe('idle');
    expect(timedOut.publish).toBe(true);
    expect(timedOut.cursor).toBe(12);
    expect(timedOut.eventCount).toBe(2);
    expect(timedOut.notes.join(' ')).toContain('timed out');

    timeout = false;
    const recovered = await reader.poll();
    expect(recovered.status).toBe('delta');
    expect(recovered.cursor).toBe(13);
    expect(recovered.eventCount).toBe(1);
    expect(calls.filter((url) => url.endsWith('/en/0'))).toHaveLength(1);
  });

  it('applies a terminal same-version payload once and ignores the repeat', async () => {
    const terminal = {
      version: 12,
      generated: 2_000,
      events: {
        e1: { markets: { '1': { '': { '10': { k: 3 }, '20': { k: 1.4 } } } } },
      },
    };
    const { reader } = makeReader((url) => {
      if (url.endsWith('/en/0')) return { body: VERSION_LIST };
      if (url.endsWith('/en/11')) return { body: baseline() };
      return { body: terminal };
    });

    const first = await reader.poll();
    expect(first.status).toBe('baseline');
    expect(first.cursor).toBe(12);

    const terminalRead = await reader.poll();
    expect(terminalRead.status).toBe('delta');
    expect(terminalRead.cursor).toBe(12); // the terminal chunk does not advance
    expect(terminalRead.appliedThisCycle).toBe(1);
    expect(terminalRead.quotes.find((quote) => quote.externalOutcomeId.endsWith(':mw:home'))?.rawValue)
      .toBe(3);

    const repeated = await reader.poll();
    expect(repeated.status).toBe('idle');
    expect(repeated.cursor).toBe(12);
    expect(repeated.appliedThisCycle).toBe(0);
    expect(repeated.quotes.find((quote) => quote.externalOutcomeId.endsWith(':mw:home'))?.rawValue)
      .toBe(3);
  });

  it('keeps a complete state when the delta chain is not caught up in one cycle', async () => {
    const { reader } = makeReader((url) => {
      if (url.endsWith('/en/0')) return { body: VERSION_LIST };
      if (url.endsWith('/en/11')) return { body: baseline() };
      if (url.endsWith('/en/12')) return { body: delta(13) };
      if (url.endsWith('/en/13')) {
        return {
          body: {
            version: 14,
            generated: 3_000,
            events: {
              e1: { markets: { '1': { '': { '10': { k: 2.4 }, '20': { k: 1.6 } } } } },
            },
          },
        };
      }
      return { body: { version: 14, generated: 3_000, events: {} } };
    }, { maxDeltasPerCycle: 1, cycleBudgetMs: 60_000 });

    const first = await reader.poll();
    expect(first.status).toBe('baseline');
    expect(first.cursor).toBe(12);

    const partialCatchUp = await reader.poll();
    expect(partialCatchUp.status).toBe('delta');
    expect(partialCatchUp.cursor).toBe(13);
    expect(partialCatchUp.appliedThisCycle).toBe(1);
    expect(partialCatchUp.behind).toBe(true);
    expect(partialCatchUp.publish).toBe(true);
    expect(partialCatchUp.notes.join(' ')).toContain('may still be ahead');
    // The state is complete at cursor 13: e2 was explicitly deleted and the
    // e1 price is the one from that delta.
    expect(partialCatchUp.eventCount).toBe(1);
    expect(partialCatchUp.quotes.find((quote) => quote.externalOutcomeId.endsWith(':mw:home'))?.rawValue)
      .toBe(2.2);

    const next = await reader.poll();
    expect(next.status).toBe('delta');
    expect(next.cursor).toBe(14);
    expect(next.quotes.find((quote) => quote.externalOutcomeId.endsWith(':mw:home'))?.rawValue)
      .toBe(2.4);

    const idle = await reader.poll();
    expect(idle.status).toBe('idle');
    expect(idle.cursor).toBe(14);
    expect(idle.behind).toBe(false);
  });

  it('rebases after the resync interval instead of mixing an old snapshot', async () => {
    let now = 10_000;
    let baselineVersion = 11;
    const { reader, calls } = makeReader((url) => {
      if (url.endsWith('/en/0')) {
        return { body: { top_events_versions: [baselineVersion], rest_events_versions: [] } };
      }
      if (url.endsWith(`/en/${baselineVersion}`)) {
        const chunk = baseline(baselineVersion) as Record<string, unknown>;
        if (baselineVersion === 21) {
          chunk.events = { e3: event(3, 2.5) };
        }
        return { body: chunk };
      }
      return { body: { version: baselineVersion, generated: 2_000, events: {} } };
    }, { resyncMs: 1_000 }, () => now);

    const first = await reader.poll();
    expect(first.status).toBe('baseline');
    expect(first.cursor).toBe(12);

    baselineVersion = 21;
    now += 1_500;
    const resynced = await reader.poll();
    expect(resynced.status).toBe('resync');
    expect(resynced.publish).toBe(true);
    expect(resynced.cursor).toBe(22);
    expect(resynced.eventCount).toBe(1);
    expect(resynced.resyncs).toBe(1);
    expect(resynced.quotes[0]?.externalEventId).toContain('e3');
    expect(calls.filter((url) => url.endsWith('/en/0'))).toHaveLength(2);
  });

  it('rebases when the cursor is gone', async () => {
    let gone = true;
    const { reader } = makeReader((url) => {
      if (url.endsWith('/en/0')) return { body: VERSION_LIST };
      if (url.endsWith('/en/11')) return { body: baseline() };
      if (url.endsWith('/en/12')) {
        return gone ? { status: 404 } : { body: { version: 13, generated: 2_000, events: {} } };
      }
      return { body: { version: 12, generated: 2_000, events: {} } };
    });

    const first = await reader.poll();
    expect(first.status).toBe('baseline');
    expect(first.cursor).toBe(12);

    const failed = await reader.poll();
    expect(failed.status).toBe('error');
    expect(failed.publish).toBe(true); // last complete state is still publishable
    expect(failed.cursor).toBe(12);
    expect(failed.reason).toContain('gone');

    gone = false;
    const resynced = await reader.poll();
    expect(resynced.status).toBe('resync');
    expect(resynced.cursor).toBe(12);
    expect(resynced.resyncs).toBe(1);
  });

  it('does not re-apply a known version when the cursor chain rewinds', async () => {
    let rewind = false;
    const { reader } = makeReader((url) => {
      if (url.endsWith('/en/0')) return { body: VERSION_LIST };
      if (url.endsWith('/en/11')) return { body: baseline() };
      if (url.endsWith('/en/12')) return { body: delta(13) };
      if (url.endsWith('/en/13')) {
        return { body: rewind ? delta(11) : { version: 13, generated: 3_000, events: {} } };
      }
      return { body: { version: 13, generated: 3_000, events: {} } };
    });

    await reader.poll(); // baseline at 12
    const firstDelta = await reader.poll(); // 12 -> 13
    expect(firstDelta.cursor).toBe(13);

    // A rewound answer would be a duplicate of an already applied version;
    // it must not be merged again.
    rewind = true;
    const rewound = await reader.poll();
    expect(rewound.status).toBe('error');
    expect(rewound.reason).toContain('rewound');
    expect(rewound.cursor).toBe(13);
    expect(rewound.quotes.find((quote) => quote.externalOutcomeId.endsWith(':mw:home'))?.rawValue)
      .toBe(2.2);
  });

  it('stamps live quotes with the real BetBy generated of their own event', async () => {
    const g1 = 1_764_000_000_000;
    const g2 = g1 + 1_000;
    const g3 = g2 + 30_000;
    const { reader } = makeReader((url) => {
      if (url.endsWith('/en/0')) {
        return { body: { top_events_versions: [11, 12], rest_events_versions: [] } };
      }
      if (url.endsWith('/en/11')) {
        return { body: { version: 12, generated: g1, events: { e1: event(1) } } };
      }
      if (url.endsWith('/en/12')) {
        return { body: { version: 13, generated: g2, events: { e2: event(2) } } };
      }
      if (url.endsWith('/en/13')) {
        return {
          body: {
            version: 14,
            generated: g3,
            events: {
              e1: { markets: { '1': { '': { '10': { k: 2.5 }, '20': { k: 1.5 } } } } },
            },
          },
        };
      }
      return { body: { version: 14, generated: g3, events: {} } };
    }, {}, () => g3 + 5_000);

    const sourceOf = (quotes: RawQuote[], eventId: string): string | undefined =>
      quotes.find((quote) => quote.externalEventId.endsWith(`_${eventId}`))?.sourceUpdatedAt;

    const first = await reader.poll();
    expect(first.status).toBe('baseline');
    expect(sourceOf(first.quotes, 'e1')).toBe(new Date(g1).toISOString());
    expect(sourceOf(first.quotes, 'e2')).toBe(new Date(g2).toISOString());

    const second = await reader.poll();
    expect(second.status).toBe('delta');
    expect(sourceOf(second.quotes, 'e1')).toBe(new Date(g3).toISOString());
    // e2 was not mentioned by the delta and keeps its real, older timestamp.
    expect(sourceOf(second.quotes, 'e2')).toBe(new Date(g2).toISOString());
  });

  it('does not invent a source timestamp when a chunk has no generated', async () => {
    const { reader } = makeReader((url) => {
      if (url.endsWith('/en/0')) return { body: VERSION_LIST };
      if (url.endsWith('/en/11')) {
        return { body: { version: 12, events: { e1: event(1) } } };
      }
      return { body: { version: 12, events: {} } };
    }, {}, () => 1_764_000_010_000);

    const first = await reader.poll();
    expect(first.status).toBe('baseline');
    expect(first.quotes).toHaveLength(4);
    expect(first.quotes.every((quote) => quote.sourceUpdatedAt === undefined)).toBe(true);
  });

  it('discovers a newly published snapshot event without moving the delta cursor', async () => {
    let now = 10_000;
    let snapshotVersion = 11;
    const g2 = 1_764_000_030_000;
    const { reader, calls } = makeReader((url) => {
      if (url.endsWith('/en/0')) {
        return { body: { top_events_versions: [snapshotVersion], rest_events_versions: [] } };
      }
      if (url.endsWith('/en/11')) return { body: baseline() };
      if (url.endsWith('/en/21')) {
        return { body: { version: 22, generated: g2, events: { e3: event(3) } } };
      }
      return { body: { version: 12, generated: 2_000, events: {} } };
    }, { snapshotSyncMs: 5_000 }, () => now);

    const first = await reader.poll();
    expect(first.status).toBe('baseline');
    expect(first.eventCount).toBe(2);
    expect(reader.cursor()).toBe(12);

    snapshotVersion = 21;
    now = 16_000;
    const synced = await reader.poll();
    // The snapshot chunk is merged, but the delta cursor stays where it was:
    // the new snapshot's `version` is not used as a cursor.
    expect(reader.cursor()).toBe(12);
    expect(synced.snapshotSyncs).toBe(1);
    expect(synced.snapshotEventsAdded).toBe(1);
    expect(synced.eventCount).toBe(3);
    expect(synced.quotes.find((quote) => quote.externalEventId.endsWith('_e3'))?.sourceUpdatedAt)
      .toBe(new Date(g2).toISOString());
    expect(calls.filter((url) => url.endsWith('/en/21'))).toHaveLength(1);
  });

  it('does not let an older snapshot overwrite a newer delta event', async () => {
    let now = 10_000;
    let snapshotVersion = 11;
    const gDelta = 1_764_000_030_000;
    const gOldSnapshot = 1_764_000_000_000;
    const { reader } = makeReader((url) => {
      if (url.endsWith('/en/0')) {
        return { body: { top_events_versions: [snapshotVersion], rest_events_versions: [] } };
      }
      if (url.endsWith('/en/11')) return { body: baseline() };
      if (url.endsWith('/en/12')) {
        return {
          body: {
            version: 13,
            generated: gDelta,
            events: {
              e1: { markets: { '1': { '': { '10': { k: 3.3 }, '20': { k: 1.3 } } } } },
            },
          },
        };
      }
      if (url.endsWith('/en/21')) {
        return {
          body: {
            version: 22,
            generated: gOldSnapshot,
            events: { e1: event(1, 9.9) },
          },
        };
      }
      return { body: { version: 13, generated: gDelta, events: {} } };
    }, { snapshotSyncMs: 5_000 }, () => now);

    await reader.poll(); // baseline cursor 12
    const deltaRead = await reader.poll(); // e1 = 3.3 at gDelta
    expect(deltaRead.status).toBe('delta');
    expect(deltaRead.quotes.find((quote) => quote.externalOutcomeId.endsWith(':mw:home'))?.rawValue)
      .toBe(3.3);

    snapshotVersion = 21;
    now = 16_000;
    const synced = await reader.poll();
    // The snapshot is older than the delta and must not rewind the price.
    expect(synced.snapshotEventsAdded).toBe(0);
    expect(synced.quotes.find((quote) => quote.externalOutcomeId.endsWith(':mw:home'))?.rawValue)
      .toBe(3.3);
  });

  it('records a specifier tombstone when a match-winner market is removed', async () => {
    const { reader } = makeReader((url) => {
      if (url.endsWith('/en/0')) return { body: VERSION_LIST };
      if (url.endsWith('/en/11')) return { body: baseline() };
      if (url.endsWith('/en/12')) {
        return {
          body: {
            version: 13,
            generated: 2_000,
            events: { e1: { markets: { '1': { '': null } } } },
          },
        };
      }
      return { body: { version: 13, generated: 2_000, events: {} } };
    });

    const first = await reader.poll();
    expect(first.quotes.some(
      (quote) => quote.externalEventId.endsWith('_e1')
        && quote.externalMarketId.endsWith(':mw'),
    )).toBe(true);

    const second = await reader.poll();
    expect(second.status).toBe('delta');
    expect(second.quotes.some(
      (quote) => quote.externalEventId.endsWith('_e1')
        && quote.externalMarketId.endsWith(':mw'),
    )).toBe(false);
    expect(second.deletedSpecifiers).toContain('e1:1:');
  });

  it('expires events older than the event TTL and rebases in the same cycle', async () => {
    const { reader } = makeReader((url) => {
      if (url.endsWith('/en/0')) return { body: VERSION_LIST };
      if (url.endsWith('/en/11')) return { body: baseline() };
      return { body: { version: 12, generated: 2_000, events: {} } };
    }, { eventTtlMs: 5_000 }, () => 10_000);

    const first = await reader.poll();
    expect(first.status).toBe('baseline');
    expect(first.eventCount).toBe(2);

    // The baseline chunk's generated is 1_000 and wall clock is 10_000: both
    // events are older than the 5 s TTL. They must not be republished; the
    // complete rebase re-validates them against the venue.
    const second = await reader.poll();
    expect(second.status).toBe('resync');
    expect(second.resyncs).toBe(1);
    expect(second.expiredThisCycle).toBe(2);
    expect(second.expiredEventsTotal).toBe(2);
    expect(second.notes.join(' ')).toContain('TTL expired 2 event(s)');
    // The full snapshot still contains them, so the complete state is back.
    expect(second.eventCount).toBe(2);
    expect(second.quotes).toHaveLength(8);
    expect(second.expiredEvents).toEqual([]);
  });

  it('keeps expired events unpublished when their TTL rebase fails', async () => {
    let failFull = false;
    const { reader } = makeReader((url) => {
      if (url.endsWith('/en/0')) {
        return failFull ? { status: 500 } : { body: VERSION_LIST };
      }
      if (url.endsWith('/en/11')) {
        return failFull ? { status: 500 } : { body: baseline() };
      }
      return { body: { version: 12, generated: 2_000, events: {} } };
    }, { eventTtlMs: 5_000 }, () => 10_000);

    const first = await reader.poll();
    expect(first.status).toBe('baseline');

    failFull = true;
    const failed = await reader.poll();
    expect(failed.status).toBe('error');
    expect(failed.expiredThisCycle).toBe(2);
    expect(failed.expiredEventsTotal).toBe(2);
    expect(failed.notes.join(' ')).toContain('empty full read');
    // The old events are gone, not re-stamped with the rebase attempt time.
    expect(failed.eventCount).toBe(0);
    expect(failed.quotes).toHaveLength(0);
    expect([...failed.expiredEvents].sort()).toEqual(['e1', 'e2']);

    failFull = false;
    const recovered = await reader.poll();
    expect(recovered.status).toBe('resync');
    expect(recovered.eventCount).toBe(2);
    expect(recovered.quotes).toHaveLength(8);
    expect(recovered.expiredEvents).toEqual([]);
  });

  it('can disable the event TTL with 0', async () => {
    let now = 10_000;
    const { reader } = makeReader((url) => {
      if (url.endsWith('/en/0')) return { body: VERSION_LIST };
      if (url.endsWith('/en/11')) return { body: baseline() };
      return { body: { version: 12, generated: 2_000, events: {} } };
    }, { eventTtlMs: 0 }, () => now);

    await reader.poll();
    // Older than the 5 s TTL would allow, but before the periodic resync.
    now = 50_000;
    const next = await reader.poll();
    expect(next.status).toBe('idle');
    expect(next.eventCount).toBe(2);
    expect(next.expiredThisCycle).toBe(0);
    expect(next.expiredEventsTotal).toBe(0);
  });
});
