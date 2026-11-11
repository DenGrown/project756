/**
 * Recon: record everything a venue's sportsbook page loads - XHR/fetch
 * responses and WebSocket frames - so odds can be read from the page's own
 * traffic instead of hand-rolled API calls.
 *
 * The browser profile is persistent, so a login completed once is reused.
 *
 * Run: npx tsx src/session/capture.ts riobet [seconds]
 * Headless: set SCRAPE_HEADED=false
 */
import { chromium, type Page } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { VENUE_PROFILES, type VenueKey } from './venues.js';

const venue = (process.argv[2] ?? 'riobet') as VenueKey;
const seconds = Number(process.argv[3] ?? 120);
const profile = VENUE_PROFILES[venue];

const PROFILE_ROOT = resolve(process.env.SCRAPE_PROFILE_DIR ?? './data/profiles');
const CAPTURE_ROOT = resolve('./data/capture');
mkdirSync(resolve(PROFILE_ROOT, `${venue}-${profile.language}`), { recursive: true });
mkdirSync(CAPTURE_ROOT, { recursive: true });

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

interface RespRec {
  url: string;
  status: number;
  type: string;
  len: number;
  head: string;
}

interface WsRec {
  url: string;
  recv: number;
  sent: number;
  recvSamples: string[];
  sentSamples: string[];
}

const responses: RespRec[] = [];
const sockets: WsRec[] = [];
const seenResp = new Set<string>();
const consoleErrors: string[] = [];

const ctx = await chromium.launchPersistentContext(resolve(PROFILE_ROOT, `${venue}-${profile.language}`), {
  headless: process.env.SCRAPE_HEADED === 'false',
  viewport: { width: 1536, height: 1200 },
  userAgent: UA,
  locale: profile.locale,
  args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
});

function attach(page: Page): void {
  page.on('console', (m) => {
    if (m.type() === 'error' && consoleErrors.length < 25) consoleErrors.push(m.text().slice(0, 300));
  });

  page.on('websocket', (ws) => {
    const rec: WsRec = { url: ws.url(), recv: 0, sent: 0, recvSamples: [], sentSamples: [] };
    sockets.push(rec);
    ws.on('framereceived', (f: { payload: string | Buffer }) => {
      rec.recv += 1;
      if (rec.recvSamples.length < 6) {
        const s = typeof f.payload === 'string' ? f.payload : f.payload.toString('utf8');
        rec.recvSamples.push(s.slice(0, 4000));
      }
    });
    ws.on('framesent', (f: { payload: string | Buffer }) => {
      rec.sent += 1;
      if (rec.sentSamples.length < 12) {
        const s = typeof f.payload === 'string' ? f.payload : f.payload.toString('utf8');
        rec.sentSamples.push(s.slice(0, 1200));
      }
    });
  });

  page.on('response', (res) => {
    const url = res.url();
    if (seenResp.has(url)) return;
    seenResp.add(url);
    void (async () => {
      let head = '';
      let len = 0;
      try {
        const body = await res.text();
        len = body.length;
        head = body.slice(0, 3000);
      } catch {
        // body unavailable (redirect/stream) - keep metadata only
      }
      responses.push({
        url,
        status: res.status(),
        type: (res.headers()['content-type'] ?? '').split(';')[0] ?? '',
        len,
        head,
      });
    })();
  });
}

for (const p of ctx.pages()) attach(p);
ctx.on('page', (p) => attach(p));

const page = ctx.pages()[0] ?? (await ctx.newPage());

const waitMode = process.env.CAPTURE_WAIT ?? 'time';
const bail = setTimeout(() => process.exit(0), (seconds + (waitMode === 'close' ? 180 : 60)) * 1000);

console.log(
  `[capture] ${venue} -> ${profile.sportUrl} for ${seconds}s (headed=${process.env.SCRAPE_HEADED !== 'false'}, wait=${waitMode})`,
);
console.log('[capture] If a login or captcha appears, complete it now; the session is saved for next time.');

await page
  .goto(profile.sportUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  .catch((e: Error) => console.log('[capture] goto:', e.message.slice(0, 140)));

if (waitMode === 'close') {
  // Login/navigation flow: the human closes the window when the book looks ready.
  console.log('[capture] Log in and open a sport, then CLOSE the browser window to finish.');
  await new Promise<void>((done) => {
    const t = setTimeout(done, (seconds + 120) * 1000);
    ctx.on('close', () => {
      clearTimeout(t);
      done();
    });
  });
} else {
  await page.waitForTimeout(Math.max(10_000, seconds * 1000 - 20_000));

  // Nudge lazy market lists so the engine requests its odds payloads.
  for (const label of ['Футбол', 'Soccer', 'Прематч', 'Pre-match', 'All', 'Все']) {
    const el = page.getByText(label, { exact: false }).first();
    if ((await el.count().catch(() => 0)) > 0) {
      await el.click({ timeout: 2500 }).catch(() => undefined);
      await page.waitForTimeout(3000);
    }
  }
  await page.mouse.wheel(0, 2500).catch(() => undefined);
  await page.waitForTimeout(8000);
}

const text = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 3000)).catch(() => '');
const title = await page.title().catch(() => '');

const dump = {
  venue,
  capturedAt: new Date().toISOString(),
  url: page.url(),
  title,
  text,
  consoleErrors,
  responseCount: responses.length,
  responses,
  sockets,
};
const outFile = resolve(CAPTURE_ROOT, `${venue}-${Date.now()}.json`);
writeFileSync(outFile, JSON.stringify(dump, null, 2), 'utf8');

const jsonResponses = responses.filter((r) => /json/i.test(r.type) && r.len > 100);
console.log(`\n[capture] responses=${responses.length} json>100B=${jsonResponses.length} sockets=${sockets.length}`);
for (const s of sockets) console.log(`  WS recv=${s.recv} sent=${s.sent} ${s.url.slice(0, 110)}`);
console.log('\n[capture] JSON endpoints (top 40):');
for (const r of jsonResponses.slice(0, 40)) console.log(`  [${r.status}] ${r.len} ${r.url.slice(0, 130)}`);
console.log(`\n[capture] page text: ${text.replace(/\s+/g, ' ').slice(0, 300)}`);
console.log(`\n[capture] written ${outFile}`);

clearTimeout(bail);
await ctx.close();
