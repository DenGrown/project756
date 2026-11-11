import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ZenitAdapter,
  fetchZenitLiveQuotes,
  parseZenitEsportsSportId,
  parseZenitLeagueNames,
  parseZenitLive,
  parseZenitPrematch,
  zenitLiveEventUrl,
  zenitPrematchEventUrl,
  zenitSlug,
  type ZenitGame,
  type ZenitPayload,
} from './zenit.js';

/**
 * Fixtures below are hand-written copies of packets captured from zenitbet.com
 * on 08.11.2026 (IDs, epoch seconds, league names and f_l shape preserved).
 * No network is used; the parsers are pure.
 */

const NOW = new Date('2026-11-08T18:00:00.000Z');

const CS2_START = 1794362400; // 2026-11-11 02:00 UTC, displayed as 03:00 by the Moscow-time site
const CS2_GAME: ZenitGame = {
  id: 27429620,
  sid: 7,
  lid: 415248,
  rid: 3432,
  tid: 46779,
  time: CS2_START,
  date: '11/11 03:00',
  c1_id: 389011,
  c2_id: 402300,
  f_l: [
    { oddKey: '27429620|4', h: 3.15, st: 0 },
    { oddKey: '27429620|6', h: 1.36, st: 0 },
  ],
};

const PAYLOAD: ZenitPayload = {
  sport: [{ id: 7, count: 1 }],
  league: {
    '415248': { id: 415248, sid: 7, rid: 3432, tid: 46779 },
  },
  games: {
    '27429620': CS2_GAME,
  },
  dict: {
    sport: { '7': 'Киберспорт' },
    league: { '415248': 'CS2. BLAST Rivals. Матчи из 3-х карт' },
    cmd: { '389011': 'Legacy', '402300': 'FURIA' },
    eng: {
      sport: { '7': 'ESports' },
      league: { '415248': 'CS2. BLAST Rivals. Best of 3' },
      cmd: { '389011': 'Legacy', '402300': 'FURIA' },
    },
  },
};

