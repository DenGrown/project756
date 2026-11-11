/**
 * Diagnostic: capture every request the sports provider makes, with response
 * bodies, so the real odds endpoint can be identified.
 *
 * Run: npx tsx src/session/discover.ts riobet
 */
import { chromium } from 'playwright';
import { VENUE_PROFILES, type VenueKey } from './venues.js';

const key = (process.argv[2] ?? 'riobet') as VenueKey;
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
});
const page = await ctx.newPage();

const seen = new Map<string, { status: number; len: number; head: string }>();

page.on('response', async (res) => {
  const url = res.url();
  if (!/sprt|sport|odds|prematch|betby/i.test(url)) return;
  if (/google|analytics|intercom|yandex|cdn/i.test(url)) return;
  if (seen.has(url)) return;

  let len = 0;
  let head = '';
  try {
    const body = await res.text();
    len = body.length;
    head = body.slice(0, 600);
  } catch {
    head = '(unreadable)';
  }
  seen.set(url, { status: res.status(), len, head });
});

await page.goto(profile.sportUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
await page.waitForTimeout(15_000);

// Nudge lazy-loaded market lists.
await page.mouse.wheel(0, 3000);
await page.waitForTimeout(4000);

console.log('=== captured endpoints ===');
for (const [url, info] of seen) {
  console.log(`\n[${info.status}] ${url.slice(0, 190)}  (${info.len}b)`);
  console.log(`   ${info.head.replace(/\s+/g, ' ').slice(0, 500)}`);
}

await browser.close();