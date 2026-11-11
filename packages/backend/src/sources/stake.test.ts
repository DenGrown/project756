import { describe, expect, it } from 'vitest';
import type { BrowserContext, Page } from 'playwright';
import {
  applyStakeLiveChangedAt,
  parseStakeDate,
  stakeDateFragment,
  stakeGateNotificationText,
  stakeGateSignature,
  stakeLiveDomRowToRow,
  stakeLiveFetchMode,
  stakeLiveFixtureId,
  stakeLiveRefreshReason,
  stakeLiveRowsToQuotes,
  StakeGateError,
  StakePersistentLiveSession,
  stakePath,
  stakeRowsToQuotes,
  stakeStartTimeFromHref,
  stakePersistentLiveOptions,
  type StakeLiveDomRow,
  type StakePersistentLiveOptions,
} from './stake.js';

const now = new Date(2026, 9, 29, 12, 0, 0);

describe('Stake date parsing', () => {
  it('reads a weekday date with a 12-hour clock', () => {
    const parsed = parseStakeDate('Sat, Oct 31 1:00 AM', now);
    expect(parsed).not.toBeNull();
    expect(new Date(parsed!).getTime()).toBe(new Date(2026, 9, 31, 1, 0, 0).getTime());
  });

  it('reads today and tomorrow', () => {
    expect(parseStakeDate('Today 21:00', now)).toBe(new Date(2026, 9, 29, 21, 0, 0).toISOString());
    expect(parseStakeDate('Tomorrow 18:30', now)).toBe(
      new Date(2026, 9, 30, 18, 30, 0).toISOString(),
    );
  });

  it('returns null without a time', () => {
    expect(parseStakeDate('Sat, Oct 31', now)).toBeNull();
  });

  it('reads a Russian weekday date from the /ru pages', () => {
    expect(parseStakeDate('Ср, 11 Нояб. 03:00', now)).toBe(
      new Date(2026, 10, 11, 3, 0, 0).toISOString(),
    );
    expect(parseStakeDate('Завтра 18:30', now)).toBe(
      new Date(2026, 9, 30, 18, 30, 0).toISOString(),
    );
  });

  it('extracts the date fragment from the redesigned preview text', () => {
    expect(stakeDateFragment('Wed, Nov 11 3:00 AM Legacy FURIA Esports Match Winner')).toBe(
      'Wed, Nov 11 3:00 AM',
    );
    expect(stakeDateFragment('Ср, 11 Нояб. 03:00 Legacy FURIA Esports')).toBe(
      'Ср, 11 Нояб. 03:00',
    );
    expect(stakeDateFragment('Tomorrow 18:30 Team A Team B')).toBe('Tomorrow 18:30');
    expect(stakeDateFragment('Live 2nd map Team A Team B')).toBeNull();
  });

  it('strips the locale prefix but keeps the source URL intact', () => {
    expect(stakePath('/ru/sports/counter-strike/league/889441-team-a-team-b')).toBe(
      '/sports/counter-strike/league/889441-team-a-team-b',
    );
  });

  it('reads the epoch embedded in some Stake fixture slugs', () => {
    expect(
      stakeStartTimeFromHref('/sports/dota-2/international-2/league/1794164400000-team-a-team-b'),
    ).toBe(new Date(1794164400000).toISOString());
    expect(stakeStartTimeFromHref('/sports/counter-strike/league/889441-team-a-team-b')).toBeNull();
  });
});

const baseRow = {
  href: '/sports/soccer/argentina/superliga/46797920-huracan-tigre',
  title: 'Huracan - Tigre',
  date: 'Sat, Oct 31 1:00 AM',
};

