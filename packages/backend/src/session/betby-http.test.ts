import { describe, expect, it } from 'vitest';
import { fetchBetbyBookHttp, fetchBetbyLiveHttp, type BetbyEndpoint } from './betby-http.js';

const endpoint: BetbyEndpoint = {
  venue: 'riobet',
  apiOrigin: 'https://book.example',
  brandId: '1234567890',
  lang: 'en',
  pageOrigin: 'https://riobet.com',
};

const INITIAL = {
  epoch: 1,
  version: 11,
  top_events_versions: [11],
  rest_events_versions: [12, 13, 12],
  status: {},
};

/** A fake fetch that answers the version list, chunks and descriptions. */
function fakeFetch(options: {
  initial?: unknown;
  chunk?: unknown;
  descriptions?: unknown;
  statusFor?: (url: string) => number | undefined;
} = {}): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input.toString();
    calls.push(url);
    const forced = options.statusFor?.(url);
    if (forced !== undefined) {
      return new Response('nope', { status: forced });
    }
    const body = /\/(?:prematch|live)\/brand\/1234567890\/en\/0$/.test(url)
      ? options.initial ?? INITIAL
      : /\/api\/v4\/(?:prematch|live)\//.test(url)
        ? options.chunk ?? { events: {}, sports: { 1: { slug: 'soccer' } } }
        : options.descriptions ?? { 100: { id: '100' } };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const noSleep = async (): Promise<void> => undefined;

