import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BETBOOM_SOURCE_ID,
  BetBoomAdapter,
  BetBoomLiveFeed,
  betBoomCatalogBackground,
  fetchBetBoomLiveQuotes,
  buildBetBoomCatalog,
  extractTournamentIdsFromHtml,
  readBetBoomTree,
  resolveBetBoomLiveIdleMs,
  validBetBoomLiveQuotes,
  type BetBoomCatalog,
  type BetBoomSocketLike,
  type BetBoomTreeReadResult,
} from './betboom.js';
import { BetBoomTreeState, betBoomMatchQuotes, decodeBetBoomFrame } from './betboom-protobuf.js';
import type { BetBoomWebSocketOptions } from './betboom-ws.js';

function fixture(name: string): Buffer {
  return Buffer.from(
    readFileSync(new URL(`./__fixtures__/betboom/${name}`, import.meta.url), 'utf8').trim(),
    'base64',
  );
}

const prematchFrame = fixture('prematch-cs2-frame8.b64');
const liveDotaFrame = fixture('live-dota-frame4.b64');
const now = new Date('2026-11-08T18:00:00Z');

function catalog(): BetBoomCatalog {
  return buildBetBoomCatalog([
    { sportId: 3, sportSlug: 'counter-strike-2', tournamentIds: [39687, 39684, 39660, 39661] },
  ]);
}

function stateFromPrematch(): BetBoomTreeState {
  const state = new BetBoomTreeState();
  state.apply(decodeBetBoomFrame(prematchFrame, {
    receivedAt: new Date('2026-11-08T17:59:00Z'),
    tournamentSports: new Map([
      [39687, 'counter-strike-2'],
      [39684, 'counter-strike-2'],
      [39660, 'counter-strike-2'],
      [39661, 'counter-strike-2'],
    ]),
  }), new Date('2026-11-08T17:59:00Z'));
  return state;
}

function readResult(state: BetBoomTreeState, tournaments = 4): BetBoomTreeReadResult {
  return {
    state,
    frames: 3,
    bytes: 1024,
    matches: state.size,
    tournaments,
    errors: [],
  };
}

/** The fake schedules one fixture frame after the first subscription write. */
function scheduledSocketFactory(frame: Buffer, hooks?: { onSend?: (payload: Buffer) => void }) {
  return (options: BetBoomWebSocketOptions): BetBoomSocketLike => {
    let emitted = false;
    let open = false;
    let lastActivity = 0;
    return {
      get isOpen() {
        return open;
      },
      get lastActivityAt() {
        return lastActivity;
      },
      async connect() {
        open = true;
        lastActivity = Date.now();
      },
      send(payload: Buffer) {
        hooks?.onSend?.(payload);
        if (!emitted) {
          emitted = true;
          setTimeout(() => {
            lastActivity = Date.now();
            options.onMessage(frame, 2);
          }, 10);
        }
      },
      close() {
        open = false;
      },
    };
  };
}

describe('betboom catalog', () => {
  it('exposes the source id and live entrypoint', () => {
    expect(BETBOOM_SOURCE_ID).toBe('betboom');
    expect(typeof fetchBetBoomLiveQuotes).toBe('function');
    expect(new BetBoomAdapter().id).toBe('betboom');
  });

  it('extracts only the tournament ids rendered by the sidebar', () => {
    const html = [
      '<button id="tournament-trigger-39684"></button>',
      '<div id="tournament-content-39684"></div>',
      '<button id="tournament-trigger-39660"></button>',
      '<div id="tournament-content-999"></div>',
      '<script>tournament-trigger-abc</script>',
    ].join('');
    expect(extractTournamentIdsFromHtml(html)).toEqual([39684, 39660, 999]);
  });

  it('maps every tournament back to its sport page', () => {
    const result = buildBetBoomCatalog([
      { sportId: 3, sportSlug: 'counter-strike-2', tournamentIds: [1, 2, 2] },
      { sportId: 2, sportSlug: 'dota-2', tournamentIds: [3] },
    ]);
    expect(result.tournaments.get(3)).toEqual([1, 2]);
    expect(result.sportByTournament.get(1)).toBe('counter-strike-2');
    expect(result.sportByTournament.get(3)).toBe('dota-2');
  });
});

