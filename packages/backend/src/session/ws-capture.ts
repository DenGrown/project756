/**
 * Recon: what a page's WebSocket feed actually carries.
 *
 * Some books live behind a Cloudflare challenge for plain HTTP (a direct
 * wss:// upgrade is closed with 1006), but their own page connects fine and
 * receives the odds over that socket. This tool opens the page in our Chromium
 * with a dedicated profile and records the frames, so the feed can be decoded
 * from the traffic the page itself receives - no hand-rolled API, no captcha.
 *
 * Run: npx tsx src/session/ws-capture.ts https://csgopositive.com/ [seconds]
 * Headless: set SCRAPE_HEADED=false
 */
import { chromium, type Page } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeOddsFrame } from './socketio.js';

const target = process.argv[2] ?? 'https://csgopositive.com/';
const seconds = Number(process.argv[3] ?? 60);
const label = process.env.WS_CAPTURE_LABEL ?? 'ws-capture';
const PROFILE_ROOT = resolve(process.env.SCRAPE_PROFILE_DIR ?? './data/profiles');
const CAPTURE_ROOT = resolve('./data/capture');
mkdirSync(resolve(PROFILE_ROOT, `${label}-en`), { recursive: true });
mkdirSync(CAPTURE_ROOT, { recursive: true });

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

interface SocketRecord {
  url: string;
  received: number;
  sent: number;
  /** Distinct Socket.IO event names seen on this socket. */
  events: Map<string, number>;
  samples: string[];
}

const sockets: SocketRecord[] = [];

/** Engine.IO frames can also arrive over the polling transport (XHR). */
interface PollRecord { url: string; count: number; samples: string[]; }
const polls: PollRecord[] = [];

/** Every XHR/fetch the page makes: the fixture list usually comes this way. */
interface XhrRecord { method: string; url: string; status: number; type: string; head: string; }
const xhrs: XhrRecord[] = [];

function attach(page: Page): void {
  page.on('websocket', (ws) => {
    const record: SocketRecord = {
      url: ws.url(), received: 0, sent: 0, events: new Map(), samples: [],
    };
    sockets.push(record);
    console.log(`[ws] opened ${ws.url().slice(0, 140)}`);
    ws.on('framereceived', (frame: { payload: string | Buffer }) => {
      record.received += 1;
      const text = typeof frame.payload === 'string' ? frame.payload : frame.payload.toString('utf8');
      const event = decodeOddsFrame(text);
      if (event) record.events.set(event.name, (record.events.get(event.name) ?? 0) + 1);
      if (record.samples.length < 10 && text.length > 60) record.samples.push(text.slice(0, 4000));
    });
    ws.on('framesent', () => {
      record.sent += 1;
    });
  });

  page.on('response', (res) => {
    const url = res.url();
    const type = (res.headers()['content-type'] ?? '').split(';')[0] ?? '';
    if (!/socket\.io/.test(url) && !/json/.test(type)) return;
    void (async () => {
      const body = await res.text().catch(() => '');
      if (!body) return;
      if (/socket\.io/.test(url)) {
        const record = polls.find((p) => p.url === url) ?? { url, count: 0, samples: [] };
        if (!polls.includes(record)) polls.push(record);
        record.count += 1;
        if (record.samples.length < 6) record.samples.push(body.slice(0, 4000));
        return;
      }
      if (xhrs.length < 60) {
        xhrs.push({
          method: res.request().method(),
          url, status: res.status(), type, head: body.slice(0, 1200),
        });
      }
    })();
  });
}

const ctx = await chromium.launchPersistentContext(resolve(PROFILE_ROOT, `${label}-en`), {
  headless: process.env.SCRAPE_HEADED === 'false',
  viewport: { width: 1400, height: 1000 },
  userAgent: UA,
  locale: 'en-US',
  args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
});
for (const p of ctx.pages()) attach(p);
ctx.on('page', (p) => attach(p));

const page = ctx.pages()[0] ?? (await ctx.newPage());
console.log(`[ws-capture] ${target} for ${seconds}s (headed=${process.env.SCRAPE_HEADED !== 'false'})`);
await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  .catch((e: Error) => console.log('[ws-capture] goto:', e.message.slice(0, 160)));

await page.waitForTimeout(Math.max(5_000, seconds * 1000 * 0.4));
/*
 * The odds feed subscribes when a line page is open, not on the home page, so
 * follow one of the site's own sport links before waiting for frames.
 */
const links = await page.evaluate(() => Array.from(document.querySelectorAll('a[href]'))
  .map((a) => (a as HTMLAnchorElement).href)
  .filter((href) => href.startsWith(location.origin) && !/cdn-cgi|\/cdn\//.test(href))).catch(() => [] as string[]);
const unique = [...new Set(links)];
console.log(`[ws-capture] site links (${unique.length}): ${unique.slice(0, 20).join(' , ') || 'none'}`);
const follow = process.env.WS_CAPTURE_FOLLOW ?? '';
if (follow) {
  console.log(`[ws-capture] following ${follow}`);
  await page.goto(follow, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    .catch((e: Error) => console.log('[ws-capture] follow goto:', e.message.slice(0, 160)));
}
await page.waitForTimeout(Math.max(5_000, seconds * 1000 * 0.6));
// A little scrolling nudges lazy feeds to subscribe.
await page.mouse.wheel(0, 2000).catch(() => undefined);
await page.waitForTimeout(4000);

const title = await page.title().catch(() => '');
const body = await page.evaluate(() => (document.body?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 300)).catch(() => '');

console.log(`\n[ws-capture] page: ${title}`);
console.log(`[ws-capture] visible: ${body}`);
console.log(`[ws-capture] sockets: ${sockets.length}`);
for (const record of sockets) {
  console.log(`  ${record.url.slice(0, 120)} recv=${record.received} sent=${record.sent}`);
  for (const [name, count] of [...record.events.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
    console.log(`      event "${name}" x${count}`);
  }
}
console.log(`[ws-capture] polling responses on socket.io URLs: ${polls.length}`);
for (const poll of polls) console.log(`  ${poll.url.slice(0, 110)} x${poll.count}`);
console.log(`[ws-capture] JSON XHR/fetch responses: ${xhrs.length}`);
for (const xhr of xhrs) {
  console.log(`  ${xhr.status} ${xhr.method} ${xhr.url.slice(0, 130)} (${xhr.type}, ${xhr.head.length}b)`);
  console.log(`      ${xhr.head.replace(/\s+/g, ' ').slice(0, 260)}`);
}

const host = new URL(target).host.replace(/[^a-z0-9.-]/gi, '_');
const outFile = resolve(CAPTURE_ROOT, `${host}-ws.json`);
writeFileSync(outFile, JSON.stringify({
  target, title, sockets: sockets.map((r) => ({
    url: r.url, received: r.received, sent: r.sent,
    events: Object.fromEntries(r.events), samples: r.samples,
  })),
  polls: polls.map((p) => ({ url: p.url, count: p.count, samples: p.samples })),
  xhrs,
}, null, 1));
console.log(`[ws-capture] wrote ${outFile}`);
await ctx.close().catch(() => undefined);
process.exit(0);
