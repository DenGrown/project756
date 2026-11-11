import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithProxy } from './http.js';
import {
  eventToQuotes,
  fetchOlimpLiveQuotes,
  OlimpbetAdapter,
  olimpbetConditionalStats,
  olimpEventUrl,
  olimpSlug,
  resetOlimpbetConditionalStateForTests,
  resultOutcomes,
  type OlimpEvent,
  type OlimpSportItem,
} from './olimpbet.js';

vi.mock('./http.js', () => ({ fetchWithProxy: vi.fn() }));

/**
 * Shape copied from the live Olimpbet line (the site's own /api/v4/0/line
 * payload): the full-time result is the RESULT table with П1/Х/П2 short names,
 * and the English title lives in names["2"].
 */
const EVENT: OlimpEvent = {
  id: '86130083',
  sportId: '1',
  competitionId: '8337793',
  competitionName: 'UEFA Champions League',
  startDateTime: Math.floor(Date.parse('2026-10-28T20:00:00.000Z') / 1000),
  names: { '0': 'Галатасарай - Штутгарт', '2': 'Galatasaray - Stuttgart' },
  name: 'Галатасарай - Штутгарт',
  team1Name: 'Галатасарай',
  team2Name: 'Штутгарт',
  state: 'OPEN',
  outcomes: [
    { id: 'a', tableType: 'RESULT', shortName: 'П1', probability: '2.26', unprocessedName: 'Галатасарай' },
    { id: 'b', tableType: 'RESULT', shortName: 'Х', probability: '3.40', unprocessedName: 'Ничья' },
    { id: 'c', tableType: 'RESULT', shortName: 'П2', probability: '3.10', unprocessedName: 'Штутгарт' },
    { id: 'd', tableType: 'HANDICAP', shortName: 'Ф1', probability: '1.90', unprocessedName: 'Галатасарай' },
  ],
};

const NOW = new Date('2026-10-24T10:00:00.000Z');

describe('Olimpbet line parsing', () => {
  it('maps П1/Х/П2 to home/draw/away and ignores the handicap table', () => {
    const outcomes = resultOutcomes(EVENT, ['Galatasaray', 'Stuttgart']);
    expect(outcomes.home?.probability).toBe('2.26');
    expect(outcomes.draw?.probability).toBe('3.40');
    expect(outcomes.away?.probability).toBe('3.10');
    expect(Object.keys(outcomes).sort()).toEqual(['away', 'draw', 'home']);
  });

  it('emits English team names and a full 1X2 basket', () => {
    const quotes = eventToQuotes(EVENT, 'Soccer', 'UEFA Champions League', NOW);
    expect(quotes).toHaveLength(3);
    expect(quotes[0]!.rawEventTitle).toBe('Galatasaray - Stuttgart');
    expect(quotes.map((q) => q.rawValue)).toEqual([2.26, 3.4, 3.1]);
    expect(quotes.map((q) => q.rawOutcomeLabel)).toEqual(['Home', 'Draw', 'Away']);
    expect(quotes[0]!.metadata?.competitorName).toBe('Galatasaray');
    expect(quotes[2]!.metadata?.competitorName).toBe('Stuttgart');
    expect(quotes[0]!.metadata?.sport).toBe('soccer');
    expect(quotes[0]!.metadata?.league).toBe('UEFA Champions League');
  });

  it('drops started events and closed states in prematch mode', () => {
    expect(eventToQuotes(EVENT, 'Soccer', 'UCL', new Date('2026-10-28T21:00:00.000Z'))).toEqual([]);
    expect(eventToQuotes({ ...EVENT, state: 'CLOSED' }, 'Soccer', 'UCL', NOW)).toEqual([]);
  });

  it('accepts a started OPEN event in explicit live mode', () => {
    const quotes = eventToQuotes(
      { ...EVENT, names: { '2': 'Galatasaray - Stuttgart' } },
      'eSports',
      'CS2. CCT Europe',
      new Date('2026-10-28T21:00:00.000Z'),
      'Киберспорт',
      'CS2. CCT Europe',
      { live: true },
    );
    expect(quotes).toHaveLength(3);
    expect(quotes.every((quote) => quote.metadata?.isLive === true)).toBe(true);
  });

  it('drops team-statistics events that reuse the fixture title', () => {
    const stats: OlimpEvent = {
      ...EVENT,
      id: '86130384',
      names: { '2': 'Yellow Cards Arsenal - Yellow Cards Everton' },
      name: 'Yellow Cards Arsenal - Yellow Cards Everton',
    };
    expect(eventToQuotes(stats, 'Soccer', 'England. Premier League. Statistics', NOW)).toEqual([]);
    const corners: OlimpEvent = {
      ...EVENT,
      id: '86117772',
      names: { '2': 'Arsenal (corners) - Everton (corners)' },
    };
    expect(eventToQuotes(corners, 'Soccer', 'England. Premier League', NOW)).toEqual([]);
  });

  it('does not invent a draw for a two-way result', () => {
    const twoWay: OlimpEvent = {
      ...EVENT,
      outcomes: [
        { id: 'a', tableType: 'RESULT', shortName: 'П1', probability: '1.9' },
        { id: 'c', tableType: 'RESULT', shortName: 'П2', probability: '1.95' },
      ],
    };
    const quotes = eventToQuotes(twoWay, 'Basketball', 'Euroleague', NOW);
    expect(quotes).toHaveLength(2);
    expect(quotes[0]!.metadata?.outcomes).toEqual(['home', 'away']);
    expect(quotes[0]!.metadata?.sport).toBe('basketball');
  });

  it('builds the exact Olimpbet event deep link', () => {
    const adler: OlimpEvent = {
      id: '86178660',
      sportId: '2',
      competitionId: '518',
      startDateTime: 1793385000,
      team1Name: 'Адлер Мангейм',
      team2Name: 'Фиштаун Пингвинс',
      state: 'OPEN',
      outcomes: [],
    };
    expect(olimpSlug('Хоккей')).toBe('khokkey');
    expect(olimpEventUrl(adler, 'Хоккей', 'Германия. DEL')).toBe(
      'https://www.olimp.bet/line/khokkey-2/germaniya-del-518/adler-mangeym-fishtaun-pingvins-30-10-2026-86178660',
    );
  });
});

