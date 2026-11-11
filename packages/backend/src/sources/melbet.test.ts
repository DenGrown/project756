import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MELBET_DEFAULT_LIVE_SUBSPORTS,
  MelbetAdapter,
  fetchMelbetLiveQuotes,
  filterMelbetLiveSubSports,
  melbetSlug,
  parseMelbetGamesPayload,
  parseMelbetLeftMenu,
  parseMelbetLiveSubSportAllowlist,
  resetMelbetCaches,
  setMelbetDirectJsonForTests,
  type MelbetDirectJson,
  type MelbetGame,
  type MelbetGamesPayload,
  type MelbetSubSport,
} from './melbet.js';

/**
 * Shapes copied from the live Melbet cyber API on 08.11.2026: a championship
 * row holds games, and eventGroups[groupId=1] is the winner market with one
 * outcome per inner bucket (type 1 = first participant, 3 = second).
 */
const NOW = new Date('2026-11-08T17:30:00.000Z');
const FUTURE_START = 1_794_362_400; // 2026-11-11T02:00:00.000Z
const PAST_START = 1_794_150_900; // 2026-11-08T15:15:00.000Z

function makeGame(overrides: Partial<MelbetGame> = {}): MelbetGame {
  return {
    id: 768211990,
    constId: 387307206,
    startTs: FUTURE_START,
    opponent1: { fullName: 'Alpha' },
    opponent2: { fullName: 'Beta' },
    eventGroups: [
      {
        groupId: 1,
        events: [
          [{ type: 1, cf: 2.1, cfView: '2.1' }],
          [{ type: 3, cf: 1.75, cfView: '1.75' }],
        ],
      },
    ],
    ...overrides,
  };
}

