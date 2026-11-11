/**
 * Diagnostic probe for one browser venue: what the page actually is.
 *
 * Run: npx tsx src/session/venue-probe.ts riobet [route]
 *
 * Opens the venue's real persistent profile (same flags as the scraper) and
 * reports the final URL, title, gate/maintenance markers, iframes, the network
 * calls the page itself made, and the sport links found in the DOM. Used to
 * answer "why did this venue come back empty" without guessing.
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { VENUE_PROFILES, type VenueKey } from './venues.js';

const venue = (process.argv[2] ?? 'riobet') as VenueKey;
const extraRoute = process.argv[3];
const profile = VENUE_PROFILES[venue];
if (!profile) throw new Error(`Unknown venue ${venue}`);

const PROFILE_ROOT = resolve(process.env.SCRAPE_PROFILE_DIR ?? './data/profiles');
const dir = resolve(PROFILE_ROOT, `${venue}-${profile.language}`);
mkdirSync(dir, { recursive: true });

const ctx = await chromium.launchPersistentContext(dir, {
  headless: process.env.SCRAPE_HEADED === 'false',
  viewport: { width: 1280, height: 900 },
  locale: profile.locale,
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  args: [
    '--disable-blink-features=AutomationControlled',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--js-flags=--max-old-space-size=1024',
  ],
});

const page = ctx.pages()[0] ?? (await ctx.newPage());

let responses: Array<{ status: number; url: string }> = [];
let failed: string[] = [];
page.on('response', (r) => responses.push({ status: r.status(), url: r.url() }));
page.on('requestfailed', (r) => failed.push(`${r.failure()?.errorText ?? 'failed'} ${r.url()}`));

const routes = extraRoute ? [extraRoute] : profile.routes;

for (const route of routes) {
  responses = [];
  failed = [];
  let status = -1;
  let navError: string | null = null;
  try {
    const resp = await page.goto(route, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    status = resp?.status() ?? -1;
  } catch (error) {
    navError = error instanceof Error ? error.message.slice(0, 160) : String(error);
  }
  // Give the SPA time to hydrate and issue its own requests.
  await page.waitForTimeout(Number(process.env.PROBE_WAIT_MS ?? 14_000));

  const info = await page.evaluate(() => {
    const text = (document.body?.innerText ?? '').replace(/\s+/g, ' ');
    return {
      url: location.href,
      title: document.title,
      textHead: text.slice(0, 260),
      gateText: /just a moment|checking your browser|verify you are human|are you a robot|unusual traffic|suspicious activity|security check|access denied/i.test(text)
        ? (/just a moment|checking your browser/i.test(text) ? 'Cloudflare text' : 'security check text')
        : null,
      captcha: !!document.querySelector('iframe[src*="recaptcha"], .g-recaptcha, iframe[src*="hcaptcha"], .h-captcha, #challenge-form, .cf-turnstile, #cf-challenge-running'),
      maintenance: /currently under maintenance/i.test(text),
      restricted: /restricted-country/i.test(location.pathname),
      iframes: [...document.querySelectorAll('iframe')]
        .map((f) => f.getAttribute('src') ?? '')
        .filter(Boolean)
        .slice(0, 8),
      sportLinks: [
        ...new Set(
          [...document.querySelectorAll('a[href]')]
            .map((a) => a.getAttribute('href') ?? '')
            .filter((h) => /sport|cs-?109|counter-strike|dota|basketball|soccer|prematch|pre-match/i.test(h)),
        ),
      ].slice(0, 30),
    };
  });

  const byEndpoint = new Map<string, number>();
  for (const r of responses) {
    try {
      const u = new URL(r.url);
      const key = `${u.host}${u.pathname.split('/').slice(0, 4).join('/')}`;
      byEndpoint.set(key, (byEndpoint.get(key) ?? 0) + 1);
    } catch {
      /* ignore malformed */
    }
  }
  const engineHits = responses.filter((r) => /betby|sportsbook|api\/v\d|\/prematch|\/live/i.test(r.url));

  console.log(
    JSON.stringify(
      {
        route,
        status,
        navError,
        ...info,
        totalResponses: responses.length,
        engineResponses: engineHits.length,
        engineSample: [...new Set(engineHits.map((r) => `${r.status} ${r.url.slice(0, 130)}`))].slice(0, 8),
        topEndpoints: [...byEndpoint.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10),
        failedRequests: [...new Set(failed.map((f) => f.slice(0, 130)))].slice(0, 6),
      },
      null,
      2,
    ),
  );
}

await ctx.close();
process.exit(0);