const LINE_LAST_MODIFIED = 'Sat, 24 Oct 2026 09:00:00 GMT';
const LIVE_LAST_MODIFIED = 'Sat, 24 Oct 2026 09:59:00 GMT';

const LIVE_EVENT: OlimpEvent = {
  ...EVENT,
  id: '86130084',
  startDateTime: Math.floor(Date.parse('2026-10-24T09:30:00.000Z') / 1000),
};

function olimpPayload(event: OlimpEvent): OlimpSportItem[] {
  return [{
    payload: {
      sport: { id: '1', names: { '2': 'Soccer' }, name: 'Soccer' },
      competitionsWithEvents: [{
        id: '8337793',
        competition: {
          id: '8337793',
          name: 'UEFA Champions League',
          names: { '2': 'UEFA Champions League' },
        },
        events: [event],
      }],
    },
  }];
}

function jsonResponse(body: unknown, lastModified?: string): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: lastModified ? { 'last-modified': lastModified } : undefined,
  });
}

function notModifiedResponse(): Response {
  return new Response(null, { status: 304 });
}

const fetchMock = vi.mocked(fetchWithProxy);

function requestUrl(index: number): string {
  return String(fetchMock.mock.calls[index]?.[0] ?? '');
}

function requestHeaders(index: number): Record<string, string> {
  const init = fetchMock.mock.calls[index]?.[1] as RequestInit | undefined;
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('Olimpbet conditional GET', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    resetOlimpbetConditionalStateForTests();
    process.env.OLIMPBET_CONDITIONAL_GET = 'true';
    delete process.env.OLIMPBET_CONDITIONAL_MAX_AGE_MS;
    delete process.env.OLIMPBET_LIVE_CONDITIONAL_MAX_AGE_MS;
  });

  afterEach(() => {
    delete process.env.OLIMPBET_CONDITIONAL_GET;
    delete process.env.OLIMPBET_CONDITIONAL_MAX_AGE_MS;
    delete process.env.OLIMPBET_LIVE_CONDITIONAL_MAX_AGE_MS;
    fetchMock.mockReset();
    resetOlimpbetConditionalStateForTests();
  });

  it('parses a 200 payload and stores Last-Modified', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(olimpPayload(EVENT), LINE_LAST_MODIFIED));
    const quotes = await new OlimpbetAdapter().fetchQuotes(NOW);

    expect(quotes).toHaveLength(3);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([2.26, 3.4, 3.1]);
    expect(requestHeaders(0)['if-modified-since']).toBeUndefined();

    const stats = olimpbetConditionalStats();
    expect(stats.enabled).toBe(true);
    expect(stats.line.lastModified).toBe(LINE_LAST_MODIFIED);
    expect(stats.line.requests).toBe(1);
    expect(stats.line.fullResponses).toBe(1);
    expect(stats.line.downloadedBytes).toBeGreaterThan(0);
  });

  it('sends If-Modified-Since and does not republish quotes on 304', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(olimpPayload(EVENT), LINE_LAST_MODIFIED))
      .mockResolvedValueOnce(notModifiedResponse());

    const adapter = new OlimpbetAdapter();
    const first = await adapter.fetchQuotes(NOW);
    const firstFullAt = olimpbetConditionalStats().line.lastFullAt;
    const second = await adapter.fetchQuotes(new Date(NOW.getTime() + 10_000));

    expect(first).toHaveLength(3);
    expect(second).toEqual([]);
    expect(requestHeaders(1)['if-modified-since']).toBe(LINE_LAST_MODIFIED);

    const stats = olimpbetConditionalStats();
    expect(stats.line.fullResponses).toBe(1);
    expect(stats.line.notModified).toBe(1);
    // A 304 must not advance the freshness anchor: only a full 200 does.
    expect(stats.line.lastFullAt).toBe(firstFullAt);
    expect(stats.line.savedBytes).toBe(stats.line.lastPayloadBytes);
    expect(stats.line.savedBytes).toBeGreaterThan(0);
  });

  it('keeps the line and live Last-Modified headers separate', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(olimpPayload(EVENT), LINE_LAST_MODIFIED))
      .mockResolvedValueOnce(jsonResponse(olimpPayload(LIVE_EVENT), LIVE_LAST_MODIFIED))
      .mockResolvedValueOnce(notModifiedResponse())
      .mockResolvedValueOnce(notModifiedResponse());

    const adapter = new OlimpbetAdapter();
    expect(await adapter.fetchQuotes(NOW)).toHaveLength(3);
    expect(await fetchOlimpLiveQuotes(NOW)).toHaveLength(3);
    expect(await adapter.fetchQuotes(new Date(NOW.getTime() + 1_000))).toEqual([]);
    expect(await fetchOlimpLiveQuotes(new Date(NOW.getTime() + 1_000))).toEqual([]);

    expect(requestUrl(0)).toContain('/line/');
    expect(requestUrl(1)).toContain('/live/');
    expect(requestHeaders(2)['if-modified-since']).toBe(LINE_LAST_MODIFIED);
    expect(requestHeaders(3)['if-modified-since']).toBe(LIVE_LAST_MODIFIED);

    const stats = olimpbetConditionalStats();
    expect(stats.line.notModified).toBe(1);
    expect(stats.live.notModified).toBe(1);
  });

  it('does not send If-Modified-Since when no Last-Modified was provided', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(olimpPayload(EVENT)))
      .mockResolvedValueOnce(jsonResponse(olimpPayload(EVENT)));

    const adapter = new OlimpbetAdapter();
    expect(await adapter.fetchQuotes(NOW)).toHaveLength(3);
    expect(await adapter.fetchQuotes(new Date(NOW.getTime() + 1_000))).toHaveLength(3);

    expect(requestHeaders(0)['if-modified-since']).toBeUndefined();
    expect(requestHeaders(1)['if-modified-since']).toBeUndefined();
    expect(olimpbetConditionalStats().line.lastModified).toBeNull();
  });

  it('retries unconditionally when a 304 arrives without a conditional request', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(olimpPayload(EVENT)))
      .mockResolvedValueOnce(notModifiedResponse())
      .mockResolvedValueOnce(jsonResponse(olimpPayload(EVENT), LINE_LAST_MODIFIED));

    const adapter = new OlimpbetAdapter();
    expect(await adapter.fetchQuotes(NOW)).toHaveLength(3);
    const quotes = await adapter.fetchQuotes(new Date(NOW.getTime() + 1_000));

    expect(quotes).toHaveLength(3);
    expect(requestHeaders(1)['if-modified-since']).toBeUndefined();
    expect(requestHeaders(2)['if-modified-since']).toBeUndefined();

    const stats = olimpbetConditionalStats();
    // The unexpected 304 was not a revalidation we asked for; count it as a
    // fallback, not as a successful conditional hit.
    expect(stats.line.notModified).toBe(0);
    expect(stats.line.fallbacks).toBe(1);
    expect(stats.line.fullResponses).toBe(2);
  });

  it('forces a full GET once the bounded revalidation window expires', async () => {
    process.env.OLIMPBET_CONDITIONAL_MAX_AGE_MS = '1000';
    fetchMock
      .mockResolvedValueOnce(jsonResponse(olimpPayload(EVENT), LINE_LAST_MODIFIED))
      .mockResolvedValueOnce(jsonResponse(olimpPayload(EVENT), 'Sat, 24 Oct 2026 09:10:00 GMT'));

    const adapter = new OlimpbetAdapter();
    expect(await adapter.fetchQuotes(NOW)).toHaveLength(3);
    expect(await adapter.fetchQuotes(new Date(NOW.getTime() + 2_000))).toHaveLength(3);

    expect(requestHeaders(0)['if-modified-since']).toBeUndefined();
    expect(requestHeaders(1)['if-modified-since']).toBeUndefined();
    expect(olimpbetConditionalStats().line.fullResponses).toBe(2);
  });

  it('updates Last-Modified only from a 200 response', async () => {
    const secondLastModified = 'Sat, 24 Oct 2026 09:30:00 GMT';
    fetchMock
      .mockResolvedValueOnce(jsonResponse(olimpPayload(EVENT), LINE_LAST_MODIFIED))
      .mockResolvedValueOnce(jsonResponse(olimpPayload(EVENT), secondLastModified))
      .mockResolvedValueOnce(notModifiedResponse());

    const adapter = new OlimpbetAdapter();
    await adapter.fetchQuotes(NOW);
    await adapter.fetchQuotes(new Date(NOW.getTime() + 1_000));
    await adapter.fetchQuotes(new Date(NOW.getTime() + 2_000));

    expect(requestHeaders(2)['if-modified-since']).toBe(secondLastModified);
    expect(olimpbetConditionalStats().line.lastModified).toBe(secondLastModified);
  });

  it('keeps the old unconditional path when the flag is off', async () => {
    process.env.OLIMPBET_CONDITIONAL_GET = 'false';
    fetchMock
      .mockResolvedValueOnce(jsonResponse(olimpPayload(EVENT), LINE_LAST_MODIFIED))
      .mockResolvedValueOnce(jsonResponse(olimpPayload(EVENT), LINE_LAST_MODIFIED));

    const adapter = new OlimpbetAdapter();
    expect(await adapter.fetchQuotes(NOW)).toHaveLength(3);
    expect(await adapter.fetchQuotes(new Date(NOW.getTime() + 1_000))).toHaveLength(3);

    expect(requestHeaders(0)['if-modified-since']).toBeUndefined();
    expect(requestHeaders(1)['if-modified-since']).toBeUndefined();

    const stats = olimpbetConditionalStats();
    expect(stats.enabled).toBe(false);
    expect(stats.line.notModified).toBe(0);
    expect(stats.line.fullResponses).toBe(2);
  });

  it('does not republish a stale live payload on 304', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(olimpPayload(LIVE_EVENT), LIVE_LAST_MODIFIED))
      .mockResolvedValueOnce(notModifiedResponse());

    const first = await fetchOlimpLiveQuotes(NOW);
    const firstFullAt = olimpbetConditionalStats().live.lastFullAt;
    const second = await fetchOlimpLiveQuotes(new Date(NOW.getTime() + 1_000));

    expect(first).toHaveLength(3);
    expect(second).toEqual([]);
    expect(requestHeaders(1)['if-modified-since']).toBe(LIVE_LAST_MODIFIED);
    expect(olimpbetConditionalStats().live.lastFullAt).toBe(firstFullAt);
  });

  it('still rejects an empty 200 payload instead of inventing quotes', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([], LINE_LAST_MODIFIED));
    await expect(new OlimpbetAdapter().fetchQuotes(NOW)).rejects.toThrow(
      'no prematch 1X2 quotes',
    );

    fetchMock.mockResolvedValueOnce(jsonResponse([], LIVE_LAST_MODIFIED));
    await expect(fetchOlimpLiveQuotes(NOW)).rejects.toThrow(
      'no open 1X2 quotes',
    );
  });
});