describe('betboom prematch adapter', () => {
  it('returns two match-winner quotes per future match and caches the catalogue', async () => {
    const cat = catalog();
    let catalogCalls = 0;
    const adapter = new BetBoomAdapter({
      catalogProvider: async () => {
        catalogCalls += 1;
        return cat;
      },
      readTree: async () => readResult(stateFromPrematch()),
    });

    const quotes = await adapter.fetchQuotes(now);
    expect(quotes).toHaveLength(4);
    expect(quotes.every((quote) => quote.sourceId === 'betboom')).toBe(true);
    expect(quotes.every((quote) => quote.currency === 'RUB')).toBe(true);
    expect(quotes.every((quote) => Number(quote.rawValue) > 1)).toBe(true);
    expect(quotes.every((quote) => quote.metadata?.sport === 'esports')).toBe(true);
    expect(quotes.every((quote) => typeof quote.eventUrl === 'string')).toBe(true);
    expect(quotes.every((quote) => quote.metadata?.isLive !== true)).toBe(true);
    const bakS = quotes.filter((quote) => quote.rawEventTitle === 'BakS eSports - Leo');
    expect(bakS.map((quote) => quote.rawValue).sort()).toEqual([1.58, 2.2]);

    await adapter.fetchQuotes(now);
    expect(catalogCalls).toBe(1);
    await adapter.dispose();
  });

  it('throws instead of pretending an empty read is healthy', async () => {
    const adapter = new BetBoomAdapter({
      catalogProvider: async () => catalog(),
      readTree: async () => ({
        state: new BetBoomTreeState(),
        frames: 1,
        bytes: 10,
        matches: 0,
        tournaments: 4,
        errors: ['no data'],
      }),
    });
    await expect(adapter.fetchQuotes(now)).rejects.toThrow(/no prematch match-winner quotes/i);
    await adapter.dispose();
  });
});

describe('betboom tree transport orchestration', () => {
  it('subscribes to every tournament and applies the captured snapshot', async () => {
    const cat = catalog();
    const sent: Buffer[] = [];
    let field8 = 0;
    const result = await readBetBoomTree(cat, {
      waitMs: 1_200,
      idleMs: 250,
      subscribeGapMs: 20,
      socketFactory: scheduledSocketFactory(prematchFrame, {
        onSend: (payload) => {
          sent.push(payload);
          if (payload[0] === 0x42) field8 += 1;
        },
      }),
    });
    expect(result.frames).toBe(1);
    expect(result.matches).toBe(3);
    expect(result.errors).toEqual([]);
    expect(sent.filter((payload) => payload[0] === 0x1a)).toHaveLength(2);
    expect(sent.filter((payload) => payload[0] === 0x2a)).toHaveLength(1);
    expect(field8).toBe(4);
  });
});