describe('Stake rows -> quotes', () => {
  it('emits a three-way soccer 1X2 with a deep link', () => {
    const quotes = stakeRowsToQuotes(
      [
        {
          ...baseRow,
          odds: [
            { label: 'Huracan', price: 2.13 },
            { label: 'Draw', price: 2.95 },
            { label: 'Tigre', price: 3.85 },
          ],
        },
      ],
      'soccer',
      now,
    );
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Draw', 'Away']);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([2.13, 2.95, 3.85]);
    expect(quotes[0]!.eventUrl).toBe(
      'https://stake.com/sports/soccer/argentina/superliga/46797920-huracan-tigre',
    );
    expect(quotes[0]!.metadata?.league).toBe('argentina / superliga');
    expect(quotes[2]!.side).toBe('no');
  });

  it('emits a two-way basketball winner', () => {
    const quotes = stakeRowsToQuotes(
      [
        {
          ...baseRow,
          href: '/sports/basketball/usa/nba/46797921-lakers-celtics',
          title: 'Lakers - Celtics',
          odds: [
            { label: 'Lakers', price: 1.8 },
            { label: 'Celtics', price: 2.05 },
          ],
        },
      ],
      'basketball',
      now,
    );
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes[0]!.metadata?.outcomes).toEqual(['home', 'away']);
  });

  it('skips a two-way hockey price instead of comparing it with 1X2', () => {
    const quotes = stakeRowsToQuotes(
      [
        {
          ...baseRow,
          href: '/sports/ice-hockey/usa/nhl/46797922-rangers-bruins',
          title: 'Rangers - Bruins',
          odds: [
            { label: 'Rangers', price: 1.9 },
            { label: 'Bruins', price: 2.0 },
          ],
        },
      ],
      'ice-hockey',
      now,
    );
    expect(quotes).toEqual([]);
  });

  it('uses the fixture timestamp when the rendered date class disappeared', () => {
    const startTime = new Date(2026, 9, 31, 1, 0, 0).toISOString();
    const quotes = stakeRowsToQuotes(
      [
        {
          ...baseRow,
          date: '',
          startTime,
          odds: [
            { label: 'Huracan', price: 2.13 },
            { label: 'Draw', price: 2.95 },
            { label: 'Tigre', price: 3.85 },
          ],
        },
      ],
      'soccer',
      now,
    );
    expect(quotes).toHaveLength(3);
    expect(quotes[0]!.metadata?.startTime).toBe(startTime);
  });

  it('keeps the /ru event URL while parsing the sport from the locale-stripped path', () => {
    const quotes = stakeRowsToQuotes(
      [
        {
          ...baseRow,
          href: '/ru/sports/counter-strike/international-3/blast-rivals/889441-legacy-furia',
          title: 'Legacy - FURIA Esports',
          date: 'Ср, 11 Нояб. 03:00',
          odds: [
            { label: 'Legacy', price: 3.1 },
            { label: 'FURIA Esports', price: 1.32 },
          ],
        },
      ],
      'counter-strike',
      now,
    );
    expect(quotes).toHaveLength(2);
    expect(quotes[0]!.eventUrl).toContain('/ru/sports/counter-strike/');
    expect(quotes[0]!.metadata?.esportsGame).toBe('cs2');
    expect(quotes[0]!.metadata?.league).toBe('international-3 / blast-rivals');
  });

  it('drops a past fixture', () => {
    const quotes = stakeRowsToQuotes(
      [
        {
          ...baseRow,
          date: 'Sat, Oct 25 1:00 AM',
          odds: [
            { label: 'Huracan', price: 2.13 },
            { label: 'Draw', price: 2.95 },
            { label: 'Tigre', price: 3.85 },
          ],
        },
      ],
      'soccer',
      now,
    );
    expect(quotes).toEqual([]);
  });
});

const liveNow = new Date('2026-11-08T17:00:00.000Z');
const liveStart = '2026-11-08T16:00:00.000Z';
const liveDotaHref =
  '/ru/sports/dota-2/international-2/dreamleague-division-2-series-5-t8/1794153600000-puckchamp-inner-circle';

const liveDotaInput = {
  href: liveDotaHref,
  text: 'Лайв 2-Я Карта PuckChamp Inner Circle 0 1 0 0 Победитель матча - Two исхода PuckChamp 6,30 Inner Circle 1,08 +19',
  competitors: ['PuckChamp', 'Inner Circle'],
  odds: [
    { label: 'PuckChamp', price: 6.3 },
    { label: 'Inner Circle', price: 1.08 },
  ],
  marketName: 'Победитель матча - Two исхода',
  period: '2-я карта',
};

