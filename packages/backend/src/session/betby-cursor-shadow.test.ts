import { describe, expect, it } from 'vitest';
import {
  BetbyCursorState,
  compareSnapshots,
  readBetbyCursorShadowConfig,
  runBetbyCursorShadow,
  snapshotFromQuotes,
  startBetbyCursorShadow,
  type BetbyCursorShadowConfig,
} from './betby-cursor-shadow.js';
import type { RawQuote } from '../domain/types.js';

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
  '2': {
    id: '2',
    name: 'Total',
    market_type: 'Total',
    variants: { '': [{ outcomes: [{ id: '30', name: 'Over' }] }] },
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
      competitors: [{ id: 'c1', name: 'Alpha' }, { id: 'c2', name: 'Beta' }],
    },
    markets: {
      '1': { '': { '10': { k: odds }, '20': { k: 1.9 } } },
      '2': { '': { '30': { k: 1.8 } } },
      '330': {
        'mapnr=1': { '10': { k: 1.7 }, '20': { k: 2.1 } },
        'mapnr=2': { '10': { k: 1.6 }, '20': { k: 2.2 } },
      },
    },
  };
}

function baseline() {
  return [{
    version: 12,
    generated: 1_000,
    sports: { 1: { slug: 'counter-strike' } },
    categories: { 1: { slug: 'counter-strike-2' } },
    tournaments: { 1: { slug: 'test-cup', name: 'Test Cup' } },
    events: { e1: event(1), e2: event(2) },
  }];
}

function delta() {
  return {
    version: 13,
    generated: 2_000,
    events: {
      e1: {
        markets: {
          '1': { '': { '10': { k: 2.1 }, '20': { k: 1.7 } } },
          '2': null,
          '330': { 'mapnr=2': { '10': { k: 1.5 }, '20': { k: 2.4 } } },
        },
      },
      e2: null,
      e3: {
        desc: {
          scheduled: 1_800_000_100,
          sport: 1,
          competitors: [{ id: 'c3', name: 'Gamma' }, { id: 'c4', name: 'Delta' }],
        },
        markets: { '1': { '': { '10': { k: 2.5 }, '20': { k: 1.5 } } } },
      },
    },
  };
}

function stateWithBaseline(mode: 'spec' | 'market' = 'spec'): BetbyCursorState {
  const state = new BetbyCursorState('duel', 'prematch', mode);
  state.reset(baseline(), { receivedAt: 1_000, versions: [12] });
  return state;
}

function quote(partial: Partial<RawQuote>): RawQuote {
  return {
    sourceId: 'duel',
    externalEventId: 'betby_duel_e1',
    externalMarketId: 'betby_duel_e1:mw',
    externalOutcomeId: 'betby_duel_e1:mw:home',
    rawEventTitle: 'Alpha - Beta',
    rawMarketTitle: 'Match Winner (12)',
    rawOutcomeLabel: 'Home',
    rawValue: 2,
    oddsType: 'decimal',
    side: 'yes',
    currency: 'USD',
    commissionRate: 0,
    priceSide: 'ask',
    marketStatus: 'open',
    eventUrl: 'https://duel.com/sports',
    metadata: { sport: 'esports' },
    ...partial,
  };
}

