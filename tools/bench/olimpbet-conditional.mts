/**
 * Olimpbet conditional GET: If-Modified-Since on the esports line endpoint.
 *
 * First request obtains Last-Modified and the payload; the second repeats the
 * same URL with If-Modified-Since. 304 means no body at all.
 *
 * Run:
 *   npx tsx tools/bench/olimpbet-conditional.mts
 */
import { loadLocalProxies, nowIso, printResult, round, timedFetch } from './lib.mts';

loadLocalProxies();

const API = 'https://www.olimp.bet';
const URL =
  `${API}/api/v4/0/line/sports-with-competitions-with-events?vids%5B%5D=112%3A`;
const HEADERS = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  origin: API,
  referer: `${API}/`,
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
};

const results: Record<string, unknown> = {
  testedAt: nowIso(),
  url: URL,
  method: 'GET -> Last-Modified -> GET with If-Modified-Since',
};

try {
  const first = await timedFetch(URL, { headers: HEADERS, signal: AbortSignal.timeout(60_000) }, 'olimpbet');
  const firstJson = first.text ? (JSON.parse(first.text) as unknown) : null;
  let events = 0;
  if (Array.isArray(firstJson)) {
    for (const item of firstJson as Array<Record<string, unknown>>) {
      const payload = item.payload as Record<string, unknown> | undefined;
      const competitions = payload?.competitionsWithEvents;
      if (Array.isArray(competitions)) {
        for (const competition of competitions as Array<Record<string, unknown>>) {
          if (Array.isArray(competition.events)) events += competition.events.length;
        }
      }
    }
  }
  results.first = {
    status: first.status,
    ttfbMs: first.ttfbMs,
    totalMs: first.totalMs,
    bytes: first.bytes,
    contentEncoding: first.contentEncoding,
    headers: first.headers,
    sportGroups: Array.isArray(firstJson) ? firstJson.length : null,
    events,
  };

  const lastModified = first.headers['last-modified'];
  if (!lastModified) {
    results.second = { error: 'no Last-Modified header; If-Modified-Since cannot be applied' };
  } else {
    const started = Date.now();
    const second = await timedFetch(
      URL,
      {
        headers: { ...HEADERS, 'if-modified-since': lastModified },
        signal: AbortSignal.timeout(60_000),
      },
      'olimpbet',
    );
    const wallMs = Date.now() - started;
    results.second = {
      status: second.status,
      ttfbMs: second.ttfbMs,
      totalMs: second.totalMs,
      bytes: second.bytes,
      wallMs,
      contentEncoding: second.contentEncoding,
      contentLength: second.contentLength,
      headers: second.headers,
      bodyEmpty: second.text.length === 0,
      notModified: second.status === 304,
    };
    results.comparison = {
      firstBytes: first.bytes,
      secondBytes: second.bytes,
      bytesSaved: first.bytes - second.bytes,
      firstMs: first.totalMs,
      secondMs: second.totalMs,
      status: second.status,
    };
  }
} catch (error) {
  results.error = error instanceof Error ? error.stack ?? error.message : String(error);
}

printResult('olimpbet-conditional', results);