describe('Stake live rows -> quotes', () => {
  it('parses a real live Dota row and emits a two-way live quote', () => {
    const row = stakeLiveDomRowToRow(liveDotaInput);
    expect(row).not.toBeNull();
    expect(row!.title).toBe('PuckChamp - Inner Circle');
    expect(row!.isLive).toBe(true);
    expect(row!.suspended).toBe(false);
    expect(row!.startTime).toBe(liveStart);

    const quotes = stakeLiveRowsToQuotes([row!], 'dota-2', liveNow);
    expect(quotes).toHaveLength(2);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([6.3, 1.08]);
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes[0]!.metadata).toMatchObject({
      isLive: true,
      sport: 'esports',
      esportsGame: 'dota-2',
      startTime: liveStart,
      observedAt: liveNow.toISOString(),
      livePeriod: '2-я карта',
      stakeMarketName: 'Победитель матча - Two исхода',
    });
    expect(quotes[0]!.eventUrl).toBe(`https://stake.com${liveDotaHref}`);
    expect(quotes[0]!.externalEventId).toBe(
      'stake_1794153600000-puckchamp-inner-circle',
    );
    expect(quotes[0]!.externalEventId).not.toBe(
      'stake_1794153600000-nemiga-gaming-team-spirit-academy',
    );
  });

  it('keeps two live matches with the same start epoch on different event ids', () => {
    const first = '/ru/sports/dota-2/league/1794153600000-puckchamp-inner-circle';
    const second = '/ru/sports/dota-2/league/1794153600000-nemiga-gaming-team-spirit-academy';
    expect(stakeLiveFixtureId(first)).toBe('1794153600000-puckchamp-inner-circle');
    expect(stakeLiveFixtureId(second)).toBe(
      '1794153600000-nemiga-gaming-team-spirit-academy',
    );
    expect(stakeLiveFixtureId(first)).not.toBe(stakeLiveFixtureId(second));
  });

  it('skips a suspended live row even though its link and teams are present', () => {
    const row = stakeLiveDomRowToRow({
      href: '/ru/sports/dota-2/international-2/asgard-championship-season-2-t8/1794153600000-nemiga-gaming-team-spirit-academy',
      text: 'Лайв 1-Я Карта Nemiga Gaming Team Spirit Academy 0 0 26 23 Победитель матча - Two исхода Nemiga Gaming Приостановлено Team Spirit Academy Приостановлено +8',
      competitors: ['Nemiga Gaming', 'Team Spirit Academy'],
      odds: [],
      marketName: 'Победитель матча - Two исхода',
      period: '1-я карта',
    });
    expect(row).not.toBeNull();
    expect(row!.suspended).toBe(true);
    expect(stakeLiveRowsToQuotes([row!], 'dota-2', liveNow)).toEqual([]);
  });

  it('skips a live row with only one open price (the other outcome is suspended)', () => {
    const row = stakeLiveDomRowToRow({
      ...liveDotaInput,
      text: 'Лайв 2-Я Карта PuckChamp Inner Circle PuckChamp 6,30 Inner Circle Приостановлено',
      odds: [{ label: 'PuckChamp', price: 6.3 }],
    });
    expect(row).not.toBeNull();
    expect(stakeLiveRowsToQuotes([row!], 'dota-2', liveNow)).toEqual([]);
  });

  it('rejects a live map/prop market instead of labelling it match winner', () => {
    const row = stakeLiveDomRowToRow({
      ...liveDotaInput,
      marketName: 'Победитель карты - Two исхода',
    });
    expect(row).not.toBeNull();
    expect(stakeLiveRowsToQuotes([row!], 'dota-2', liveNow)).toEqual([]);
  });

  it('uses a past fallback start when the live slug carries no epoch', () => {
    const row = stakeLiveDomRowToRow({
      ...liveDotaInput,
      href: '/ru/sports/counter-strike/international-3/blast-rivals/legacy-furia-esports',
    });
    expect(row).not.toBeNull();
    const quotes = stakeLiveRowsToQuotes([row!], 'counter-strike', liveNow);
    expect(quotes).toHaveLength(2);
    expect(quotes[0]!.metadata?.startTimeEstimated).toBe(true);
    expect(Date.parse(String(quotes[0]!.metadata?.startTime))).toBeLessThan(
      liveNow.getTime(),
    );
    expect(quotes[0]!.metadata?.esportsGame).toBe('cs2');
  });
});