describe('browser-free BetBy reader', () => {
  it('reads the version list, then each chunk, then the descriptions', async () => {
    const { fetchImpl, calls } = fakeFetch();
    const result = await fetchBetbyBookHttp(endpoint, { fetchImpl, sleep: noSleep });

    expect(calls[0]).toBe('https://book.example/api/v4/prematch/brand/1234567890/en/0');
    // 11, 12, 13 - the duplicated 12 is fetched once.
    expect(calls.filter((u) => /\/en\/1[123]$/.test(u))).toHaveLength(3);
    expect(calls.at(-1)).toBe('https://book.example/api/v3/descriptions/brand/1234567890/markets/en');

    expect(result.versionsAvailable).toBe(3);
    expect(result.versionsRead).toBe(3);
    expect(result.partial).toBe(false);
    expect(result.notes).toEqual([]);
    expect(result.capture.brandId).toBe('1234567890');
    expect(result.capture.lang).toBe('en');
    expect(result.capture.prematchChunks).toHaveLength(3);
    expect(result.capture.descriptions).not.toBeNull();
    expect(result.capture.chunkCount).toBe(3);
    // Sports slugs from the chunks are absorbed for later resolution.
    expect(result.capture.sportSlugs['1']).toBe('soccer');
    // No cookies: these endpoints are public.
    expect(result.capture.liveChunks).toEqual([]);
  });

  it('sends the page origin and referer, and no session material', async () => {
    const seen: Array<Record<string, string>> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)));
      const url = typeof input === 'string' ? input : input.toString();
      return new Response(JSON.stringify(url.endsWith('/0') ? INITIAL : {}), { status: 200 });
    }) as unknown as typeof fetch;

    await fetchBetbyBookHttp(endpoint, { fetchImpl, sleep: noSleep });
    for (const headers of seen) {
      expect(headers.origin).toBe('https://riobet.com');
      expect(headers.referer).toBe('https://riobet.com/');
      expect(headers).not.toHaveProperty('cookie');
      expect(headers).not.toHaveProperty('authorization');
    }
  });

  it('caps the chunk list so a runaway version list cannot hammer a brand', async () => {
    const many = {
      top_events_versions: [1, 2, 3],
      rest_events_versions: [4, 5, 6, 7, 8, 9, 10],
    };
    const { fetchImpl, calls } = fakeFetch({ initial: many });
    const result = await fetchBetbyBookHttp(endpoint, { fetchImpl, sleep: noSleep, maxChunks: 4 });

    expect(result.versionsAvailable).toBe(10);
    expect(result.versionsRead).toBe(4);
    expect(result.partial).toBe(true);
    expect(result.notes.join(' ')).toContain('capped');
    expect(calls.filter((u) => /\/en\/(?!0$)\d+$/.test(u))).toHaveLength(4);
  });

  it('retries a transient failure once and keeps the chunk', async () => {
    let attempts = 0;
    const { fetchImpl } = fakeFetch({
      statusFor: (url) => {
        if (!/\/en\/12$/.test(url)) return undefined;
        attempts += 1;
        return attempts === 1 ? 503 : undefined;
      },
    });
    const result = await fetchBetbyBookHttp(endpoint, { fetchImpl, sleep: noSleep });

    expect(attempts).toBe(2);
    expect(result.versionsRead).toBe(3);
    expect(result.partial).toBe(false);
  });

  it('reports a chunk that never arrives instead of hiding it', async () => {
    const { fetchImpl } = fakeFetch({
      statusFor: (url) => (/\/en\/12$/.test(url) ? 404 : undefined),
    });
    const result = await fetchBetbyBookHttp(endpoint, { fetchImpl, sleep: noSleep });

    expect(result.versionsRead).toBe(2);
    expect(result.partial).toBe(true);
    expect(result.notes.join(' ')).toContain('chunk 12 did not answer');
  });

  it('skips chunk downloads when the live version list has not changed', async () => {
    const { fetchImpl, calls } = fakeFetch();
    const first = await fetchBetbyLiveHttp(endpoint, { fetchImpl, sleep: noSleep });
    expect(first.unchanged).toBe(false);
    expect(first.versions).toEqual([11, 12, 13]);

    const callsBefore = calls.length;
    const second = await fetchBetbyLiveHttp(endpoint, {
      fetchImpl,
      sleep: noSleep,
      knownVersions: new Set(first.versions),
    });
    expect(second.unchanged).toBe(true);
    expect(second.versionsRead).toBe(0);
    expect(calls.slice(callsBefore)).toEqual([
      'https://book.example/api/v4/live/brand/1234567890/en/0',
    ]);
    expect(second.notes.join(' ')).toContain('version list unchanged');
  });

  it('reports an unknown venue instead of pretending the book is empty', async () => {
    const result = await fetchBetbyBookHttp(undefined, { fetchImpl: fakeFetch().fetchImpl });
    expect(result.capture.prematchChunks).toEqual([]);
    expect(result.notes.join(' ')).toContain('no BetBy HTTP endpoint configured');
  });

  it('stops when the version list itself does not answer', async () => {
    const { fetchImpl } = fakeFetch({ statusFor: (url) => (url.endsWith('/en/0') ? 500 : undefined) });
    const result = await fetchBetbyBookHttp(endpoint, { fetchImpl, sleep: noSleep });
    expect(result.capture.prematchChunks).toEqual([]);
    expect(result.notes.join(' ')).toContain('version list did not answer');
  });

  it('reports an empty version list rather than a silent empty book', async () => {
    const { fetchImpl } = fakeFetch({ initial: { top_events_versions: [], rest_events_versions: [] } });
    const result = await fetchBetbyBookHttp(endpoint, { fetchImpl, sleep: noSleep });
    expect(result.notes.join(' ')).toContain('version list was empty');
    expect(result.capture.descriptions).not.toBeNull();
  });

  it('follows the delta chain each chunk advertises', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push(url);
      if (url.endsWith('/en/0')) {
        return new Response(JSON.stringify({ top_events_versions: [11], rest_events_versions: [] }), { status: 200 });
      }
      if (url.endsWith('/en/11')) {
        return new Response(JSON.stringify({ version: 22, events: {} }), { status: 200 });
      }
      if (url.endsWith('/en/22')) {
        return new Response(JSON.stringify({ version: 33, events: {} }), { status: 200 });
      }
      if (url.endsWith('/en/33')) {
        return new Response(JSON.stringify({ version: 33, events: {} }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await fetchBetbyBookHttp(endpoint, { fetchImpl, sleep: noSleep, deltaHops: 3 });
    expect(calls).toContain('https://book.example/api/v4/prematch/brand/1234567890/en/22');
    expect(calls).toContain('https://book.example/api/v4/prematch/brand/1234567890/en/33');
    expect(result.capture.prematchChunks).toHaveLength(3); // 11 + two deltas (33 repeats, loop stops)
    expect(result.notes.join(' ')).toContain('2 delta hop(s)');
  });

  it('reads the in-play stream from the /live/ path and keeps it separate', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push(url);
      return new Response(JSON.stringify({ top_events_versions: [5], rest_events_versions: [], events: {} }), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await fetchBetbyLiveHttp(endpoint, {
      fetchImpl,
      sleep: noSleep,
      deltaHops: 0,
      descriptions: { 100: { id: '100' } },
    });

    expect(calls.every((url) => url.includes('/api/v4/live/'))).toBe(true);
    expect(result.capture.liveChunks).toHaveLength(1);
    expect(result.capture.prematchChunks).toEqual([]);
    // The caller-supplied descriptions are reused instead of downloaded again.
    expect(result.capture.descriptions).toEqual({ 100: { id: '100' } });
  });
});
