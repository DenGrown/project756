/**
 * Where does the page learn the extra prematch chunk ids?
 *
 * Injects a recorder into the page before its bundle runs: every book request
 * (fetch and XHR) with its response body. Afterwards it looks for the first
 * request whose chunk id was NOT in the initial version list and searches the
 * bodies recorded before it for that id - that names the source.
 *
 * Run: npx tsx src/session/cursor-probe.ts riobet
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { VENUE_PROFILES, type VenueKey } from './venues.js';

const venue = (process.argv[2] ?? 'riobet') as VenueKey;
const profile = VENUE_PROFILES[venue];
if (!profile) throw new Error(`Unknown venue ${venue}`);

const BOOK_RE = /\/api\/v[34]\/(?:prematch|live|descriptions)\//;

const dir = resolve(process.env.SCRAPE_PROFILE_DIR ?? './data/profiles', `${venue}-${profile.language}`);
mkdirSync(dir, { recursive: true });

const ctx = await chromium.launchPersistentContext(dir, {
  headless: process.env.SCRAPE_HEADED === 'false',
  viewport: { width: 1280, height: 900 },
  locale: profile.locale,
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
});

const page = ctx.pages()[0] ?? (await ctx.newPage());

await page.addInitScript(() => {
  const state = { calls: [] as Array<{ t: number; transport: string; url: string; body: string }> };
  (window as unknown as { __rec: typeof state }).__rec = state;
  const bookRe = /\/api\/v[34]\/(?:prematch|live|descriptions)\//;

  const originalFetch = window.fetch;
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const response = await originalFetch(input, init);
    if (bookRe.test(url)) {
      response.clone().text().then((body) => {
        state.calls.push({ t: Date.now(), transport: 'fetch', url, body });
      }).catch(() => undefined);
    }
    return response;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    (this as unknown as { __url: string }).__url = String(url);
    return (originalOpen as unknown as (...args: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, ...args: unknown[]) {
    this.addEventListener('load', () => {
      const url = (this as unknown as { __url?: string }).__url ?? '';
      if (bookRe.test(url)) {
        state.calls.push({ t: Date.now(), transport: 'xhr', url, body: String(this.responseText ?? '').slice(0, 400_000) });
      }
    });
    return (originalSend as unknown as (...a: unknown[]) => void).apply(this, args);
  } as typeof XMLHttpRequest.prototype.send;
});

await page.goto(profile.routes[0] ?? profile.sportUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => undefined);
await page.waitForTimeout(Number(process.env.PROBE_WAIT_MS ?? 35_000));

const recorded = await page.evaluate(() => {
  const state = (window as unknown as { __rec: { calls: Array<{ t: number; transport: string; url: string; body: string }> } }).__rec;
  // Truncate bodies here so the transfer stays small but keeps the ids we search for.
  return state.calls.map((call) => ({ ...call, body: call.body.slice(0, 400_000) }));
});

await ctx.close();

interface Call { t: number; transport: string; url: string; body: string }

const idOf = (url: string): string | null => {
  const match = /\/(en|ru|es|[a-z]{2})\/(\d+)$/.exec(url);
  return match?.[2] ?? null;
};

const calls = recorded as Call[];
console.log(`recorded ${calls.length} book calls`);

const initialCall = calls.find((call) => /\/prematch\/brand\/[^/]+\/[a-z]{2}\/0$/.test(call.url));
const initialIds = new Set<string>();
if (initialCall) {
  try {
    const body = JSON.parse(initialCall.body) as Record<string, unknown>;
    for (const list of [body.top_events_versions, body.rest_events_versions]) {
      if (Array.isArray(list)) for (const id of list) initialIds.add(String(id));
    }
  } catch { /* ignore */ }
}
console.log(`initial version list: ${initialIds.size} ids -> ${[...initialIds].slice(0, 8).join(', ')}${initialIds.size > 8 ? ', ...' : ''}`);

const timeline = calls
  .map((call) => ({ ...call, id: idOf(call.url) }))
  .filter((call) => call.id !== null && call.id !== '0')
  .sort((a, b) => a.t - b.t);

console.log('\nfirst 12 distinct PREMATCH chunk ids requested:');
const seen = new Set<string>();
for (const entry of timeline) {
  if (!entry.id || seen.has(entry.id) || !/\/api\/v4\/prematch\//.test(entry.url)) continue;
  seen.add(entry.id);
  const known = initialIds.has(entry.id) ? 'in-initial-list' : 'NOT-in-initial-list';
  console.log(`  ${entry.id} ${known}`);
  if (seen.size >= 12) break;
}

console.log('\nfor each PREMATCH id outside the initial list: where is it mentioned?');
let reported = 0;
for (const [index, entry] of timeline.entries()) {
  const id = entry.id;
  if (!id || initialIds.has(id) || !/\/api\/v4\/prematch\//.test(entry.url)) continue;
  const mentions = calls.filter((call) => call !== entry && call.body.includes(id));
  if (mentions.length === 0) {
    console.log(`  id ${id}: mentioned in NO recorded body`);
  } else {
    const first = mentions[0]!;
    const at = first.body.indexOf(id);
    const context = first.body.slice(Math.max(0, at - 110), at + 40).replace(/\s+/g, ' ');
    console.log(`  id ${id} <- ${mentions.length} body(s); first: ${first.url.split('/api/')[1]?.slice(0, 70)}`);
    console.log(`     context: ...${context}...`);
  }
  if (++reported >= 5) break;
}

writeFileSync(
  resolve('.', 'cursor-probe.json'),
  JSON.stringify(calls.map((c) => ({ t: c.t, transport: c.transport, url: c.url, bytes: c.body.length })), null, 2),
);
console.log('\nfull call list written to cursor-probe.json');
process.exit(0);