describe('Stake persistent-live flag and changedAt', () => {
  it('defaults to the historical goto path and only switches on an explicit truthy value', () => {
    expect(stakeLiveFetchMode({} as NodeJS.ProcessEnv)).toBe('goto');
    expect(stakeLiveFetchMode({ STAKE_PERSISTENT_LIVE: 'false' } as NodeJS.ProcessEnv)).toBe(
      'goto',
    );
    expect(stakeLiveFetchMode({ STAKE_PERSISTENT_LIVE: '0' } as NodeJS.ProcessEnv)).toBe('goto');
    expect(stakeLiveFetchMode({ STAKE_PERSISTENT_LIVE: 'true' } as NodeJS.ProcessEnv)).toBe(
      'persistent',
    );
    expect(stakeLiveFetchMode({ STAKE_PERSISTENT_LIVE: '1' } as NodeJS.ProcessEnv)).toBe(
      'persistent',
    );
  });

  it('keeps the soft-refresh default at 60 s and allows env overrides', () => {
    const defaults = stakePersistentLiveOptions({} as NodeJS.ProcessEnv);
    expect(defaults.softRefreshMs).toBe(60_000);
    expect(defaults.emptyRefreshMs).toBe(60_000);
    expect(defaults.memoryCapMb).toBe(300);
    const custom = stakePersistentLiveOptions({
      STAKE_LIVE_SOFT_REFRESH_MS: '30000',
      STAKE_LIVE_MEMORY_CAP_MB: '128',
    } as NodeJS.ProcessEnv);
    expect(custom.softRefreshMs).toBe(30_000);
    expect(custom.memoryCapMb).toBe(128);
  });

  it('preserves changedAt while the price is unchanged and moves only the changed outcome', () => {
    const row = stakeLiveDomRowToRow(liveDotaInput)!;
    const t1 = new Date('2026-11-08T17:00:00.000Z');
    const t2 = new Date('2026-11-08T17:00:10.000Z');
    const t3 = new Date('2026-11-08T17:00:20.000Z');

    const first = applyStakeLiveChangedAt(
      stakeLiveRowsToQuotes([row], 'dota-2', t1),
      t1,
    );
    const second = applyStakeLiveChangedAt(
      stakeLiveRowsToQuotes([row], 'dota-2', t2),
      t2,
      first.state,
    );
    expect(second.quotes.map((quote) => quote.metadata?.changedAt)).toEqual([
      t1.toISOString(),
      t1.toISOString(),
    ]);
    expect(second.quotes.map((quote) => quote.metadata?.observedAt)).toEqual([
      t2.toISOString(),
      t2.toISOString(),
    ]);
    expect(second.quotes.map((quote) => quote.sourceUpdatedAt)).toEqual([
      t1.toISOString(),
      t1.toISOString(),
    ]);

    const changedRow = {
      ...row,
      odds: [
        { ...row.odds[0]!, price: 7.1 },
        { ...row.odds[1]! },
      ],
    };
    const third = applyStakeLiveChangedAt(
      stakeLiveRowsToQuotes([changedRow], 'dota-2', t3),
      t3,
      second.state,
    );
    expect(third.quotes.map((quote) => quote.metadata?.changedAt)).toEqual([
      t3.toISOString(),
      t1.toISOString(),
    ]);
  });

  it('drops missing outcomes from the change state instead of resurrecting old stamps', () => {
    const row = stakeLiveDomRowToRow(liveDotaInput)!;
    const t1 = new Date('2026-11-08T17:00:00.000Z');
    const t2 = new Date('2026-11-08T17:01:00.000Z');
    const first = applyStakeLiveChangedAt(
      stakeLiveRowsToQuotes([row], 'dota-2', t1),
      t1,
    );
    const empty = applyStakeLiveChangedAt([], t2, first.state);
    expect(empty.state.size).toBe(0);
    const again = applyStakeLiveChangedAt(
      stakeLiveRowsToQuotes([row], 'dota-2', t2),
      t2,
      empty.state,
    );
    expect(again.quotes.every((quote) => quote.metadata?.changedAt === t2.toISOString())).toBe(
      true,
    );
  });

  it('classifies title, body, URL and HTTP 403/429 gates', () => {
    expect(stakeGateSignature({ title: 'Один момент…' })).toBe('Cloudflare security check');
    expect(
      stakeGateSignature({ body: 'Performing security verification' }),
    ).toBe('Cloudflare security check');
    expect(stakeGateSignature({ status: 403 })).toBe('HTTP 403');
    expect(stakeGateSignature({ status: 429 })).toBe('HTTP 429');
    expect(stakeGateSignature({ url: 'https://stake.com/cdn-cgi/challenge-platform/x' })).toBe(
      'Cloudflare challenge URL',
    );
    expect(
      stakeGateSignature({ title: 'Stake', body: 'Live esports', url: 'https://stake.com/ru/sports/live/counter-strike' }),
    ).toBeNull();
  });

  it('builds a human-action Telegram alert without leaking page credentials', () => {
    const text = stakeGateNotificationText('Cloudflare security check', 'counter-strike live page');
    expect(text).toContain('Stake: требуется ручная проверка');
    expect(text).toContain('Cloudflare security check');
    expect(text).toContain('counter-strike live page');
    expect(text).toContain('CAPTCHA автоматически не решается');
  });

  it('decides refresh reasons from URL, empty list, mutation age and tab age', () => {
    const base = {
      sport: 'dota-2',
      url: 'https://stake.com/ru/sports/live/dota-2',
      now: 100_000,
      hydratedAt: 90_000,
      needsHydrate: false,
      emptySince: null,
      lastMutationAt: 95_000,
      softRefreshMs: 60_000,
      emptyRefreshMs: 60_000,
      staleMutationMs: 300_000,
    };
    expect(stakeLiveRefreshReason(base)).toBeNull();
    expect(stakeLiveRefreshReason({ ...base, url: 'https://stake.com/ru/sports/live/lol' })).toBe(
      'url',
    );
    expect(stakeLiveRefreshReason({ ...base, emptySince: 30_000 })).toBe('empty');
    expect(stakeLiveRefreshReason({ ...base, lastMutationAt: -200_000 })).toBe('mutation');
    expect(stakeLiveRefreshReason({ ...base, hydratedAt: 0 })).toBe('age');
    expect(stakeLiveRefreshReason({ ...base, needsHydrate: true })).toBe('missing');
  });
});

