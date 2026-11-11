/**
 * Polymarket Gamma: full esports catalogue vs date-filtered catalogue.
 *
 * Full = the 5 pages the prematch adapter currently reads for tag 64.
 * Filtered = one page with start_date_min/start_date_max (official Gamma
 * parameters), plus an immediate repeat to expose the CDN cache headers.
 *
 * Run:
 *   npx tsx tools/bench/polymarket-gamma.mts
 */
import { loadLocalProxies, nowIso, printResult, round, timedFetch } from './lib.mts';

loadLocalProxies();

const GAMMA = 'https://gamma-api.polymarket.com';
const TAG_ID = 64;
const HEADERS = {
  accept: 'application/json',
  'user-agent': 'Project756/0.1 (+analytics screener)',
};

function eventCount(json: unknown): number | null {
  return Array.isArray(json) ? json.length : null;
}

async function get(path: string) {
  const response = await timedFetch(`${GAMMA}${path}`, { headers: HEADERS, signal: AbortSignal.timeout(60_000) }, 'polymarket');
  const parseStarted = Date.now();
  let json: unknown = null;
  try {
    json = response.text ? JSON.parse(response.text) : null;
  } catch {
    json = null;
  }
  const parseMs = Date.now() - parseStarted;
  const { text, ...meta } = response;
  return { ...meta, json, parseMs, events: eventCount(json) };
}

const results: Record<string, unknown> = {
  testedAt: nowIso(),
  method: 'full tag_id=64 pages vs start_date_min/max filter; immediate repeat for cache headers',
};

try {
  const fullPages: unknown[] = [];
  const fullStarted = Date.now();
  for (let page = 0; page < 5; page += 1) {
    const response = await get(
      `/events?closed=false&tag_id=${TAG_ID}&order=startDate&ascending=false&limit=100&offset=${page * 100}`,
    );
    fullPages.push({
      page,
      status: response.status,
      ttfbMs: response.ttfbMs,
      totalMs: response.totalMs,
      bytes: response.bytes,
      contentEncoding: response.contentEncoding,
      events: response.events,
      parseMs: response.parseMs,
      headers: response.headers,
    });
  }
  const fullWallMs = Date.now() - fullStarted;
  const fullBytes = fullPages.reduce((sum, page) => sum + (page as { bytes: number }).bytes, 0);
  const fullEvents = fullPages.reduce((sum, page) => sum + ((page as { events: number | null }).events ?? 0), 0);

  const now = Date.now();
  const windows = [
    { label: 'minus12h_plus48h', from: now - 12 * 3_600_000, to: now + 48 * 3_600_000 },
    { label: 'minus24h_plus72h', from: now - 24 * 3_600_000, to: now + 72 * 3_600_000 },
  ];
  const filtered: Record<string, unknown> = {};
  for (const window of windows) {
    const path =
      `/events?closed=false&tag_id=${TAG_ID}` +
      `&start_date_min=${encodeURIComponent(new Date(window.from).toISOString())}` +
      `&start_date_max=${encodeURIComponent(new Date(window.to).toISOString())}` +
      '&order=startDate&ascending=false&limit=100&offset=0';
    const response = await get(path);
    filtered[window.label] = {
      path,
      status: response.status,
      ttfbMs: response.ttfbMs,
      totalMs: response.totalMs,
      bytes: response.bytes,
      contentEncoding: response.contentEncoding,
      events: response.events,
      parseMs: response.parseMs,
      headers: response.headers,
    };
  }

  // Immediate repeat of the wider filter: a HIT/Age here documents CDN reuse.
  const wider = filtered.minus24h_plus72h as { path: string };
  const repeat = await get(wider.path);
  const cacheRepeat = {
    status: repeat.status,
    ttfbMs: repeat.ttfbMs,
    totalMs: repeat.totalMs,
    bytes: repeat.bytes,
    events: repeat.events,
    headers: repeat.headers,
  };

  results.full = {
    pages: fullPages,
    totalBytes: fullBytes,
    totalEvents: fullEvents,
    wallMs: fullWallMs,
    pagesCount: fullPages.length,
  };
  results.filtered = filtered;
  results.cacheRepeat = cacheRepeat;
  results.comparison = {
    fullBytes,
    fullWallMs,
    fullEvents,
    minus12h: (filtered.minus12h_plus48h as { bytes: number; totalMs: number; events: number | null }),
    minus24h: (filtered.minus24h_plus72h as { bytes: number; totalMs: number; events: number | null }),
    bytesRatio24h: round(
      fullBytes / Math.max(1, (filtered.minus24h_plus72h as { bytes: number }).bytes),
      1,
    ),
  };
} catch (error) {
  results.error = error instanceof Error ? error.stack ?? error.message : String(error);
}

printResult('polymarket-gamma', results);
