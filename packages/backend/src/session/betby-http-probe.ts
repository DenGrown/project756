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
import type { SourceId } from '../domain/types.js';

const venue = (process.argv[2] ?? 'riobet') as VenueKey;
const withBrowser = process.argv.includes('--browser');

const started = Date.now();
const result = await fetchBetbyBookHttp(BETBY_ENDPOINTS[venue]);
const httpMs = Date.now() - started;
const httpQuotes = captureToQuotes(result.capture, {
  sourceId: venue as SourceId,
  currency: 'USD',
  commissionRate: 0,
});

const events = new Set(httpQuotes.map((q) => q.externalEventId));
const sports = new Map<string, number>();
for (const quote of httpQuotes) {
  const sport = String(quote.metadata?.sport ?? '?');
  sports.set(sport, (sports.get(sport) ?? 0) + 1);
}

console.log(`venue=${venue} HTTP: quotes=${httpQuotes.length} events=${events.size} in ${httpMs}ms`);
console.log(`  chunks=${result.versionsRead}/${result.versionsAvailable} partial=${result.partial} bytes=${result.capture.bytes}`);
console.log(`  notes: ${result.notes.length ? result.notes.join('; ') : 'none'}`);
console.log(`  sports: ${JSON.stringify([...sports.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8))}`);
console.log(`  sample: ${JSON.stringify(httpQuotes.slice(0, 3).map((q) => ({
  t: q.rawEventTitle, o: q.rawOutcomeLabel, v: q.rawValue, s: q.metadata?.sport, m: q.metadata?.betbyMarketId,
})))}`);

if (withBrowser) {
  const browserStarted = Date.now();
  const browserQuotes = await scrapeVenue(venue, venue as SourceId, { settleMs: 15_000 });
  const browserMs = Date.now() - browserStarted;
  const browserEvents = new Set(browserQuotes.map((q) => q.externalEventId));
  console.log(`\nvenue=${venue} BROWSER: quotes=${browserQuotes.length} events=${browserEvents.size} in ${browserMs}ms`);

  const key = (q: (typeof httpQuotes)[number]): string =>
    `${q.externalEventId}|${q.externalOutcomeId}`;
  const httpKeys = new Set(httpQuotes.map(key));
  const browserKeys = new Set(browserQuotes.map(key));
  const missing = [...browserKeys].filter((k) => !httpKeys.has(k));
  const added = [...httpKeys].filter((k) => !browserKeys.has(k));
  console.log(`  same quotes: ${[...browserKeys].filter((k) => httpKeys.has(k)).length}`);
  console.log(`  only in browser: ${missing.length}`);
  console.log(`  only over HTTP: ${added.length}`);
  for (const sample of missing.slice(0, 5)) console.log(`     - ${sample.slice(0, 110)}`);
  console.log(`  speed: HTTP ${httpMs}ms vs browser ${browserMs}ms`);
}

process.exit(0);