class FakeWorld {
  now = Date.now();
  status = 200;
  gate: string | null = null;
  empty = false;
  bodyLength = 5000;
  contexts: FakeContext[] = [];
  context: FakeContext | null = null;
  launchCount = 0;
  readonly rows: Record<string, StakeLiveDomRow[]>;

  constructor() {
    this.rows = {
      'counter-strike': [fakeLiveRow('counter-strike', 0)],
      'dota-2': [fakeLiveRow('dota-2', 0)],
      'league-of-legends': [fakeLiveRow('league-of-legends', 0)],
    };
  }

  async launch(): Promise<FakeContext> {
    const context = new FakeContext(this);
    this.contexts.push(context);
    this.context = context;
    this.launchCount += 1;
    return context;
  }
}

class FakeContext {
  readonly pagesList: FakePage[] = [];
  closed = false;
  closeCount = 0;
  newPageCount = 0;
  private readonly closeHandlers: Array<() => void> = [];

  constructor(private readonly world: FakeWorld) {}

  pages(): FakePage[] {
    return this.pagesList.filter((page) => !page.isClosed());
  }

  async newPage(): Promise<FakePage> {
    const page = new FakePage(this.world, this);
    this.pagesList.push(page);
    this.newPageCount += 1;
    return page;
  }

  on(event: string, handler: () => void): void {
    if (event === 'close') this.closeHandlers.push(handler);
  }

  browser(): { isConnected: () => boolean } {
    return { isConnected: () => !this.closed };
  }

  async newCDPSession(): Promise<never> {
    throw new Error('CDP is not available in the fake');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeCount += 1;
    for (const page of this.pagesList) page.markClosed();
    for (const handler of this.closeHandlers) handler();
  }
}

class FakePage {
  private closed = false;
  private currentUrl = 'about:blank';
  gotoCount = 0;

  constructor(
    private readonly world: FakeWorld,
    private readonly owner: FakeContext,
  ) {}

  isClosed(): boolean {
    return this.closed;
  }

  markClosed(): void {
    this.closed = true;
  }

  async close(): Promise<void> {
    this.markClosed();
  }

  url(): string {
    return this.currentUrl;
  }

  async goto(url: string): Promise<{ status: () => number }> {
    this.gotoCount += 1;
    this.currentUrl = url;
    return { status: () => this.world.status };
  }

  async reload(): Promise<{ status: () => number }> {
    return { status: () => this.world.status };
  }

