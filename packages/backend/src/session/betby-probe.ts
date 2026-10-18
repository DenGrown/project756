/**
 * Live probe: open a venue in the browser session, collect the BetBy engine
 * payloads the page loads, parse them into quotes and report.
 *
 * Run: npx tsx src/session/betby-probe.ts riobet
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SourceId } from '../domain/types.js';
import { VENUE_PROFILES, type VenueKey } from './venues.js';
import { BetbyCollector, captureToQuotes } from './betby-collect.js';

const venue = (process.argv[2] ?? 'riobet') as VenueKey;
const profile = VENUE_PROFILES[venue];
const dir = resolve(process.env.SCRAPE_PROFILE_DIR ?? './data/profiles', `${venue}-${profile.language}`);
mkdirSync(dir, { recursive: true });

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const ctx = await chromium.launchPersistentContext(dir, {
  headless: process.env.SCRAPE_HEADED === 'false',
  viewport: { width: 1536, height: 1200 },
  userAgent: UA,
  locale: profile.locale,
  args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
});

const page = ctx.pages()[0] ?? (await ctx.newPage());
const collector = new BetbyCollector(page);
collector.attach();

let respTotal = 0;
const respSample: string[] = [];
page.on('response', (r) => {
  respTotal += 1;
  const u = r.url();
  if (/api\/v[34]|sprt|odds|prematch/i.test(u) && respSample.length < 25) {
    respSample.push(`${r.status()} ${u.slice(0, 130)}`);
  }
});

await page
  .goto(profile.sportUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  .catch((e: Error) => console.log('goto:', e.message.slice(0, 140)));

await page.waitForTimeout(Number(process.env.SETTLE_MS ?? 25_000));

// Nudge the engine a little, as a visitor would.
for (const label of ['Футбол', 'Soccer', 'Прематч', 'Pre-match']) {
  const el = page.getByText(label, { exact: false }).first();
  if ((await el.count().catch(() => 0)) > 0) {
    await el.click({ timeout: 2500 }).catch(() => undefined);
    await page.waitForTimeout(3000);
  }
}
await page.mouse.wheel(0, 2500).catch(() => undefined);
await page.waitForTimeout(5000);

collector.detach();
await collector.drain();

console.log('\n=== page ===');
console.log('url  :', page.url());
console.log('title:', await page.title().catch(() => ''));
console.log('text :', (await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 400)).catch(() => '')));
console.log('responses total:', respTotal);
console.log('resp sample:');
for (const s of respSample) console.log('  ', s);

const c = collector.capture;
const quotes = captureToQuotes(c, {
  sourceId: venue as SourceId,
  currency: 'USD',
  commissionRate: 0,
});

console.log('\n=== capture ===');
console.log(
  JSON.stringify({
    brandId: c.brandId,
    lang: c.lang,
    chunks: c.chunkCount,
    bytes: c.bytes,
    hasDescriptions: !!c.descriptions,
    sports: Object.keys(c.sportSlugs).length,
    prematchChunks: c.prematchChunks.length,
    liveChunks: 0, // live endpoints are ignored by the prematch collector
  }),
);

// Group quotes per event to show whole match-winner markets.
const byEvent = new Map<string, Array<{ role: string; odds: number | string; sport: unknown }>>();
for (const q of quotes) {
  const list = byEvent.get(q.externalEventId) ?? [];
  list.push({ role: q.rawOutcomeLabel, odds: q.rawValue, sport: q.metadata?.sport });
  byEvent.set(q.externalEventId, list);
}

console.log(`\n=== quotes: ${quotes.length} across ${byEvent.size} events ===`);
let shown = 0;
for (const [id, legs] of byEvent) {
  if (shown >= 8) break;
  const title = quotes.find((q) => q.externalEventId === id)?.rawEventTitle;
  const sum = legs
    .map((l) => (typeof l.odds === 'number' ? 1 / l.odds : NaN))
    .reduce((a, b) => a + b, 0);
  console.log(
    `  [${legs[0]?.sport}] ${title} :: ${legs.map((l) => `${l.role}=${l.odds}`).join('  ')}  (S=${sum.toFixed(4)})`,
  );
  shown += 1;
}

console.log('\n=== first raw quote ===');
console.log(JSON.stringify(quotes[0], null, 1));

await ctx.close();
