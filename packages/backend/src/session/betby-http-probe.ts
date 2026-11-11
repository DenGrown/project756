/**
 * Acceptance check for the browser-free BetBy reader.
 *
 * Reads the whole book over HTTP and compares what it produces with what the
 * browser path produces for the same venue: the business requirement is the
 * SAME quotes, only without Chromium.
 *
 * Run: npx tsx src/session/betby-http-probe.ts riobet [--browser]
 */
import { BETBY_ENDPOINTS } from './betby-http.js';
import { fetchBetbyBookHttp } from './betby-http.js';
import { captureToQuotes } from './betby-collect.js';
import { scrapeVenue } from './browser.js';
import type { VenueKey } from './venues.js';
import type { RawQuote, SourceId } from '../domain/types.js';

const venue = (process.argv[2] ?? 'riobet') as VenueKey;
const withBrowser = process.argv.includes('--browser');
const browserFirst = process.argv.includes('--browser-first');

/** Read the book over HTTP and report what it produced. */
async function readHttp(): Promise<{ quotes: RawQuote[]; ms: number; summary: string }> {
  const started = Date.now();
  const result = await fetchBetbyBookHttp(BETBY_ENDPOINTS[venue]);
  const ms = Date.now() - started;
  const quotes = captureToQuotes(result.capture, {
    sourceId: venue as SourceId,
    currency: 'USD',
    commissionRate: 0,
  });
  return {
    quotes,
    ms,
    summary:
      `quotes=${quotes.length} events=${new Set(quotes.map((q) => q.externalEventId)).size} in ${ms}ms ` +
      `chunks=${result.versionsRead}/${result.versionsAvailable} partial=${result.partial}`,
  };
}

/** Read the book through the browser path. */
async function readBrowser(): Promise<{ quotes: RawQuote[]; ms: number; summary: string }> {
  const started = Date.now();
  const quotes = await scrapeVenue(venue, venue as SourceId, { settleMs: 15_000 });
  const ms = Date.now() - started;
  return {
    quotes,
    ms,
    summary: `quotes=${quotes.length} events=${new Set(quotes.map((q) => q.externalEventId)).size} in ${ms}ms`,
  };
}

function compare(
  labelA: string,
  a: { quotes: RawQuote[] },
  labelB: string,
  b: { quotes: RawQuote[] },
): void {
  const key = (q: RawQuote): string => `${q.externalEventId}|${q.externalOutcomeId}`;
  const keysA = new Set(a.quotes.map(key));
  const keysB = new Set(b.quotes.map(key));
  const shared = [...keysB].filter((k) => keysA.has(k)).length;
  console.log(
    `\ncompare ${labelA} vs ${labelB}: shared=${shared} ` +
      `only-in-${labelA}=${[...keysA].filter((k) => !keysB.has(k)).length} ` +
      `only-in-${labelB}=${[...keysB].filter((k) => !keysA.has(k)).length}`,
  );
}

if (browserFirst) {
  const browser = await readBrowser();
  console.log(`venue=${venue} BROWSER (first): ${browser.summary}`);
  const http = await readHttp();
  console.log(`venue=${venue} HTTP (second):  ${http.summary}`);
  compare('browser', browser, 'http', http);
  const key = (q: RawQuote): string => `${q.externalEventId}|${q.externalOutcomeId}`;
  const httpKeys = new Set(http.quotes.map(key));
  const onlyBrowser = browser.quotes.filter((q) => !httpKeys.has(key(q))).slice(0, 8);
  console.log(`  examples only in browser: ${JSON.stringify(onlyBrowser.map((q) => key(q).slice(0, 80)))}`);
} else {
  const http = await readHttp();
  console.log(`venue=${venue} HTTP: ${http.summary}`);
  const sports = new Map<string, number>();
  for (const quote of http.quotes) {
    const sport = String(quote.metadata?.sport ?? '?');
    sports.set(sport, (sports.get(sport) ?? 0) + 1);
  }
  console.log(`  sports: ${JSON.stringify([...sports.entries()].sort((x, y) => y[1] - x[1]).slice(0, 8))}`);
  console.log(`  sample: ${JSON.stringify(http.quotes.slice(0, 3).map((q) => ({
    t: q.rawEventTitle, o: q.rawOutcomeLabel, v: q.rawValue, s: q.metadata?.sport, m: q.metadata?.betbyMarketId,
  })))}`);

  if (withBrowser) {
    const browser = await readBrowser();
    console.log(`venue=${venue} BROWSER (second): ${browser.summary}`);
    compare('http', http, 'browser', browser);
    const key = (q: RawQuote): string => `${q.externalEventId}|${q.externalOutcomeId}`;
    const httpKeys = new Set(http.quotes.map(key));
    const onlyBrowser = browser.quotes.filter((q) => !httpKeys.has(key(q))).slice(0, 8);
    console.log(`  examples only in browser: ${JSON.stringify(onlyBrowser.map((q) => key(q).slice(0, 80)))}`);
  }
}

process.exit(0);