describe('Betby cursor shadow config', () => {
  it('is off by default and starts nothing', () => {
    const cfg = readBetbyCursorShadowConfig({});
    expect(cfg.enabled).toBe(false);
    expect(cfg.venues).toEqual(['duel', 'riobet']);

    let fetched = false;
    const handle = startBetbyCursorShadow({
      env: {},
      runtime: {
        fetchImpl: (async () => {
          fetched = true;
          throw new Error('must not fetch');
        }) as unknown as typeof fetch,
      },
    });
    expect(handle).toBeNull();
    expect(fetched).toBe(false);
  });

  it('parses the flag and conservative overrides', () => {
    const cfg = readBetbyCursorShadowConfig({
      BETBY_CURSOR_SHADOW: 'true',
      BETBY_CURSOR_SHADOW_VENUES: 'duel',
      BETBY_CURSOR_SHADOW_KIND: 'live',
      BETBY_CURSOR_SHADOW_MERGE: 'market',
      BETBY_CURSOR_SHADOW_COMPARE_MS: '30000',
      BETBY_CURSOR_SHADOW_SPORTS: 'all',
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.venues).toEqual(['duel']);
    expect(cfg.kind).toBe('live');
    expect(cfg.mergeMode).toBe('market');
    expect(cfg.compareMs).toBe(30_000);
    expect(cfg.sports).toEqual(['all']);
  });

  it('returns a disabled summary without touching the network', async () => {
    const summary = await runBetbyCursorShadow({ env: {} });
    expect(summary.enabled).toBe(false);
    expect(summary.venues).toEqual([]);
  });
});

describe('Betby cursor state', () => {
  it('merges deltas, deletes null events and null markets, and preserves descriptions', () => {
    const state = stateWithBaseline('spec');
    expect(state.events.size).toBe(2);
    expect(state.cursor).toBe(12);

    const stats = state.applyDelta(delta(), { receivedAt: 2_000, bytes: 123 });
    expect(stats.eventsDeleted).toBe(1);
    expect(state.cursor).toBe(13);
    expect(state.events.has('e2')).toBe(false);
    expect(state.events.has('e3')).toBe(true);

    const e1 = state.events.get('e1')!;
    expect(e1.desc).toMatchObject({ slug: 'alpha-beta-1' });
    expect((e1.markets as Record<string, unknown>)['2']).toBeUndefined();
    expect((e1.markets as Record<string, unknown>)['330']).toMatchObject({
      'mapnr=1': { '10': { k: 1.7 } },
      'mapnr=2': { '10': { k: 1.5 } },
    });
    expect(state.deletedEventSet().has('e2')).toBe(true);
    expect(state.deletedMarketSet().has('e1:2')).toBe(true);
    expect(state.generatedForEvent('e1')).toBe(2_000);

    const quotes = state.toQuotes({
      descriptions: DESCRIPTIONS,
      brandId: 'brand',
      lang: 'en',
    }).filter((quote) => quote.metadata?.sport === 'esports');
    expect(quotes.length).toBe(8);
    expect(quotes.find((quote) => quote.externalOutcomeId === 'betby_duel_e1:mw:home')?.rawValue)
      .toBe(2.1);
    expect(state.rawMarketCount()).toBeGreaterThan(0);
  });

  it('market mode replaces a market entry, spec mode keeps untouched specifiers', () => {
    const spec = stateWithBaseline('spec');
    spec.applyDelta(delta(), { receivedAt: 2_000 });
    const specMaps = (spec.events.get('e1')!.markets as Record<string, unknown>)['330'];
    expect(specMaps).toHaveProperty('mapnr=1');
    expect(specMaps).toHaveProperty('mapnr=2');

    const market = stateWithBaseline('market');
    market.applyDelta(delta(), { receivedAt: 2_000 });
    const marketMaps = (market.events.get('e1')!.markets as Record<string, unknown>)['330'];
    expect(marketMaps).not.toHaveProperty('mapnr=1');
    expect(marketMaps).toHaveProperty('mapnr=2');
  });

  it('re-adds an event that was previously deleted', () => {
    const state = stateWithBaseline();
    state.applyDelta({ version: 13, generated: 2_000, events: { e2: null } }, { receivedAt: 2_000 });
    expect(state.events.has('e2')).toBe(false);
    state.applyDelta({
      version: 14,
      generated: 3_000,
      events: { e2: { desc: event(2).desc, markets: { '1': { '': { '10': { k: 2.2 } } } } } },
    }, { receivedAt: 3_000 });
    expect(state.events.has('e2')).toBe(true);
    expect(state.deletedEventSet().has('e2')).toBe(false);
  });
});

describe('Betby cursor comparison', () => {
  const now = 10_000;

  it('reports missing/extra quote keys, price changes and coverage', () => {
    const full = snapshotFromQuotes(
      [
        quote({ externalOutcomeId: 'q1', rawValue: 2 }),
        quote({ externalOutcomeId: 'q2', rawValue: 1.8 }),
      ],
      new Set(['e1', 'e2']),
      new Map([['e1', 9_000], ['e2', 9_000]]),
      now,
      { generatedAt: 9_000 },
    );
    const cursor = snapshotFromQuotes(
      [
        quote({ externalOutcomeId: 'q1', rawValue: 2.1 }),
        quote({ externalOutcomeId: 'q3', rawValue: 1.5 }),
      ],
      new Set(['e1']),
      new Map([['e1', 9_500]]),
      now,
      { generatedAt: 9_500 },
    );

    const comparison = compareSnapshots(full, cursor, {
      divergencePct: 0.5,
      venue: 'duel',
      kind: 'prematch',
      mode: 'full-read',
      now,
      cursorVersion: 13,
      deltasApplied: 1,
    });

    expect(comparison.quotes.missingInCursor).toBe(1);
    expect(comparison.quotes.extraInCursor).toBe(1);
    expect(comparison.prices.changed).toBe(1);
    expect(comparison.prices.samples[0]?.key).toBe('q1');
    expect(comparison.events.missingInCursor).toBe(1);
    expect(comparison.coverage.eventsPct).toBe(50);
    expect(comparison.divergence.isDivergence).toBe(true);
    expect(comparison.divergence.reasons.length).toBeGreaterThan(0);
  });

  it('classifies a quote from a market deleted by the cursor as full-read staleness', () => {
    const full = snapshotFromQuotes(
      [
        quote({ externalOutcomeId: 'q1' }),
        quote({
          externalOutcomeId: 'q2',
          externalEventId: 'betby_duel_e2',
          metadata: { sport: 'esports', betbyMarketId: '330' },
        }),
      ],
      new Set(['e1', 'e2']),
      new Map(),
      now,
    );
    const cursor = snapshotFromQuotes(
      [quote({ externalOutcomeId: 'q1' })],
      new Set(['e1', 'e2']),
      new Map(),
      now,
      { deletedMarkets: new Set(['e2:330']) },
    );

    const comparison = compareSnapshots(full, cursor, {
      divergencePct: 0.5,
      venue: 'duel',
      kind: 'prematch',
      mode: 'full-read',
      now,
      cursorVersion: 13,
      deltasApplied: 1,
    });

    expect(comparison.quotes.missingInCursor).toBe(0);
    expect(comparison.quotes.fullDeleted).toBe(1);
    expect(comparison.divergence.isDivergence).toBe(false);
  });

  it('classifies quotes removed by the cursor as full-read staleness, not missing coverage', () => {
    const full = snapshotFromQuotes(
      [
        quote({ externalOutcomeId: 'q1' }),
        quote({ externalOutcomeId: 'q2', externalEventId: 'betby_duel_e2' }),
      ],
      new Set(['e1', 'e2']),
      new Map(),
      now,
    );
    const cursor = snapshotFromQuotes(
      [quote({ externalOutcomeId: 'q1' })],
      new Set(['e1']),
      new Map(),
      now,
      { deletedEvents: new Set(['e2']) },
    );

    const comparison = compareSnapshots(full, cursor, {
      divergencePct: 0.5,
      venue: 'duel',
      kind: 'prematch',
      mode: 'full-read',
      now,
      cursorVersion: 13,
      deltasApplied: 1,
    });

    expect(comparison.quotes.missingInCursor).toBe(0);
    expect(comparison.quotes.fullDeleted).toBe(1);
    expect(comparison.events.fullDeleted).toBe(1);
    expect(comparison.divergence.isDivergence).toBe(false);
  });

  it('classifies a specifier tombstoned by the cursor as full-read staleness', () => {
    const full = snapshotFromQuotes(
      [
        quote({
          externalOutcomeId: 'q1',
          metadata: { sport: 'esports', betbyMarketId: '1' },
        }),
      ],
      new Set(['e1']),
      new Map(),
      now,
    );
    const cursor = snapshotFromQuotes(
      [],
      new Set(['e1']),
      new Map(),
      now,
      { deletedSpecifiers: new Set(['e1:1:']) },
    );

    const comparison = compareSnapshots(full, cursor, {
      divergencePct: 0.5,
      venue: 'duel',
      kind: 'prematch',
      mode: 'full-read',
      now,
      cursorVersion: 13,
      deltasApplied: 1,
    });

    expect(comparison.quotes.missingInCursor).toBe(0);
    expect(comparison.quotes.fullDeleted).toBe(1);
    expect(comparison.divergence.isDivergence).toBe(false);
  });

  it('classifies events removed by the cursor TTL as intentional age-out', () => {
    const full = snapshotFromQuotes(
      [
        quote({ externalOutcomeId: 'q1' }),
        quote({ externalOutcomeId: 'q2', externalEventId: 'betby_duel_e2' }),
      ],
      new Set(['e1', 'e2']),
      new Map(),
      now,
    );
    const cursor = snapshotFromQuotes(
      [quote({ externalOutcomeId: 'q1' })],
      new Set(['e1']),
      new Map(),
      now,
      { expiredEvents: new Set(['e2']) },
    );

    const comparison = compareSnapshots(full, cursor, {
      divergencePct: 0.5,
      venue: 'duel',
      kind: 'prematch',
      mode: 'full-read',
      now,
      cursorVersion: 13,
      deltasApplied: 1,
    });

    expect(comparison.quotes.missingInCursor).toBe(0);
    expect(comparison.quotes.ttlExpired).toBe(1);
    expect(comparison.events.missingInCursor).toBe(0);
    expect(comparison.events.ttlExpired).toBe(1);
    expect(comparison.cursorState.expiredEvents).toBe(1);
    expect(comparison.divergence.isDivergence).toBe(false);
  });
});

describe('Betby cursor shadow loop', () => {
  it('reads a baseline, follows one delta, compares with a full read and never publishes', async () => {
    const calls: string[] = [];
    const body = (url: string): unknown => {
      if (url.includes('/api/v3/descriptions/')) return DESCRIPTIONS;
      if (/\/prematch\/brand\/[^/]+\/en\/0$/.test(url)) {
        return { top_events_versions: [12], rest_events_versions: [] };
      }
      if (/\/prematch\/brand\/[^/]+\/en\/12$/.test(url)) return baseline()[0];
      if (/\/prematch\/brand\/[^/]+\/en\/13$/.test(url)) return delta();
      return { version: 13, generated: 3_000, events: {} };
    };
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      return new Response(JSON.stringify(body(url)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const base = readBetbyCursorShadowConfig({
      BETBY_CURSOR_SHADOW: 'true',
      BETBY_CURSOR_SHADOW_VENUES: 'duel',
      BETBY_CURSOR_SHADOW_SPORTS: 'all',
    });
    const cfg: BetbyCursorShadowConfig = {
      ...base,
      compareMs: 20,
      resyncMs: 60_000,
      pollMs: 1,
      durationMs: 120,
      fullDeltaHops: 1,
      timeoutMs: 5_000,
      readBudgetMs: 10_000,
      maxChunks: 10,
      outFile: null,
      dbFile: null,
    };
    // The endpoint table uses the live brand id; the fake only keys on "brand".
    const summary = await runBetbyCursorShadow({
      config: { ...cfg, venues: ['duel'] },
      runtime: {
        fetchImpl,
        sleep: async () => undefined,
        now: () => Date.now(),
      },
    });

    expect(summary.enabled).toBe(true);
    const venue = summary.venues[0]!;
    expect(venue.baselines).toBeGreaterThanOrEqual(1);
    expect(venue.deltas.count).toBeGreaterThanOrEqual(1);
    expect(venue.comparisonCount).toBeGreaterThanOrEqual(2);
    expect(venue.comparisons.some((entry) => entry.mode === 'baseline-fidelity')).toBe(true);
    expect(venue.comparisons.some((entry) => entry.mode === 'full-read')).toBe(true);
    expect(venue.final?.appliedDeltas).toBeGreaterThanOrEqual(1);
    // The shadow only knows the public read URLs; it never calls a publish route.
    expect(calls.every((url) => !/snapshot|engine|publish|api\/run/.test(url))).toBe(true);
  });
});
