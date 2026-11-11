/**
 * Prototype for the "browser only for the session" approach.
 *
 * Opens the venue in its real profile, records the exact requests the page
 * itself makes to the BetBy engine (URL, method, headers, cookies), then closes
 * the browser and replays them with plain HTTP. The question it answers: does a
 * request with no browser in the loop still return the book JSON, or does the
 * venue's edge answer with a challenge?
 *
 * Run: npx tsx src/session/session-probe.ts riobet
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { VENUE_PROFILES, type VenueKey } from './venues.js';
import { parseDescriptions, parsePrematch } from './betby.js';

const venue = (process.argv[2] ?? 'riobet') as VenueKey;
const profile = VENUE_PROFILES[venue];
if (!profile) throw new Error(`Unknown venue ${venue}`);

const API_RE = /\/(api\/v3\/descriptions|api\/v4\/(?:prematch|live))\/brand\//;

interface Captured {
  url: string;
  method: string;
  status: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  bodyLength: number;
  bodySample: string;
  body: string | null;
}

const captured: Captured[] = [];

const dir = resolve(process.env.SCRAPE_PROFILE_DIR ?? './data/profiles', `${venue}-${profile.language}`);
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

page.on('response', (response) => {
  const url = response.url();
  if (!API_RE.test(url)) return;
  void (async () => {
    try {
      const body = await response.text();
      let requestHeaders: Record<string, string> = {};
      try {
        requestHeaders = await response.request().allHeaders();
      } catch { /* ignore */ }
      captured.push({
        url,
        method: response.request().method(),
        status: response.status(),
        requestHeaders,
        responseHeaders: response.headers(),
        bodyLength: body.length,
        bodySample: body.slice(0, 120).replace(/\s+/g, ' '),
        body: body.length < 4_000_000 ? body : null,
      });
    } catch { /* ignore */ }
  })();
});

console.log(`opening ${venue} at ${profile.routes[0] ?? profile.sportUrl} ...`);
await page.goto(profile.routes[0] ?? profile.sportUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => undefined);
await page.waitForTimeout(Number(process.env.PROBE_WAIT_MS ?? 18_000));

console.log(`\ncaptured ${captured.length} engine responses`);
for (const hit of captured) {
  const cookie = hit.requestHeaders.cookie ?? '';
  const auth = hit.requestHeaders.authorization ?? '';
  console.log(
    `  ${hit.status} ${hit.method} len=${hit.bodyLength} cookie=${cookie.length}b auth=${auth ? 'yes' : 'no'} ` +
      `${hit.url.slice(0, 120)}`,
  );
}
const sample = captured[0];
if (sample) {
  console.log('\nrequest headers of the first hit:');
  for (const [key, value] of Object.entries(sample.requestHeaders)) {
    const shown = key.toLowerCase() === 'cookie' ? `<${value.length} bytes>` : value.slice(0, 110);
    console.log(`   ${key}: ${shown}`);
  }
  console.log('\nresponse headers:');
  for (const [key, value] of Object.entries(sample.responseHeaders)) {
    if (/^(cf-|server|content-type|content-length|set-cookie|x-)/i.test(key)) console.log(`   ${key}: ${value.slice(0, 110)}`);
  }
  console.log(`\nbody sample: ${sample.bodySample}`);
}

await ctx.close();
console.log('\nbrowser closed; replaying with plain HTTP...\n');

// Replay every distinct prematch/descriptions URL with the captured headers.
const seen = new Set<string>();
for (const hit of captured) {
  if (seen.has(hit.url) || !hit.body) continue;
  seen.add(hit.url);
  const isPrematch = /api\/v4\/prematch/.test(hit.url) || /api\/v3\/descriptions/.test(hit.url);
  if (!isPrematch) continue;

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(hit.requestHeaders)) {
    // Playwright returns HTTP/2 pseudo-headers (":authority", ":path", ...) for
    // some requests; a plain client cannot send those.
    if (key.startsWith(':')) continue;
    headers[key] = value;
  }
  const started = Date.now();
  try {
    const response = await fetch(hit.url, {
      headers,
      signal: AbortSignal.timeout(25_000),
    });
    const text = await response.text();
    const kind = response.headers.get('content-type') ?? '';
    let parses = false;
    let events = 0;
    if (kind.includes('json')) {
      try {
        const json = JSON.parse(text);
        parses = true;
        if (/descriptions/.test(hit.url)) {
          events = parseDescriptions(json) ? 1 : 0;
        } else {
          events = parsePrematch([json]).length;
        }
      } catch { /* not json */ }
    }
    console.log(
      `  ${response.status} ${Date.now() - started}ms json=${parses} events=${events} bytes=${text.length} ` +
        `${hit.url.slice(0, 110)}`,
    );
    if (!parses) console.log(`     body starts: ${text.slice(0, 140).replace(/\s+/g, ' ')}`);
    if (parses && /\/en\/0$/.test(hit.url)) {
      console.log(`     initial chunk keys: ${Object.keys(JSON.parse(text) as object).slice(0, 12).join(', ')}`);
      console.log(`     initial chunk body: ${text.slice(0, 500).replace(/\s+/g, ' ')}`);
    }
  } catch (error) {
    console.log(`  FAIL ${Date.now() - started}ms ${(error as Error).message.slice(0, 90)} ${hit.url.slice(0, 90)}`);
  }
}

process.exit(0);