describe('Zenitbet prematch parsing', () => {
  it('emits both main-winner outcomes with canonical esports metadata', () => {
    const quotes = parseZenitPrematch(PAYLOAD, NOW);

    expect(quotes).toHaveLength(2);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([3.15, 1.36]);
    expect(quotes.map((quote) => quote.side)).toEqual(['yes', 'no']);
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes[0]!.rawEventTitle).toBe('Legacy - FURIA');
    expect(quotes[0]!.rawMarketTitle).toBe('Match Winner (12)');
    expect(quotes[0]!.sourceId).toBe('zenit');
    expect(quotes[0]!.metadata).toMatchObject({
      sport: 'esports',
      esportsGame: 'cs2',
      league: 'CS2. BLAST Rivals. Best of 3',
      startTime: new Date(CS2_START * 1000).toISOString(),
      outcomes: ['home', 'away'],
      competitorName: 'Legacy',
      zenitEventId: 27429620,
      zenitLeagueId: 415248,
    });
    expect(quotes[1]!.metadata?.competitorName).toBe('FURIA');
  });

  it('builds the exact CS2 deep link the site uses', () => {
    expect(zenitPrematchEventUrl(CS2_GAME, 'CS2. BLAST Rivals. Best of 3', 'Legacy', 'FURIA'))
      .toBe(
        'https://zenitbet.com/line/esports/r_3432_cs2/t_46779_blast-rivals-best-of-3/l_415248_cs2-blast-rivals-best-of-3/g_27429620_legacy-furia',
      );
  });

  it('uses the Dota 2 and League of Legends region slugs from the league group', () => {
    const dota: ZenitGame = {
      ...CS2_GAME,
      id: 27745942,
      lid: 391109,
      rid: 96,
      tid: 36634,
      time: Math.floor(Date.parse('2026-11-10T16:30:00.000Z') / 1000),
      c1_id: 1,
      c2_id: 2,
    };
    const dotaUrl = zenitPrematchEventUrl(
      dota,
      'Dota 2. Media Eleague. Best of 3',
      'Team Rostikfacekid',
      'TEAM ILTW',
    );
    expect(dotaUrl).toContain('/r_96_dota-2/');
    expect(dotaUrl).toContain('/t_36634_media-eleague-best-of-3/');
    expect(dotaUrl).toContain('/l_391109_dota-2-media-eleague-best-of-3/');
    expect(dotaUrl).toContain('/g_27745942_team-rostikfacekid-team-iltw');

    const lolUrl = zenitPrematchEventUrl(
      dota,
      'League of Legends. LCP. Best of 5',
      "FENNEL",
      "Nothin'Here",
    );
    expect(lolUrl).toContain('/r_96_league-of-legends/');
    expect(lolUrl).toContain('/g_27745942_fennel-nothinhere');
    expect(zenitSlug("Nothin'Here")).toBe('nothinhere');
  });

  it('drops started events, outrights, virtual cyber groups and suspended prices', () => {
    const started: ZenitGame = {
      ...CS2_GAME,
      id: 9001,
      time: Math.floor(Date.parse('2026-11-08T10:00:00.000Z') / 1000),
    };
    const outright: ZenitGame = {
      ...CS2_GAME,
      id: 9002,
      c2_id: undefined,
    };
    const virtual: ZenitGame = {
      ...CS2_GAME,
      id: 9003,
      lid: 9003,
    };
    const suspended: ZenitGame = {
      ...CS2_GAME,
      id: 9004,
      f_l: [
        { oddKey: '9004|4', h: 1.5, st: 1 },
        { oddKey: '9004|6', h: 2.5, st: 0 },
      ],
    };

    const quotes = parseZenitPrematch({
      ...PAYLOAD,
      games: {
        started: started as unknown as ZenitGame,
        outright: outright as unknown as ZenitGame,
        virtual: virtual as unknown as ZenitGame,
        suspended: suspended as unknown as ZenitGame,
      },
      league: { '9003': { id: 9003 } },
      dict: {
        ...(PAYLOAD.dict ?? {}),
        league: {
          ...(PAYLOAD.dict?.league ?? {}),
          '9003': 'FIFA. H2H Liga',
        },
      },
    }, NOW);

    expect(quotes).toEqual([]);
  });

  it('does not invent a side when one of the two main factors is missing', () => {
    const oneSided: ZenitGame = {
      ...CS2_GAME,
      id: 9005,
      f_l: [{ oddKey: '9005|4', h: 1.4, st: 0 }],
    };
    const quotes = parseZenitPrematch({
      ...PAYLOAD,
      games: { oneSided },
    }, NOW);
    expect(quotes).toEqual([]);
  });

  it('falls back to /line/game_<id> when route ids are absent', () => {
    const noTournament: ZenitGame = { ...CS2_GAME, rid: undefined, tid: undefined };
    expect(zenitPrematchEventUrl(noTournament, 'CS2. BLAST Rivals. Best of 3', 'Legacy', 'FURIA'))
      .toBe('https://zenitbet.com/line/game_27429620');
  });
});

const LIVE_GAME: ZenitGame = {
  id: 27776494,
  sid: 556,
  lid: 364859,
  time: 1794158640, // 2026-11-08 17:24 UTC, the epoch captured from the live packet
  c1_id: 2001,
  c2_id: 2002,
  score: '0:0 (0:0)',
  f_l: [
    { oddKey: '27776494|4', h: 1.82, st: 0 },
    { oddKey: '27776494|6', h: 1.89, st: 0 },
  ],
};

const LIVE_PAYLOAD: ZenitPayload = {
  sport: [{ id: 556, count: 2 }],
  games: {
    '27776494': LIVE_GAME,
    '27776495': {
      ...LIVE_GAME,
      id: 27776495,
      sid: 560,
    },
  },
  dict: {
    sport: { '556': 'Киберспорт', '560': 'Киберфутбол' },
    league: { '364859': 'Dota 2. Mad Dogs League. Матчи из 3-х карт' },
    cmd: { '2001': 'Prime Legion', '2002': 'Freedom Fighters' },
    eng: {
      sport: { '556': 'ESports', '560': 'Cyber Football' },
      league: { '364859': 'Dota 2. Mad Dogs League. Best of 3' },
      cmd: { '2001': 'Prime Legion', '2002': 'Freedom Fighters' },
    },
  },
};

