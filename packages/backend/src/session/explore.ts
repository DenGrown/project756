/**
 * Walk a venue's sportsbook down into an actual league and report the market
 * markup, so the extractor can be written against the real DOM.
 *
 * Run: npx tsx src/session/explore.ts bcgame
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { VENUE_PROFILES, type VenueKey } from './venues.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const venue = (process.argv[2] ?? 'bcgame') as VenueKey;
const profile = VENUE_PROFILES[venue];
mkdirSync('./data/profiles', { recursive: true });

const ctx = await chromium.launchPersistentContext(resolve('./data/profiles', venue), {
  headless: false,
  viewport: { width: 1536, height: 1200 },
  userAgent: UA,
  locale: profile.locale,
  args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
});

const page = ctx.pages()[0] ?? (await ctx.newPage());
await page.goto(profile.sportUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
await page.waitForTimeout(15_000);

async function report(tag: string): Promise<void> {
  const s = await page
    .evaluate(() => {
      const text = document.body?.innerText ?? '';
      const dec = text.match(/\b\d+[.,]\d{2}\b/g) ?? [];
      const odds = dec.map((d) => Number(d.replace(',', '.'))).filter((n) => n >= 1.01 && n <= 300);
      const cells = [...document.querySelectorAll('*')].filter(
        (el) => el.children.length === 0 && /^\d+[.,]\d{2}$/.test((el.textContent ?? '').trim()),
      );
      return {
        title: document.title.slice(0, 60),
        len: text.length,
        oddsCount: odds.length,
        odds: odds.slice(0, 12),
        cells: cells.length,
        cellSample: cells.slice(0, 8).map((el) => ({
          v: el.textContent?.trim(),
          cls: (el.className || '').toString().slice(0, 45),
          p: (el.parentElement?.className || '').toString().slice(0, 45),
        })),
        frames: document.querySelectorAll('iframe').length,
        head: text.slice(0, 220).replace(/\n+/g, ' | '),
      };
    })
    .catch((e) => ({ error: e.message.slice(0, 60) }));
  console.log(`\n### ${tag}`);
  console.log(JSON.stringify(s, null, 1).slice(0, 1800));
}

await report('after load');

// Click into a sport, then a league, following what is actually on screen.
const clicks: string[][] = [
  ['Футбол', 'Soccer'],
  ['Прематч', 'Pre-match'],
  ['Football', 'Soccer'],
  ['Все', 'All'],
];

for (const group of clicks) {
  for (const label of group) {
    const el = page.getByText(label, { exact: false }).first();
    const n = await el.count().catch(() => 0);
    if (n > 0) {
      await el.click({ timeout: 3000 }).catch(() => undefined);
      await page.waitForTimeout(4000);
      await report(`clicked "${label}"`);
    }
  }
}

await page.waitForTimeout(5000);
await report('final');

await ctx.close();