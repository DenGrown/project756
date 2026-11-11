import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

const BASE = process.env.BENCH_BASE ?? 'http://127.0.0.1:4173/';
const CREDS = process.env.BENCH_CREDS ?? 'C:/Users/Den/AppData/Local/Temp/opencode/p756-perfaudit-session.json';
const WINDOW_MS = Number(process.env.BENCH_WINDOW_MS ?? 20_000);
const credentials = JSON.parse(readFileSync(CREDS, 'utf8'));

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const login = await context.request.post(`${BASE}api/auth/login`, {
  data: { username: credentials.username, password: credentials.password },
});
if (!login.ok()) throw new Error(`login ${login.status()}`);
const body = await login.json();
await context.addInitScript(({ id }) => {
  try { localStorage.setItem(`p756:tour:v1:${id}`, 'done'); } catch {}
  window.__net = { sse: [], fetches: [] };
  const NativeEventSource = window.EventSource;
  window.EventSource = function Patched(...args) {
    const source = new NativeEventSource(...args);
    for (const type of ['snapshot', 'update']) {
      source.addEventListener(type, (event) => {
        window.__net.sse.push({ type, at: performance.now(), bytes: event.data ? event.data.length : 0 });
      });
    }
    source.addEventListener('error', () => window.__net.sse.push({ type: 'error', at: performance.now(), bytes: 0 }));
    return source;
  };
  window.EventSource.prototype = NativeEventSource.prototype;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.initiatorType === 'fetch' || entry.initiatorType === 'xmlhttprequest') {
        window.__net.fetches.push({
          name: entry.name,
          start: entry.startTime,
          duration: entry.duration,
          transferSize: entry.transferSize,
          decodedBodySize: entry.decodedBodySize,
        });
      }
    }
  }).observe({ type: 'resource', buffered: true });
}, { id: body.data.user.id });

const page = await context.newPage();
const cdp = await context.newCDPSession(page);
await cdp.send('Performance.enable');
await page.goto(`${BASE}?net=1`, { waitUntil: 'load' });
await page.waitForSelector('.arb-card, .empty', { timeout: 30_000 });
await page.waitForTimeout(2_000);
await page.evaluate(() => {
  window.__net.sse = [];
  window.__net.fetches = [];
  window.__net.start = performance.now();
});
const perfBefore = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
const wallStart = Date.now();
await page.waitForTimeout(WINDOW_MS);
const wall = Date.now() - wallStart;
const perfAfter = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
const net = await page.evaluate(() => window.__net);
const dom = await page.evaluate(() => ({
  cards: document.querySelectorAll('.arb-card').length,
  title: document.querySelector('.page-title')?.textContent ?? null,
  footer: document.querySelector('.results-footer span')?.textContent ?? null,
}));

const oddsFetches = net.fetches.filter((entry) => entry.name.includes('/api/odds?source=polymarket'));
const otherFetches = net.fetches.filter((entry) => !entry.name.includes('/api/odds?source=polymarket'));
const sse = net.sse;
const sseIntervals = sse.slice(1).map((entry, index) => entry.at - sse[index].at);
const task = (perfAfter.TaskDuration ?? 0) - (perfBefore.TaskDuration ?? 0);
const script = (perfAfter.ScriptDuration ?? 0) - (perfBefore.ScriptDuration ?? 0);
const layoutDur = (perfAfter.LayoutDuration ?? 0) - (perfBefore.LayoutDuration ?? 0);

console.log(JSON.stringify({
  base: BASE,
  dom,
  wallMs: wall,
  sse: {
    count: sse.length,
    byType: sse.reduce((acc, entry) => { acc[entry.type] = (acc[entry.type] ?? 0) + 1; return acc; }, {}),
    bytes: sse.reduce((sum, entry) => sum + entry.bytes, 0),
    intervals: sseIntervals,
    meanInterval: sseIntervals.length ? sseIntervals.reduce((a, b) => a + b, 0) / sseIntervals.length : null,
  },
  oddsFetches: {
    count: oddsFetches.length,
    bytes: oddsFetches.reduce((sum, entry) => sum + entry.transferSize, 0),
    decoded: oddsFetches.reduce((sum, entry) => sum + entry.decodedBodySize, 0),
    durations: oddsFetches.map((entry) => entry.duration),
    starts: oddsFetches.map((entry) => entry.start),
  },
  otherFetches: otherFetches.map((entry) => ({ name: entry.name, transferSize: entry.transferSize, start: entry.start, duration: entry.duration })),
  mainThread: {
    taskMs: task * 1000,
    scriptMs: script * 1000,
    layoutMs: layoutDur * 1000,
    taskFraction: task * 1000 / wall,
    scriptFraction: script * 1000 / wall,
  },
}, null, 2));

await context.close();
await browser.close();
