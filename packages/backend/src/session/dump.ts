/**
 * Dump the main document of a venue so its market markup can be inspected.
 * Run: npx tsx src/session/dump.ts roobet
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { VENUE_PROFILES, type VenueKey } from './venues.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const venue = (process.argv[2] ?? 'roobet') as VenueKey;
const profile = VENUE_PROFILES[venue];
const out = resolve(`./data/dump-${venue}.html`);

const dir = resolve('./data/profiles');
mkdirSync(dir, { recursive: true });

const ctx = await chromium.launchPersistentContext(resolve(dir, venue), {
  headless: true,
  viewport: { width: 1536, height: 1400 },
  userAgent: UA,
  locale: profile.locale,
  args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
});

const page = ctx.pages()[0] ?? (await ctx.newPage());
await page.goto(profile.sportUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
await page.waitForTimeout(20_000);

// Try clicking likely "prematch" tabs, then scroll to trigger lazy load.
for (const label of ['Прематч', 'Pre-match', 'Спорт', 'Sports', 'All']) {
  const el = page.getByText(label, { exact: false }).first();
  if ((await el.count()) > 0) {
    await el.click({ timeout: 2500 }).catch(() => undefined);
    await page.waitForTimeout(3000);
  }
}
await page.mouse.wheel(0, 2500);
await page.waitForTimeout(4000);

const stats = await page.evaluate(() => {
  const text = document.body?.innerText ?? '';
  const decimals = text.match(/\b\d+[.,]\d{2}\b/g) ?? [];
  const oddsish = decimals
    .map((d) => Number(d.replace(',', '.')))
    .filter((n) => n >= 1.01 && n <= 500);

  // Elements that look like odds cells
  const cells = [...document.querySelectorAll('*')].filter(
    (el) =>
      el.children.length === 0 &&
      /^\d+[.,]\d{2}$/.test((el.textContent ?? '').trim()),
  );
  const cellInfo = cells.slice(0, 25).map((el) => {
    const r = el.getBoundingClientRect();
    return {
      v: el.textContent?.trim(),
      cls: (el.className || '').toString().slice(0, 50),
      parentCls: (el.parentElement?.className || '').toString().slice(0, 50),
      x: Math.round(r.x),
      y: Math.round(r.y),
    };
  });

  // Elements that look like team names
  const teams = [...document.querySelectorAll('*')]
    .filter((el) => {
      if (el.children.length !== 0) return false;
      const t = (el.textContent ?? '').trim();
      return t.length > 2 && t.length < 40 && /\p{L}/u.test(t) && !/^\d/.test(t);
    })
    .slice(0, 25)
    .map((el) => ({ t: el.textContent?.trim(), cls: (el.className || '').toString().slice(0, 45) }));

  return {
    textLen: text.length,
    decimals: decimals.length,
    oddsish: oddsish.length,
    sampleOdds: oddsish.slice(0, 15),
    cells: cellInfo,
    teams,
    textHead: text.slice(0, 700).replace(/\n+/g, ' | '),
  };
});

const html = await page.content();
mkdirSync('./data', { recursive: true });
const { writeFileSync } = await import('node:fs');
writeFileSync(out, html);

console.log(`url: ${page.url()}`);
console.log(`html saved: ${out} (${html.length}b)`);
console.log(JSON.stringify(stats, null, 1).slice(0, 3000));

await ctx.close();