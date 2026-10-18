/**
 * Per-venue diagnosis of the browser-session scraper.
 *
 * Reports exactly where each venue fails: navigation, challenge gate, engine
 * hydration, or DOM shape.
 *
 * Run: npx tsx src/session/doctor.ts [venue ...]
 */
import { chromium, type BrowserContext } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { VENUE_PROFILES, type VenueKey } from './venues.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const ALL: VenueKey[] = ['riobet', 'duel', 'bcgame', 'roobet', 'gamdom'];
const args = process.argv.slice(2) as VenueKey[];
const targets = args.length ? args.filter((a) => ALL.includes(a)) : ALL;

const dir = resolve('./data/profiles');
mkdirSync(dir, { recursive: true });

async function inspect(venue: VenueKey): Promise<void> {
  const profile = VENUE_PROFILES[venue];
  console.log(`\n================ ${profile.displayName} (${venue})`);
  console.log(`url: ${profile.sportUrl}`);

  let ctx: BrowserContext | null = null;
  try {
    ctx = await chromium.launchPersistentContext(resolve(dir, venue), {
      headless: true,
      viewport: { width: 1536, height: 1200 },
      userAgent: UA,
      locale: profile.locale,
      args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
    });

    const page = ctx.pages()[0] ?? (await ctx.newPage());
    const status = await page.goto(profile.sportUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 45_000,
    });
    console.log(`  status: ${status?.status() ?? 'n/a'}  finalUrl: ${page.url().slice(0, 100)}`);

    await page.waitForTimeout(18_000);

    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      const probe = await frame
        .evaluate(() => {
          const text = document.body?.innerText ?? '';
          const dec = text.match(/\b\d+[.,]\d{2}\b/g) ?? [];
          const gate = document.querySelector(
            'iframe[src*="recaptcha"], .g-recaptcha, #challenge-form, .cf-turnstile',
          );
          const iframes = document.querySelectorAll('iframe').length;
          const scripts = document.querySelectorAll('script').length;
          return {
            len: text.length,
            decimals: dec.length,
            sample: dec.slice(0, 8),
            gate: gate ? (gate.getAttribute('src') || 'inline').slice(0, 50) : null,
            iframes,
            scripts,
            head: text.slice(0, 160).replace(/\s+/g, ' '),
          };
        })
        .catch((e) => ({ error: e instanceof Error ? e.message.slice(0, 60) : 'x' }));

      console.log(
        `  frame[${frame.url().slice(0, 70)}] -> ${JSON.stringify(probe).slice(0, 400)}`,
      );
    }

    const main = await page
      .evaluate(() => {
        const text = document.body?.innerText ?? '';
        return {
          len: text.length,
          gate: !!document.querySelector('iframe[src*="recaptcha"], .g-recaptcha'),
          recaptchaText: /recaptcha|капча|verify/i.test(text),
          iframes: document.querySelectorAll('iframe').length,
          bodyClass: document.body?.className?.slice(0, 80) ?? '',
        };
      })
      .catch(() => ({}));
    console.log(`  main -> ${JSON.stringify(main).slice(0, 300)}`);
  } catch (err) {
    console.log(`  ERROR: ${err instanceof Error ? err.message.slice(0, 140) : String(err)}`);
  } finally {
    await ctx?.close().catch(() => undefined);
  }
}

for (const v of targets) await inspect(v);