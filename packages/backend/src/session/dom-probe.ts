/**
 * Diagnostic: read odds out of the hydrated sportsbook DOM.
 * Run: npx tsx src/session/dom-probe.ts riobet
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
  viewport: { width: 1536, height: 1200 },
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  locale: profile.locale,
});
const page = await ctx.newPage();
await page.goto(profile.sportUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
await page.waitForTimeout(15_000);

for (const frame of page.frames()) {
  if (frame === page.mainFrame()) continue;
  let info: unknown;
  try {
    info = await frame.evaluate(() => {
      const text = document.body?.innerText ?? '';
      const decimals = text.match(/\b\d+[.,]\d{2}\b/g) ?? [];
      // Digits that look like decimal odds (1.01 .. 999.00)
      const odds = decimals
        .map((d) => Number(d.replace(',', '.')))
        .filter((n) => n >= 1.01 && n <= 500);
      // Elements that hold an odd value directly
      const oddEls = [...document.querySelectorAll('*')].filter(
        (el) =>
          el.children.length === 0 &&
          /^\d+[.,]\d{2}$/.test((el.textContent ?? '').trim()),
      );
      const sampleEls = oddEls.slice(0, 40).map((el) => ({
        text: el.textContent?.trim(),
        cls: (el.className || '').toString().slice(0, 60),
      }));
      return {
        bodyLen: text.length,
        decimalCount: decimals.length,
        oddsLikeCount: odds.length,
        firstOdds: odds.slice(0, 20),
        oddElementCount: oddEls.length,
        sampleElements: sampleEls,
        textHead: text.slice(0, 400),
      };
    });
  } catch (err) {
    info = { error: err instanceof Error ? err.message : String(err) };
  }
  console.log(`\n=== frame: ${frame.url().slice(0, 100)}`);
  console.log(JSON.stringify(info, null, 1));
}

await browser.close();