describe('betboom live feed', () => {
  it('returns live match-winner quotes from a pushed frame', async () => {
    const cat = buildBetBoomCatalog([
      { sportId: 2, sportSlug: 'dota-2', tournamentIds: [39700, 39668, 39704] },
    ], 'injected');
    const sent: Buffer[] = [];
    const feed = new BetBoomLiveFeed({
      catalog: cat,
      subscribeGapMs: 10,
      refreshMs: 5_000,
      maxStaleMs: 20_000,
      firstFrameTimeoutMs: 1_000,
      socketFactory: scheduledSocketFactory(liveDotaFrame, {
        onSend: (payload) => sent.push(payload),
      }),
    });
    const quotes = await feed.quotes(new Date());
    expect(quotes).toHaveLength(8);
    expect(quotes.every((quote) => quote.metadata?.isLive === true)).toBe(true);
    expect(quotes.every((quote) => Number(quote.rawValue) > 1)).toBe(true);
    expect(quotes.every((quote) => quote.eventUrl?.includes('/esport/dota-2/'))).toBe(true);
    expect(feed.stats().matches).toBe(4);
    expect(feed.stats().liveMatches).toBe(4);
    expect(feed.stats().connected).toBe(true);
    /*
     * Root 7 (sport tree) is what surfaces live matches that are absent from
     * the line catalogue. Both esports must be requested on subscription.
     */
    expect(sent.filter((payload) => payload[0] === 0x3a)).toHaveLength(2);

    // A stale feed must not keep publishing the old prices. The feed stamps
    // frames with the real clock, so the stale probe is one minute ahead.
    const stale = await feed.quotes(new Date(Date.now() + 60_000));
    expect(stale).toEqual([]);
    await feed.dispose();
  });

  it('keeps the sport-tree live feed alive when the HTML catalogue fails', async () => {
    const sent: Buffer[] = [];
    const feed = new BetBoomLiveFeed({
      catalogProvider: async () => {
        throw new Error('QRATOR challenge in the catalogue profile');
      },
      catalogRetryMs: 60_000,
      subscribeGapMs: 10,
      maxStaleMs: 20_000,
      firstFrameTimeoutMs: 1_000,
      socketFactory: scheduledSocketFactory(liveDotaFrame, {
        onSend: (payload) => sent.push(payload),
      }),
    });
    const quotes = await feed.quotes(new Date());
    expect(quotes).toHaveLength(8);
    expect(quotes.every((quote) => quote.metadata?.isLive === true)).toBe(true);
    expect(feed.stats().subscribedTournaments).toBe(0);
    // No tournament ids are known, but both sport trees must still be asked for.
    expect(sent.filter((payload) => payload[0] === 0x3a)).toHaveLength(2);
    expect(sent.filter((payload) => payload[0] === 0x42)).toHaveLength(0);
    await feed.dispose();
  });

  it('returns no live quotes from a prematch-only snapshot', async () => {
    const cat = catalog();
    const feed = new BetBoomLiveFeed({
      catalog: cat,
      subscribeGapMs: 10,
      maxStaleMs: 20_000,
      firstFrameTimeoutMs: 1_000,
      socketFactory: scheduledSocketFactory(prematchFrame),
    });
    const quotes = await feed.quotes(now);
    expect(quotes).toEqual([]);
    await feed.dispose();
  });

  it('can ingest a frame deterministically without a socket', () => {
    const cat = buildBetBoomCatalog([
      { sportId: 2, sportSlug: 'dota-2', tournamentIds: [39700, 39668, 39704] },
    ], 'injected');
    const feed = new BetBoomLiveFeed({ catalog: cat });
    const frame = feed.ingest(liveDotaFrame, new Date('2026-11-08T18:00:00Z'));
    expect(frame.matches).toHaveLength(4);
    expect(feed.stats().matches).toBe(4);
  });

  it('uses idleMs as the quiet-feed refresh trigger', async () => {
    const sent: Buffer[] = [];
    const feed = new BetBoomLiveFeed({
      catalog: catalog(),
      idleMs: 500,
      // Large regular cadence: only a quiet feed may trigger the refresh.
      refreshMs: 60_000,
      subscribeGapMs: 10,
      maxStaleMs: 20_000,
      firstFrameTimeoutMs: 1_000,
      socketFactory: scheduledSocketFactory(liveDotaFrame, {
        onSend: (payload) => sent.push(payload),
      }),
    });
    expect(await feed.quotes(new Date())).toHaveLength(8);
    expect(sent.filter((payload) => payload[0] === 0x3a)).toHaveLength(2);

    // Probes are relative to the actual frame time, so a scheduler pause
    // between the two calls cannot make the feed look quiet prematurely.
    const base = Date.parse(feed.stats().lastFrameAt!);
    // Not quiet yet and by far below refreshMs: no extra sport-tree requests.
    await feed.quotes(new Date(base + 100));
    expect(sent.filter((payload) => payload[0] === 0x3a)).toHaveLength(2);

    // Silence for idleMs must re-request the sport trees.
    await feed.quotes(new Date(base + 1_000));
    expect(sent.filter((payload) => payload[0] === 0x3a)).toHaveLength(4);
    await feed.dispose();
  });

  it('serves sport-tree quotes while a cold catalogue loads in the background', async () => {
    let releaseCatalog!: (catalog: BetBoomCatalog) => void;
    const pendingCatalog = new Promise<BetBoomCatalog>((resolveCatalog) => {
      releaseCatalog = resolveCatalog;
    });
    let catalogCalls = 0;
    const feed = new BetBoomLiveFeed({
      catalogBackground: true,
      catalogProvider: () => {
        catalogCalls += 1;
        return pendingCatalog;
      },
      idleMs: 500,
      refreshMs: 500,
      subscribeGapMs: 10,
      maxStaleMs: 20_000,
      firstFrameTimeoutMs: 1_000,
      socketFactory: scheduledSocketFactory(liveDotaFrame),
    });

    const started = Date.now();
    const first = await feed.quotes(new Date());
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(first).toHaveLength(8);
    expect(first.every((quote) => quote.metadata?.isLive === true)).toBe(true);
    expect(feed.stats().subscribedTournaments).toBe(0);
    expect(catalogCalls).toBe(1);

    // Still pending: another poll must neither block nor start a second read.
    const second = await feed.quotes(new Date());
    expect(second).toHaveLength(8);
    expect(catalogCalls).toBe(1);

    releaseCatalog(buildBetBoomCatalog([
      { sportId: 2, sportSlug: 'dota-2', tournamentIds: [39700, 39668, 39704] },
    ], 'injected'));
    await new Promise((resolveTick) => setTimeout(resolveTick, 0));
    expect(feed.stats().subscribedTournaments).toBe(3);
    await feed.dispose();
  });

  it('keeps the blocking catalogue path when the background flag is off', async () => {
    let releaseCatalog!: (catalog: BetBoomCatalog) => void;
    const pendingCatalog = new Promise<BetBoomCatalog>((resolveCatalog) => {
      releaseCatalog = resolveCatalog;
    });
    const feed = new BetBoomLiveFeed({
      catalogBackground: false,
      catalogProvider: () => pendingCatalog,
      subscribeGapMs: 10,
      maxStaleMs: 20_000,
      firstFrameTimeoutMs: 1_000,
      socketFactory: scheduledSocketFactory(liveDotaFrame),
    });

    const quotesPromise = feed.quotes(new Date());
    const state = await Promise.race([
      quotesPromise.then(() => 'resolved' as const),
      new Promise<'pending'>((resolvePending) => setTimeout(() => resolvePending('pending'), 200)),
    ]);
    expect(state).toBe('pending');

    releaseCatalog(catalog());
    expect(await quotesPromise).toHaveLength(8);
    await feed.dispose();
  });

  it('does not let an empty catalogue hide the sport-tree live feed', async () => {
    const feed = new BetBoomLiveFeed({
      catalog: buildBetBoomCatalog([], 'injected'),
      subscribeGapMs: 10,
      maxStaleMs: 20_000,
      firstFrameTimeoutMs: 1_000,
      socketFactory: scheduledSocketFactory(liveDotaFrame),
    });
    const quotes = await feed.quotes(new Date());
    expect(quotes).toHaveLength(8);
    expect(quotes.every((quote) => quote.metadata?.isLive === true)).toBe(true);
    expect(quotes.every((quote) => typeof quote.metadata?.liveScore === 'string')).toBe(true);
    expect(feed.stats().subscribedTournaments).toBe(0);
    expect(feed.stats().liveMatches).toBe(4);
    await feed.dispose();
  });

  it('keeps quoting when a background catalogue read fails', async () => {
    const feed = new BetBoomLiveFeed({
      catalogBackground: true,
      catalogProvider: async () => {
        throw new Error('QRATOR challenge in the background profile');
      },
      catalogRetryMs: 60_000,
      subscribeGapMs: 10,
      maxStaleMs: 20_000,
      firstFrameTimeoutMs: 1_000,
      socketFactory: scheduledSocketFactory(liveDotaFrame),
    });
    const quotes = await feed.quotes(new Date());
    expect(quotes).toHaveLength(8);
    expect(feed.stats().subscribedTournaments).toBe(0);
    await feed.dispose();
  });
});