function makePayload(
  games: MelbetGame[],
  opts: { subSportId?: number; subSportName?: string; champName?: string } = {},
): MelbetGamesPayload {
  const subSportId = opts.subSportId ?? 46;
  return {
    sport: { id: 40, name: 'Esports' },
    subSport: { id: subSportId, name: opts.subSportName ?? 'CS 2' },
    champs: [
      {
        liga: { id: 2_846_411, name: opts.champName ?? 'CS 2. BLAST Rivals' },
        gamesCount: games.length,
        games,
      },
    ],
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** Route the injected direct transport through the test's global fetch mock. */
function fetchBackedDirectJson(): MelbetDirectJson {
  return async (url) => {
    const response = await fetch(url);
    if (response.status === 204) return { status: 204, data: null };
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { status: response.status, data: await response.json() as unknown };
  };
}

/** Every timing/allowlist override used by the live tests. */
function clearMelbetEnv(): void {
  delete process.env.SOURCE_PROXY_MELBET;
  delete process.env.MELBET_LIVE_SUBSPORTS;
  delete process.env.MELBET_LIVE_TIMEOUT_MS;
  delete process.env.MELBET_LIVE_PROXY_TIMEOUT_MS;
  delete process.env.MELBET_LIVE_DISCOVERY_BUDGET_MS;
  delete process.env.MELBET_LIVE_CYCLE_BUDGET_MS;
  delete process.env.MELBET_PROXY_FAILURE_LIMIT;
  delete process.env.MELBET_PROXY_COOLDOWN_MS;
}

const LIVE_MENU = [
  { subSportId: 46, sportId: 40, champsCount: 5, sportCategoryName: 'Esports' },
  { subSportId: 1, sportId: 40, champsCount: 3, sportCategoryName: 'Esports' },
  { subSportId: 2, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
  { subSportId: 36, sportId: 40, champsCount: 2, sportCategoryName: 'Esports' },
  { subSportId: 49, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
  { subSportId: 63, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
];

function isProxyCall(init: RequestInit | undefined): boolean {
  const dispatcher = (init as { dispatcher?: { constructor?: { name?: string } } } | undefined)
    ?.dispatcher;
  return dispatcher?.constructor?.name === 'ProxyAgent';
}

describe('Melbet line parsing', () => {
  it('reads only groupId 1 and keeps explicit type 1/3 roles', () => {
    const payload = makePayload([
      makeGame({
        eventGroups: [
          // A handicap group that also contains types 1/3 must be ignored.
          {
            groupId: 2438,
            events: [[{ type: 1, cf: 9.9 }], [{ type: 3, cf: 9.9 }]],
          },
          {
            groupId: 1,
            events: [[{ type: 1, cf: 2.986 }], [{ type: 3, cf: 1.35 }]],
          },
        ],
      }),
    ]);

    const quotes = parseMelbetGamesPayload(payload, NOW);
    expect(quotes).toHaveLength(2);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([2.986, 1.35]);
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes.map((quote) => quote.metadata?.competitorName)).toEqual(['Alpha', 'Beta']);
  });

  it('converts startTs UTC seconds to an exact ISO timestamp', () => {
    const [home] = parseMelbetGamesPayload(makePayload([makeGame()]), NOW);
    expect(home?.metadata?.startTime).toBe('2026-11-11T02:00:00.000Z');
  });

  it('builds the line URL with constId and the live URL with game id', () => {
    const line = parseMelbetGamesPayload(makePayload([makeGame()]), NOW);
    expect(line[0]?.eventUrl).toBe(
      'https://melbet.ru/en/esports/real/cs-2/2846411-cs-2-blast-rivals/line/387307206-alpha-beta',
    );

    const live = parseMelbetGamesPayload(
      makePayload([
        makeGame({ id: 769212890, constId: 388366890, startTs: PAST_START }),
      ]),
      NOW,
      { live: true },
    );
    expect(live[0]?.eventUrl).toBe(
      'https://melbet.ru/en/esports/real/cs-2/2846411-cs-2-blast-rivals/live/769212890-alpha-beta',
    );
  });

  it('never swaps home and away, even when the away price is much lower', () => {
    const quotes = parseMelbetGamesPayload(
      makePayload([
        makeGame({
          eventGroups: [
            {
              groupId: 1,
              // Reversed bucket order and a strong away favourite: neither may
              // influence the role assignment.
              events: [[{ type: 3, cf: 1.15 }], [{ type: 1, cf: 6.5 }]],
            },
          ],
        }),
      ]),
      NOW,
    );

    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([6.5, 1.15]);
    expect(quotes[0]?.metadata?.role).toBe('home');
    expect(quotes[0]?.metadata?.homeTeam).toBe('Alpha');
    expect(quotes[1]?.metadata?.role).toBe('away');
    expect(quotes[1]?.metadata?.awayTeam).toBe('Beta');
    expect(quotes[0]?.externalOutcomeId).toBe('melbet_768211990:1x2:home');
    expect(quotes[1]?.externalOutcomeId).toBe('melbet_768211990:1x2:away');
  });

  it('emits a draw only when group 1 declares one', () => {
    const twoWay = parseMelbetGamesPayload(makePayload([makeGame()]), NOW);
    expect(twoWay[0]?.metadata?.outcomes).toEqual(['home', 'away']);

    const threeWay = parseMelbetGamesPayload(
      makePayload([
        makeGame({
          eventGroups: [
            {
              groupId: 1,
              events: [
                [{ type: 3, cf: 4.2 }],
                [{ type: 1, cf: 1.8 }],
                [{ type: 2, cf: 3.4 }],
              ],
            },
          ],
        }),
      ]),
      NOW,
    );
    expect(threeWay.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Draw', 'Away']);
    expect(threeWay.map((quote) => quote.rawValue)).toEqual([1.8, 3.4, 4.2]);
    expect(threeWay[0]?.metadata?.outcomes).toEqual(['home', 'draw', 'away']);
  });

  it('drops suspended, invalid or incomplete winner markets', () => {
    const blockedHome = makeGame({
      eventGroups: [
        {
          groupId: 1,
          events: [[{ type: 1, cf: 2.1, blocked: true }], [{ type: 3, cf: 1.75 }]],
        },
      ],
    });
    const blockedDraw = makeGame({
      eventGroups: [
        {
          groupId: 1,
          events: [
            [{ type: 1, cf: 2.1 }],
            [{ type: 2, cf: 3.4, blocked: true }],
            [{ type: 3, cf: 1.75 }],
          ],
        },
      ],
    });
    const invalidPrice = makeGame({
      eventGroups: [
        {
          groupId: 1,
          events: [[{ type: 1, cf: 1 }], [{ type: 3, cf: 1.75 }]],
        },
      ],
    });
    const parameterised = makeGame({
      eventGroups: [
        {
          groupId: 1,
          events: [[{ type: 1, cf: 2.1, parameter: -1.5 }], [{ type: 3, cf: 1.75 }]],
        },
      ],
    });

    expect(parseMelbetGamesPayload(makePayload([blockedHome]), NOW)).toEqual([]);
    // A declared but suspended draw must not be downgraded to a two-way market.
    expect(parseMelbetGamesPayload(makePayload([blockedDraw]), NOW)).toEqual([]);
    expect(parseMelbetGamesPayload(makePayload([invalidPrice]), NOW)).toEqual([]);
    expect(parseMelbetGamesPayload(makePayload([parameterised]), NOW)).toEqual([]);
    expect(
      parseMelbetGamesPayload(
        makePayload([makeGame({ eventGroups: [{ groupId: 2, events: [] }] })]),
        NOW,
      ),
    ).toEqual([]);
  });

  it('skips past fixtures in prematch but keeps started live fixtures', () => {
    const started = makeGame({ startTs: PAST_START });
    expect(parseMelbetGamesPayload(makePayload([started]), NOW)).toEqual([]);

    const live = parseMelbetGamesPayload(makePayload([started]), NOW, { live: true });
    expect(live).toHaveLength(2);
    expect(live.every((quote) => quote.metadata?.isLive === true)).toBe(true);
  });

  it('skips placeholder participants', () => {
    const placeholder = makeGame({ opponent2: { fullName: 'undefined' } });
    expect(parseMelbetGamesPayload(makePayload([placeholder]), NOW)).toEqual([]);
  });

  it('rejects a non-esports payload and de-duplicates outcomes', () => {
    const payload = makePayload([makeGame(), makeGame()]);
    payload.sport = { id: 1, name: 'Soccer' };
    expect(parseMelbetGamesPayload(payload, NOW)).toEqual([]);

    const duplicate = makePayload([makeGame(), makeGame()]);
    expect(parseMelbetGamesPayload(duplicate, NOW)).toHaveLength(2);
  });

  it('parses the left menu without inventing disciplines', () => {
    expect(
      parseMelbetLeftMenu([
        { subSportId: 46, sportId: 40, champsCount: 17, sportCategoryName: 'Esports' },
        { subSportId: 46, sportId: 40, champsCount: 17, sportCategoryName: 'Esports' },
        { subSportId: 9, sportId: 1, champsCount: 3, sportCategoryName: 'Soccer' },
        { subSportId: 66, sportId: 40, champsCount: 0, sportCategoryName: 'Esports' },
      ]),
    ).toEqual([
      { subSportId: 46, sportId: 40, champsCount: 17, sportCategoryName: 'Esports' },
    ]);
  });

  it('builds Melbet route slugs the way the site does', () => {
    expect(melbetSlug('CS 2. BLAST Rivals')).toBe('cs-2-blast-rivals');
    expect(melbetSlug('BC.Game')).toBe('bcgame');
    expect(melbetSlug('-proHor - Knottyj')).toBe('-prohor-knottyj');
  });
});

describe('Melbet live sub-sport allowlist', () => {
  it('defaults to the three canonical majors', () => {
    expect([...parseMelbetLiveSubSportAllowlist(undefined)!].sort((a, b) => a - b))
      .toEqual([...MELBET_DEFAULT_LIVE_SUBSPORTS].sort((a, b) => a - b));
    expect([...MELBET_DEFAULT_LIVE_SUBSPORTS]).toEqual([46, 1, 2]);
  });

  it('supports explicit ids and the all-disciplines escape hatch', () => {
    expect([...parseMelbetLiveSubSportAllowlist('46, 2')!]).toEqual([46, 2]);
    expect([...parseMelbetLiveSubSportAllowlist(' 49 ')!]).toEqual([49]);
    expect(parseMelbetLiveSubSportAllowlist('*')).toBeNull();
    expect(parseMelbetLiveSubSportAllowlist('all')).toBeNull();
  });

  it('ignores malformed ids and never disables live by a typo', () => {
    expect([...parseMelbetLiveSubSportAllowlist('46, nope, -1, 0, 2')!]).toEqual([46, 2]);
    expect([...parseMelbetLiveSubSportAllowlist('nope')!]).toEqual([46, 1, 2]);
  });

  it('filters discovered rows in their original order', () => {
    const rows: MelbetSubSport[] = [
      { subSportId: 2, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
      { subSportId: 49, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
      { subSportId: 46, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
    ];
    expect(filterMelbetLiveSubSports(rows, new Set([46, 2])).map((row) => row.subSportId))
      .toEqual([2, 46]);
    expect(filterMelbetLiveSubSports(rows, null).map((row) => row.subSportId))
      .toEqual([2, 49, 46]);
  });
});

describe('Melbet live fetch', () => {
  beforeEach(() => {
    resetMelbetCaches();
    setMelbetDirectJsonForTests(fetchBackedDirectJson());
    clearMelbetEnv();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetMelbetCaches();
    clearMelbetEnv();
  });

  it('marks every live quote with live metadata, event URL and game slug', async () => {
    const payload = makePayload([
      makeGame({
        id: 769212890,
        constId: 388366890,
        startTs: PAST_START,
        updateTs: 1_794_158_961,
        opponent1: { fullName: 'MASONIC' },
        opponent2: { fullName: 'SAW Youngsters' },
      }),
    ]);
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/leftmenu/')) {
        return jsonResponse([
          { subSportId: 46, sportId: 40, champsCount: 5, sportCategoryName: 'Esports' },
        ]);
      }
      if (url.includes('/gamesBySportByChamp/')) return jsonResponse(payload);
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const quotes = await fetchMelbetLiveQuotes(NOW);
    expect(quotes).toHaveLength(2);
    for (const quote of quotes) {
      expect(quote.metadata?.isLive).toBe(true);
      expect(quote.metadata?.observedAt).toBe(NOW.toISOString());
      expect(quote.metadata?.startTime).toBe('2026-11-08T15:15:00.000Z');
      expect(quote.metadata?.esportsGame).toBe('cs2');
      expect(quote.eventUrl).toContain('/live/769212890-');
      expect(Number(quote.rawValue)).toBeGreaterThan(1);
    }
    expect(quotes[0]?.sourceUpdatedAt).toBe('2026-11-08T17:29:21.000Z');
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('mainfeedlive');
  });

  it('returns [] when the live game endpoints answer 204', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/leftmenu/')) {
        return jsonResponse([
          { subSportId: 46, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
        ]);
      }
      if (url.includes('/gamesBySportByChamp/')) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchMelbetLiveQuotes(NOW)).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([url]) => String(url).includes('mainfeedlive'))).toBe(true);
  });

  it('falls back to the direct route once when the configured proxy times out', async () => {
    process.env.SOURCE_PROXY_MELBET = 'http://127.0.0.1:9';
    const payload = makePayload([makeGame({ startTs: PAST_START })]);
    let proxyCalls = 0;
    let directCalls = 0;
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const dispatcher = (init as { dispatcher?: { constructor?: { name?: string } } } | undefined)
        ?.dispatcher;
      if (dispatcher?.constructor?.name === 'ProxyAgent') {
        proxyCalls += 1;
        throw Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError',
        });
      }
      directCalls += 1;
      const url = String(input);
      if (url.includes('/leftmenu/')) {
        return jsonResponse([
          { subSportId: 46, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
        ]);
      }
      if (url.includes('/gamesBySportByChamp/')) return jsonResponse(payload);
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const quotes = await fetchMelbetLiveQuotes(NOW);
    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => quote.metadata?.isLive === true)).toBe(true);
    expect(proxyCalls).toBe(2);
    expect(directCalls).toBe(2);
  });

  it('does not retry a dead proxy and direct route indefinitely', async () => {
    process.env.SOURCE_PROXY_MELBET = 'http://127.0.0.1:9';
    const fetchMock = vi.fn(async () => {
      throw Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchMelbetLiveQuotes(NOW)).rejects.toThrow(/timeout|aborted/i);
    // Live discovery is one request: proxy probe + one bounded direct attempt.
    // There is no extra direct retry chain on the live path.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 429 through another route', async () => {
    process.env.SOURCE_PROXY_MELBET = 'http://127.0.0.1:9';
    let directCalls = 0;
    setMelbetDirectJsonForTests(async () => {
      directCalls += 1;
      throw new Error('direct route must not be used after a 429');
    });
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const dispatcher = (init as { dispatcher?: { constructor?: { name?: string } } } | undefined)
        ?.dispatcher;
      if (dispatcher?.constructor?.name === 'ProxyAgent') {
        return new Response(null, { status: 429, headers: { 'retry-after': '0' } });
      }
      throw new Error('unexpected route');
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchMelbetLiveQuotes(NOW)).rejects.toThrow(/429/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(directCalls).toBe(0);
  });

  it('treats a proxy 204 as an empty live slate without trying direct', async () => {
    process.env.SOURCE_PROXY_MELBET = 'http://127.0.0.1:9';
    let proxyCalls = 0;
    let directCalls = 0;
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const dispatcher = (init as { dispatcher?: { constructor?: { name?: string } } } | undefined)
        ?.dispatcher;
      if (dispatcher?.constructor?.name === 'ProxyAgent') {
        proxyCalls += 1;
        return new Response(null, { status: 204 });
      }
      directCalls += 1;
      throw new Error('direct route must not be used for a legitimate 204');
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchMelbetLiveQuotes(NOW)).resolves.toEqual([]);
    expect(proxyCalls).toBe(1);
    expect(directCalls).toBe(0);
  });

  it('returns [] when the live left menu is empty and caches discovery', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/leftmenu/')) return jsonResponse([]);
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchMelbetLiveQuotes(NOW)).resolves.toEqual([]);
    await expect(fetchMelbetLiveQuotes(NOW)).resolves.toEqual([]);
    // Empty discovery is cached briefly instead of hammering the menu.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refreshes the live game book on every call while reusing discovery', async () => {
    const payload = makePayload([makeGame({ startTs: PAST_START })]);
    let menuCalls = 0;
    let gameCalls = 0;
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/leftmenu/')) {
        menuCalls += 1;
        return jsonResponse([
          { subSportId: 46, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
        ]);
      }
      if (url.includes('/gamesBySportByChamp/')) {
        gameCalls += 1;
        return jsonResponse(payload);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await fetchMelbetLiveQuotes(NOW);
    await fetchMelbetLiveQuotes(new Date(NOW.getTime() + 1_000));
    expect(menuCalls).toBe(1);
    expect(gameCalls).toBe(2);
  });

  it('keeps the live book when discovery fails after a successful menu read', async () => {
    let clock = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      let menuCalls = 0;
      const payload = makePayload([
        makeGame({ id: 769212890, startTs: PAST_START }),
      ]);
      const fetchMock = vi.fn(async (input: unknown) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/leftmenu/real')) {
          menuCalls += 1;
          if (menuCalls === 1) {
            return jsonResponse([
              { subSportId: 46, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
            ]);
          }
          throw Object.assign(new Error('left menu timeout'), { name: 'TimeoutError' });
        }
        if (url.pathname.endsWith('/gamesBySportByChamp/real')) return jsonResponse(payload);
        throw new Error(`Unexpected fetch: ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      await expect(fetchMelbetLiveQuotes(NOW)).resolves.toHaveLength(2);
      // Past the 2 min discovery TTL: the menu is retried, fails, and the last
      // known ids are reused while the odds are still fetched fresh.
      clock += 121_000;
      await expect(fetchMelbetLiveQuotes(NOW)).resolves.toHaveLength(2);
      expect(menuCalls).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('polls only the default live majors instead of every discovered discipline', async () => {
    const requested: number[] = [];
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/leftmenu/real')) return jsonResponse(LIVE_MENU);
      if (url.pathname.endsWith('/gamesBySportByChamp/real')) {
        requested.push(Number(url.searchParams.get('subSport')));
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchMelbetLiveQuotes(NOW)).resolves.toEqual([]);
    expect(requested.sort((a, b) => a - b)).toEqual([1, 2, 46]);
  });

  it('honours MELBET_LIVE_SUBSPORTS for an explicit live subset', async () => {
    process.env.MELBET_LIVE_SUBSPORTS = '49';
    const requested: number[] = [];
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/leftmenu/real')) return jsonResponse(LIVE_MENU);
      if (url.pathname.endsWith('/gamesBySportByChamp/real')) {
        requested.push(Number(url.searchParams.get('subSport')));
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchMelbetLiveQuotes(NOW)).resolves.toEqual([]);
    expect(requested).toEqual([49]);
  });

  it('returns a partial snapshot when one live discipline times out', async () => {
    const payload = makePayload([
      makeGame({ id: 769212890, startTs: PAST_START }),
    ]);
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/leftmenu/real')) {
        return jsonResponse([
          { subSportId: 46, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
          { subSportId: 1, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
        ]);
      }
      const subSport = Number(url.searchParams.get('subSport'));
      if (subSport === 46) return jsonResponse(payload);
      throw Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const quotes = await fetchMelbetLiveQuotes(NOW);
    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => quote.metadata?.melbetSubSportId === 46)).toBe(true);
  });

  it('throws only when no live discipline answered', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/leftmenu/real')) {
        return jsonResponse([
          { subSportId: 46, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
          { subSportId: 1, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
        ]);
      }
      throw Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchMelbetLiveQuotes(NOW)).rejects.toThrow(/timeout|aborted/i);
  });

  it('bounds live discovery with its own budget', async () => {
    process.env.MELBET_LIVE_TIMEOUT_MS = '5000';
    process.env.MELBET_LIVE_DISCOVERY_BUDGET_MS = '600';
    setMelbetDirectJsonForTests((_url, _label, timeoutMs) =>
      new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error(`left menu timed out after ${timeoutMs}ms`)), timeoutMs);
      }));

    const started = Date.now();
    await expect(fetchMelbetLiveQuotes(NOW)).rejects.toThrow(/timed out/i);
    // Discovery must fail fast; a 5 s per-request timeout must not be spent.
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it('stops waiting at the live cycle budget and publishes what answered', async () => {
    process.env.MELBET_LIVE_TIMEOUT_MS = '5000';
    process.env.MELBET_LIVE_CYCLE_BUDGET_MS = '1200';
    const payload = makePayload([
      makeGame({ id: 769212890, startTs: PAST_START }),
    ]);
    setMelbetDirectJsonForTests((url, _label, timeoutMs) => {
      if (url.includes('/leftmenu/')) {
        return Promise.resolve({
          status: 200,
          data: [
            { subSportId: 46, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
            { subSportId: 1, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
          ],
        });
      }
      if (url.includes('subSport=46')) {
        return Promise.resolve({ status: 200, data: payload });
      }
      return new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error(`route timed out after ${timeoutMs}ms`)), timeoutMs);
      });
    });

    const started = Date.now();
    const quotes = await fetchMelbetLiveQuotes(NOW);
    const elapsed = Date.now() - started;
    expect(quotes).toHaveLength(2);
    expect(elapsed).toBeLessThan(3_000);
  });

  it('skips the proxy during cooldown after repeated failures', async () => {
    process.env.SOURCE_PROXY_MELBET = 'http://127.0.0.1:9';
    process.env.MELBET_PROXY_FAILURE_LIMIT = '1';
    process.env.MELBET_PROXY_COOLDOWN_MS = '30000';
    let proxyCalls = 0;
    let directCalls = 0;
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (isProxyCall(init)) {
        proxyCalls += 1;
        throw Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError',
        });
      }
      directCalls += 1;
      const url = new URL(String(input));
      if (url.pathname.endsWith('/leftmenu/real')) {
        return jsonResponse([
          { subSportId: 46, sportId: 40, champsCount: 1, sportCategoryName: 'Esports' },
        ]);
      }
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchMelbetLiveQuotes(NOW)).resolves.toEqual([]);
    expect(proxyCalls).toBe(1);
    expect(directCalls).toBe(2);

    await expect(fetchMelbetLiveQuotes(new Date(NOW.getTime() + 1_000))).resolves.toEqual([]);
    // Discovery was cached; the game request went direct because the tunnel
    // is in cooldown. A dead proxy is not probed on every live request.
    expect(proxyCalls).toBe(1);
    expect(directCalls).toBe(3);
  });
});

describe('Melbet prematch adapter', () => {
  beforeEach(() => {
    resetMelbetCaches();
    setMelbetDirectJsonForTests(fetchBackedDirectJson());
    clearMelbetEnv();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetMelbetCaches();
    clearMelbetEnv();
  });

  it('combines every discovered esports discipline and drops past fixtures', async () => {
    // The live allowlist must never shrink the prematch line.
    process.env.MELBET_LIVE_SUBSPORTS = '46';
    const cs2 = makePayload([
      makeGame(),
      makeGame({ id: 111, constId: 222, startTs: PAST_START }),
    ]);
    const dota = makePayload(
      [
        makeGame({
          id: 333,
          constId: 444,
          startTs: FUTURE_START + 3_600,
          opponent1: { fullName: 'Froglings' },
          opponent2: { fullName: 'Cyxariki' },
        }),
      ],
      { subSportId: 1, subSportName: 'Dota 2', champName: 'Dota 2. DreamLeague' },
    );

    const fetchMock = vi.fn(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/leftmenu/real')) {
        return jsonResponse([
          { subSportId: 46, sportId: 40, champsCount: 17, sportCategoryName: 'Esports' },
          { subSportId: 1, sportId: 40, champsCount: 6, sportCategoryName: 'Esports' },
        ]);
      }
      const subSport = Number(url.searchParams.get('subSport'));
      if (subSport === 46) return jsonResponse(cs2);
      if (subSport === 1) return jsonResponse(dota);
      throw new Error(`Unexpected subSport: ${subSport}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const quotes = await new MelbetAdapter().fetchQuotes(NOW);
    expect(quotes).toHaveLength(4);
    expect(quotes.filter((quote) => quote.metadata?.esportsGame === 'cs2')).toHaveLength(2);
    expect(quotes.filter((quote) => quote.metadata?.esportsGame === 'dota-2')).toHaveLength(2);
    expect(quotes.some((quote) => quote.externalEventId === 'melbet_111')).toBe(false);
    expect(quotes.every((quote) => quote.metadata?.isLive !== true)).toBe(true);
    expect(quotes.every((quote) => quote.metadata?.sport === 'esports')).toBe(true);
  });
});
