/**
 * Probe: open a venue's sportsbook in a real Chromium, let the sports engine
 * hydrate, and report what is actually parseable.
 *
 * Diagnostic only. Run: npx tsx src/session/probe.ts riobet
 */
import { chromium } from 'playwright';
import type { VenueKey } from './venues.js';

const VENUES: Record<string, VenueKey> = { riobet: 'riobet', duel: 'duel', bcgame: 'bcgame', roobet: 'roobet', gamdom: 'gamdom' };

const key = (process.argv[2] ?? 'riobet') as VenueKey;
const url = process.argv[3];

const { VENUE_PROFILES } = await import('./venues.js');
const profile = VENUE_PROFILES[key];

const browser = await chromium.launch({
  headless: true,
  args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
});

const ctx = await browser.newContext({
  viewport: { width: 1536, height: 1000 },
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  locale: profile.locale,
  timezoneId: 'Europe/Berlin',
});

const page = await ctx.newPage();

const xhr: string[] = [];
page.on('request', (r) => {
  const u = r.url();
  if (/api|sport|odds|prematch|betby|live/i.test(u) && !/google|intercom|analytics|sentry|cdn/i.test(u)) {
    xhr.push(`${r.method()} ${u.slice(0, 170)}`);
  }
});
const ws: string[] = [];
page.on('websocket', (w) => ws.push(w.url().slice(0, 150)));

console.log(`opening ${url ?? profile.sportUrl}`);
try {
  await page.goto(url ?? profile.sportUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
} catch (err) {
  console.log('goto failed:', err instanceof Error ? err.message : err);
}

// Give the sports engine time to hydrate.
await page.waitForTimeout(12_000);

const frames = page.frames().map((f) => f.url().slice(0, 140));
const title = await page.title();

console.log('\n--- title:', title);
console.log('--- frames:');
for (const f of frames) console.log('   ', f);

console.log('\n--- websockets:');
for (const w of ws) console.log('   ', w);

console.log('\n--- candidate xhr (first 25):');
for (const u of [...new Set(xhr)].slice(0, 25)) console.log('   ', u);

// Look inside every frame for odds-shaped text.
console.log('\n--- frame text scan:');
for (const frame of page.frames()) {
  let text = '';
  try {
    text = await frame.evaluate(() => document.body?.innerText ?? '');
  } catch {
    continue;
  }
  if (!text) continue;
  const decimals = text.match(/\b\d[.,]\d{2}\b/g) ?? [];
  console.log(`   [${frame.url().slice(0, 80)}] len=${text.length} decimals=${decimals.length} sample=${decimals.slice(0, 12).join(' ')}`);
}

await browser.close();