describe('betboom live flags and quote guard', () => {
  it('resolves BETBOOM_LIVE_IDLE_MS with a 500 ms floor', () => {
    expect(resolveBetBoomLiveIdleMs(undefined)).toBe(3_000);
    expect(resolveBetBoomLiveIdleMs('750')).toBe(750);
    expect(resolveBetBoomLiveIdleMs('500')).toBe(500);
    expect(resolveBetBoomLiveIdleMs('100')).toBe(500);
    expect(resolveBetBoomLiveIdleMs('not-a-number')).toBe(3_000);
  });

  it('enables BETBOOM_CATALOG_BACKGROUND only on an explicit true-like flag', () => {
    expect(betBoomCatalogBackground(undefined)).toBe(false);
    expect(betBoomCatalogBackground('false')).toBe(false);
    expect(betBoomCatalogBackground('true')).toBe(true);
    expect(betBoomCatalogBackground('1')).toBe(true);
  });

  it('publishes only a complete, scored, two-sided live pair', () => {
    const decoded = decodeBetBoomFrame(liveDotaFrame, {
      receivedAt: now,
      tournamentSports: new Map([[39700, 'dota-2']]),
    });
    const match = decoded.matches.find((entry) => entry.id === 6446073)!;
    const pair = betBoomMatchQuotes(match, now, { live: true });
    expect(pair).toHaveLength(2);
    expect(validBetBoomLiveQuotes(pair)).toHaveLength(2);

    for (const quote of pair) {
      expect(quote.metadata?.isLive).toBe(true);
      expect(String(quote.metadata?.liveScore).trim()).not.toBe('');
    }

    const noScore = pair.map((quote) => ({
      ...quote,
      metadata: { ...quote.metadata, liveScore: undefined },
    }));
    expect(validBetBoomLiveQuotes(noScore)).toEqual([]);

    const notLive = pair.map((quote) => ({
      ...quote,
      metadata: { ...quote.metadata, isLive: false },
    }));
    expect(validBetBoomLiveQuotes(notLive)).toEqual([]);

    expect(validBetBoomLiveQuotes([pair[0]!])).toEqual([]);

    const suspended = pair.map((quote, index) => (
      index === 0 ? { ...quote, rawValue: 1 } : quote
    ));
    expect(validBetBoomLiveQuotes(suspended)).toEqual([]);

    const stale = pair.map((quote) => ({
      ...quote,
      sourceUpdatedAt: '2026-11-08T17:00:00.000Z',
    }));
    expect(validBetBoomLiveQuotes(stale, now, 20_000)).toEqual([]);
  });
});
