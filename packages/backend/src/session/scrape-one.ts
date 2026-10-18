/**
 * Run the real scrape path for one venue and report what came back.
 *
 * Run: npx tsx src/session/scrape-one.ts riobet
 */
import type { SourceId } from '../domain/types.js';
import { closeAll, scrapeVenue } from './browser.js';
import type { VenueKey } from './venues.js';

const venue = (process.argv[2] ?? 'riobet') as VenueKey;
const source = (process.argv[3] ?? venue) as SourceId;

const t0 = Date.now();
const quotes = await scrapeVenue(venue, source, {
  settleMs: Number(process.env.SETTLE_MS ?? 25_000),
});
const seconds = ((Date.now() - t0) / 1000).toFixed(1);

const events = new Set(quotes.map((q) => q.externalEventId));
const sports = new Map<string, number>();
const markets = new Map<string, number>();
for (const q of quotes) {
  const s = String(q.metadata?.sport ?? '?');
  sports.set(s, (sports.get(s) ?? 0) + 1);
  const m = String(q.metadata?.betbyMarketId ?? '?');
  markets.set(m, (markets.get(m) ?? 0) + 1);
}

console.log(`\nvenue=${venue} source=${source} quotes=${quotes.length} events=${events.size} in ${seconds}s`);
console.log('outcome sets:', JSON.stringify(quotes.reduce<Record<string, number>>((a, q) => {
  const k = Array.isArray(q.metadata?.outcomes) ? (q.metadata.outcomes as string[]).join('/') : '?';
  a[k] = (a[k] ?? 0) + 1;
  return a;
}, {})));
console.log('market ids:', JSON.stringify([...markets.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)));
console.log('top sports:', JSON.stringify([...sports.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)));
console.log(
  'sample:',
  JSON.stringify(
    quotes.slice(0, 4).map((q) => ({
      t: q.rawEventTitle,
      o: q.rawOutcomeLabel,
      v: q.rawValue,
      s: q.metadata?.sport,
      mkt: q.metadata?.betbyMarketId,
      outs: q.metadata?.outcomes,
    })),
    null,
    1,
  ),
);

await closeAll();
process.exit(0);