  async evaluate(fn: unknown): Promise<unknown> {
    const source = String(fn);
    if (source.includes('bodyLength:')) {
      return {
        url: this.currentUrl,
        title: this.world.gate ? 'Один момент…' : 'Stake',
        readyState: 'complete',
        bodyLength: this.world.bodyLength,
        empty: this.world.empty,
        gate: this.world.gate,
        heartbeat: {
          installedAt: this.world.now,
          mutations: 1,
          lastMutationAt: this.world.now,
        },
      };
    }
    if (source.includes('MutationObserver')) return undefined;
    if (source.includes('fixture-odds')) {
      const match = /\/sports\/live\/([^/?#]+)/.exec(this.currentUrl);
      return match ? this.world.rows[match[1]!] ?? [] : [];
    }
    return null;
  }

  frames(): Array<{ evaluate: (fn: unknown) => Promise<unknown> }> {
    return [
      {
        evaluate: async (fn: unknown) =>
          String(fn).includes('challenge-form') ? this.world.gate : null,
      },
    ];
  }

  async waitForFunction(): Promise<void> {
    /* marker is already present in the fake */
  }

  async waitForTimeout(): Promise<void> {
    /* no real waiting */
  }

  async addInitScript(): Promise<void> {
    /* no-op */
  }

  async bringToFront(): Promise<void> {
    /* no-op */
  }

  on(): void {
    /* no-op */
  }

  context(): FakeContext {
    return this.owner;
  }
}

function fakeLiveRow(sport: string, index: number): StakeLiveDomRow {
  const href = `/ru/sports/${sport}/league/17941536${String(index).padStart(5, '0')}-${sport}-home-away`;
  return {
    href,
    text: 'Лайв 1-Я Карта Home Away Победитель матча - Two исхода Home 2,00 Away 1,80',
    competitors: ['Home', 'Away'],
    odds: [
      { label: 'Home', price: 2 },
      { label: 'Away', price: 1.8 },
    ],
    marketName: 'Победитель матча - Two исхода',
    period: '1-я карта',
    title: 'Home - Away',
  };
}

function persistentOptions(
  overrides: Partial<StakePersistentLiveOptions> = {},
): StakePersistentLiveOptions {
  return {
    softRefreshMs: 600_000,
    emptyRefreshMs: 600_000,
    staleMutationMs: 600_000,
    contextMaxAgeMs: 0,
    contextMaxCycles: 0,
    memoryCapMb: 0,
    memoryCheckMs: 0,
    settleMs: 0,
    humanWaitMs: 0,
    gateCooldownMs: 0,
    ...overrides,
  };
}

function makeSession(
  world: FakeWorld,
  options: Partial<StakePersistentLiveOptions> = {},
  measureHeapMb: (page: Page) => Promise<number | null> = async () => 10,
): StakePersistentLiveSession {
  return new StakePersistentLiveSession(persistentOptions(options), {
    launchContext: async () => (await world.launch()) as unknown as BrowserContext,
    measureHeapMb,
    now: () => world.now,
    log: () => undefined,
  });
}

describe('Stake persistent live session (mocked browser)', () => {
  it('opens three tabs once and reads them in place', async () => {
    const world = new FakeWorld();
    const session = makeSession(world);
    const quotes = await session.fetchQuotes(new Date(world.now));

    expect(world.launchCount).toBe(1);
    expect(world.context!.newPageCount).toBe(3);
    expect(quotes).toHaveLength(6);
    expect(
      [...new Set(quotes.map((quote) => quote.metadata?.esportsGame))].sort(),
    ).toEqual(['cs2', 'dota-2', 'lol']);
    expect(quotes.every((quote) => typeof quote.metadata?.changedAt === 'string')).toBe(true);
    expect(quotes.every((quote) => quote.sourceUpdatedAt === quote.metadata?.changedAt)).toBe(
      true,
    );

    world.now += 1000;
    const second = await session.fetchQuotes(new Date(world.now));
    expect(world.context!.newPageCount).toBe(3);
    expect(second).toHaveLength(6);
    await session.dispose();
  });

  it('recovers a closed tab without restarting the healthy tabs', async () => {
    const world = new FakeWorld();
    const session = makeSession(world);
    await session.fetchQuotes(new Date(world.now));
    const firstPage = world.context!.pagesList[0]!;
    firstPage.markClosed();
    world.now += 1000;

    const quotes = await session.fetchQuotes(new Date(world.now));
    expect(world.context!.newPageCount).toBe(4);
    expect(quotes).toHaveLength(6);
    expect(world.launchCount).toBe(1);
    await session.dispose();
  });

  it('stops on an HTTP 403 instead of reading the empty page', async () => {
    const world = new FakeWorld();
    world.status = 403;
    const session = makeSession(world);
    await expect(session.fetchQuotes(new Date(world.now))).rejects.toBeInstanceOf(
      StakeGateError,
    );
    await expect(session.fetchQuotes(new Date(world.now))).rejects.toThrow(/HTTP 403/);
    await session.dispose();
  });

  it('stops on a title-based Cloudflare challenge without clicking it', async () => {
    const world = new FakeWorld();
    world.gate = 'Cloudflare security check';
    const session = makeSession(world);
    await expect(session.fetchQuotes(new Date(world.now))).rejects.toThrow(
      /Cloudflare security check/,
    );
    await session.dispose();
  });

  it('recycles the context after a memory-cap breach', async () => {
    const world = new FakeWorld();
    const session = makeSession(
      world,
      { memoryCapMb: 10, memoryCheckMs: 0 },
      async () => 50,
    );
    const first = await session.fetchQuotes(new Date(world.now));
    expect(first).toHaveLength(6);
    expect(world.launchCount).toBe(1);

    world.now += 1000;
    const second = await session.fetchQuotes(new Date(world.now));
    expect(second).toHaveLength(6);
    expect(world.launchCount).toBe(2);
    expect(world.contexts[0]!.closeCount).toBe(1);
    await session.dispose();
  });

  it('recycles the context after the configured age', async () => {
    const world = new FakeWorld();
    const session = makeSession(world, { contextMaxAgeMs: 1000 });
    await session.fetchQuotes(new Date(world.now));
    expect(world.launchCount).toBe(1);

    world.now += 1500;
    const quotes = await session.fetchQuotes(new Date(world.now));
    expect(quotes).toHaveLength(6);
    expect(world.launchCount).toBe(2);
    await session.dispose();
  });

  it('keeps unchanged changedAt across a routine soft refresh', async () => {
    const world = new FakeWorld();
    const session = makeSession(world, {
      softRefreshMs: 60_000,
      emptyRefreshMs: 600_000,
      staleMutationMs: 600_000,
    });
    const first = await session.fetchQuotes(new Date(world.now));
    const firstChanged = new Map(
      first.map((quote) => [quote.externalOutcomeId, quote.metadata?.changedAt]),
    );
    const firstObserved = new Map(
      first.map((quote) => [quote.externalOutcomeId, quote.metadata?.observedAt]),
    );

    world.now += 65_000;
    const second = await session.fetchQuotes(new Date(world.now));
    expect(second).toHaveLength(6);
    for (const quote of second) {
      expect(quote.metadata?.changedAt).toBe(firstChanged.get(quote.externalOutcomeId));
      expect(quote.sourceUpdatedAt).toBe(firstChanged.get(quote.externalOutcomeId));
      expect(quote.metadata?.observedAt).not.toBe(
        firstObserved.get(quote.externalOutcomeId),
      );
    }
    const gotoTotal = world.context!.pagesList.reduce(
      (sum, page) => sum + page.gotoCount,
      0,
    );
    expect(gotoTotal).toBe(4);
    await session.dispose();
  });

  it('recycles the context after the configured cycle budget', async () => {
    const world = new FakeWorld();
    const session = makeSession(world, { contextMaxCycles: 2 });
    await session.fetchQuotes(new Date(world.now));
    await session.fetchQuotes(new Date(world.now));
    expect(world.launchCount).toBe(1);

    world.now += 1000;
    const quotes = await session.fetchQuotes(new Date(world.now));
    expect(quotes).toHaveLength(6);
    expect(world.launchCount).toBe(2);
    await session.dispose();
  });

  it('soft-refreshes one tab per heartbeat window, not on every cycle', async () => {
    const world = new FakeWorld();
    const session = makeSession(world, {
      softRefreshMs: 60_000,
      emptyRefreshMs: 600_000,
      staleMutationMs: 600_000,
    });
    await session.fetchQuotes(new Date(world.now));
    const initialGotos = world.context!.pagesList.reduce((sum, page) => sum + page.gotoCount, 0);

    world.now += 30_000;
    await session.fetchQuotes(new Date(world.now));
    const earlyGotos = world.context!.pagesList.reduce((sum, page) => sum + page.gotoCount, 0);
    expect(earlyGotos).toBe(initialGotos);

    world.now += 40_000;
    await session.fetchQuotes(new Date(world.now));
    const lateGotos = world.context!.pagesList.reduce((sum, page) => sum + page.gotoCount, 0);
    expect(lateGotos).toBe(initialGotos + 1);
    await session.dispose();
  });
});