describe('Zenitbet live parsing and REST transport', () => {
  it('marks live quotes with isLive, startTime, observedAt and a live deep link', () => {
    const quotes = parseZenitLive(LIVE_PAYLOAD, NOW, { sportId: 556 });

    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => quote.metadata?.isLive === true)).toBe(true);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([1.82, 1.89]);
    expect(quotes[0]!.metadata).toMatchObject({
      sport: 'esports',
      esportsGame: 'dota-2',
      league: 'Dota 2. Mad Dogs League. Best of 3',
      startTime: new Date(Number(LIVE_GAME.time) * 1000).toISOString(),
      observedAt: NOW.toISOString(),
      isLive: true,
      score: '0:0 (0:0)',
      outcomes: ['home', 'away'],
    });
    expect(quotes[0]!.eventUrl).toBe('https://zenitbet.com/live/556/364859/27776494');
    expect(zenitLiveEventUrl(LIVE_GAME)).toBe(
      'https://zenitbet.com/live/556/364859/27776494',
    );
  });

  it('filters out the virtual cyber sport group in live mode', () => {
    const quotes = parseZenitLive(LIVE_PAYLOAD, NOW, { sportId: 556 });
    expect(quotes.every((quote) => quote.externalEventId === 'zenit_27776494')).toBe(true);
  });

  it('skips a live market with a locked factor instead of using a stale side', () => {
    const locked: ZenitGame = {
      ...LIVE_GAME,
      id: 27776496,
      f_l: [
        { oddKey: '27776496|4', h: 1.82, st: 1 },
        { oddKey: '27776496|6', h: 1.89, st: 0 },
      ],
    };
    expect(parseZenitLive({
      ...LIVE_PAYLOAD,
      games: { locked },
    }, NOW, { sportId: 556 })).toEqual([]);
  });

  it('fetches the live REST snapshot with mocked JSON and leaves prematch untouched', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const value = String(url);
      if (value.includes('/ajax/live/printer/react/')) {
        return new Response(JSON.stringify(LIVE_PAYLOAD), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected URL ${value}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const quotes = await fetchZenitLiveQuotes(NOW);
    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => quote.metadata?.isLive === true)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/ajax/live/printer/react/');
    expect(String(fetchMock.mock.calls[0]![0])).toContain('sport=556');
  });
});

describe('Zenitbet sport/league discovery', () => {
  it('finds the real esports group and ignores cyber-football by name', () => {
    const menu = {
      code: 'OK',
      result: {
        sport: [{ id: 7, count: 159 }],
        dict: {
          sport: { '1': 'Футбол', '7': 'Киберспорт', '561': 'Киберфутбол' },
          league: { '415248': 'CS2. BLAST Rivals. Матчи из 3-х карт' },
          eng: { league: { '415248': 'CS2. BLAST Rivals. Best of 3' } },
        },
      },
    };
    expect(parseZenitEsportsSportId(menu)).toBe(7);
    expect(parseZenitLeagueNames(menu)).toEqual({
      '415248': 'CS2. BLAST Rivals. Best of 3',
    });
  });

  it('caches left_menu discovery across fetchQuotes calls and parses each printer packet', async () => {
    const menu = {
      code: 'OK',
      result: {
        dict: {
          sport: { '7': 'Киберспорт' },
          league: { '415248': 'CS2. BLAST Rivals. Матчи из 3-х карт' },
        },
      },
    };
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const value = String(url);
      const body = value.includes('/ajax/line/left_menu/get') ? menu : PAYLOAD;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ZenitAdapter();
    const first = await adapter.fetchQuotes(NOW);
    const second = await adapter.fetchQuotes(NOW);

    expect(first).toHaveLength(2);
    expect(second).toHaveLength(2);
    expect(first[0]!.eventUrl).toContain('/line/esports/r_3432_cs2/');
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/ajax/line/left_menu/get')),
    ).toHaveLength(1);
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/ajax/line/printer/react')),
    ).toHaveLength(2);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
