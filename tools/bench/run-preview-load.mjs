import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

const BASE = process.env.BENCH_BASE ?? 'http://127.0.0.1:4173/';
const CREDS = process.env.BENCH_CREDS ?? 'C:/Users/Den/AppData/Local/Temp/opencode/p756-perfaudit-session.json';
const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 3);
const THROTTLES = (process.env.BENCH_CPU_THROTTLES ?? '1,4').split(',').map(Number);
const credentials = JSON.parse(readFileSync(CREDS, 'utf8'));

const INIT_SCRIPT = `
  window.__perf = { lcp: 0, fcp: null, longTasks: [], cls: 0, appAt: null, firstCardAt: null, firstNonEmptyAt: null };
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.__perf.lcp = entry.startTime;
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.name === 'first-contentful-paint') window.__perf.fcp = entry.startTime;
      }
    }).observe({ type: 'paint', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.__perf.longTasks.push({ start: entry.startTime, duration: entry.duration });
    }).observe({ type: 'longtask', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.__perf.cls += entry.value;
    }).observe({ type: 'layout-shift', buffered: true });
  } catch {}
  const check = () => {
    if (window.__perf.appAt === null && document.querySelector('.app')) window.__perf.appAt = performance.now();
    if (window.__perf.firstCardAt === null && document.querySelector('.arb-card')) window.__perf.firstCardAt = performance.now();
    if (window.__perf.firstNonEmptyAt === null && (document.querySelector('.arb-card') || document.querySelector('.empty'))) {
      window.__perf.firstNonEmptyAt = performance.now();
    }
  };
  const poll = setInterval(check, 10);
  setTimeout(() => clearInterval(poll), 30_000);
  document.addEventListener('DOMContentLoaded', check, { once: true });
`;

function median(values) {
  const sorted = [...values].filter((v) => v !== null && v !== undefined).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

const browser = await chromium.launch({
  headless: true,
  args: ['--enable-precise-memory-info', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
});

const results = [];
for (const cpu of THROTTLES) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(INIT_SCRIPT);
  const login = await context.request.post(`${BASE}api/auth/login`, {
    data: { username: credentials.username, password: credentials.password },
  });
  if (!login.ok()) throw new Error(`login ${login.status()}`);
  const loginBody = await login.json();
  await context.addInitScript(({ id }) => {
    try { localStorage.setItem(`p756:tour:v1:${id}`, 'done'); } catch {}
  }, { id: loginBody.data.user.id });

  const runs = [];
  for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    if (cpu !== 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
    await page.goto(`${BASE}?load=${iteration}`, { waitUntil: 'load', timeout: 60_000 });
    await page.waitForTimeout(5_000);
    const data = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const resources = performance.getEntriesByType('resource').map((entry) => ({
        name: entry.name,
        type: entry.initiatorType,
        duration: entry.duration,
        transferSize: entry.transferSize,
        decodedBodySize: entry.decodedBodySize,
      }));
      const tasks = window.__perf.longTasks;
      const tbt = tasks.reduce((sum, task) => sum + Math.max(0, task.duration - 50), 0);
      const lastLongTaskEnd = tasks.reduce((max, task) => Math.max(max, task.start + task.duration), 0);
      const dcl = nav?.domContentLoadedEventEnd ?? 0;
      return {
        nav: { ttfb: nav?.responseStart ?? null, dcl, load: nav?.loadEventEnd ?? null },
        fcp: window.__perf.fcp,
        lcp: window.__perf.lcp,
        appAt: window.__perf.appAt,
        firstCardAt: window.__perf.firstCardAt,
        firstNonEmptyAt: window.__perf.firstNonEmptyAt,
        cls: window.__perf.cls,
        longTasks: tasks,
        tbt,
        lastLongTaskEnd,
        ttiLike: Math.max(dcl, lastLongTaskEnd, window.__perf.firstCardAt ?? 0),
        resources,
        dom: {
          nodes: document.querySelectorAll('*').length,
          cards: document.querySelectorAll('.arb-card').length,
          images: document.querySelectorAll('.arb-card img').length,
          imagesLoaded: [...document.querySelectorAll('.arb-card img')].filter((img) => img.complete && img.naturalWidth > 0).length,
        },
        memory: performance.memory ? { usedJSHeapSize: performance.memory.usedJSHeapSize } : null,
      };
    });
    runs.push(data);
    await page.close();
  }
  results.push({
    cpuThrottle: cpu,
    iterations: ITERATIONS,
    ttfb: median(runs.map((run) => run.nav.ttfb)),
    dcl: median(runs.map((run) => run.nav.dcl)),
    load: median(runs.map((run) => run.nav.load)),
    fcp: median(runs.map((run) => run.fcp)),
    lcp: median(runs.map((run) => run.lcp)),
    appAt: median(runs.map((run) => run.appAt)),
    firstCardAt: median(runs.map((run) => run.firstCardAt)),
    firstNonEmptyAt: median(runs.map((run) => run.firstNonEmptyAt)),
    ttiLike: median(runs.map((run) => run.ttiLike)),
    tbt: median(runs.map((run) => run.tbt)),
    longTasks: median(runs.map((run) => run.longTasks.length)),
    cls: median(runs.map((run) => run.cls)),
    jsBytes: median(runs.map((run) => run.resources.filter((r) => r.type === 'script').reduce((sum, r) => sum + r.decodedBodySize, 0))),
    cssBytes: median(runs.map((run) => run.resources.filter((r) => r.type === 'link' || r.name.endsWith('.css')).reduce((sum, r) => sum + r.decodedBodySize, 0))),
    transferBytes: median(runs.map((run) => run.resources.reduce((sum, r) => sum + r.transferSize, 0))),
    arbitrageBytes: median(runs.map((run) => run.resources.filter((r) => r.name.includes('/api/arbitrage?')).reduce((sum, r) => sum + r.transferSize, 0))),
    oddsBytes: median(runs.map((run) => run.resources.filter((r) => r.name.includes('/api/odds?')).reduce((sum, r) => sum + r.transferSize, 0))),
    imageBytes: median(runs.map((run) => run.resources.filter((r) => r.type === 'img').reduce((sum, r) => sum + r.transferSize, 0))),
    domNodes: median(runs.map((run) => run.dom.nodes)),
    cards: median(runs.map((run) => run.dom.cards)),
    images: median(runs.map((run) => run.dom.images)),
    imagesLoaded: median(runs.map((run) => run.dom.imagesLoaded)),
    heap: median(runs.map((run) => run.memory?.usedJSHeapSize)),
    runs,
  });
  await context.close();
}

console.log(JSON.stringify({ base: BASE, generatedAt: new Date().toISOString(), results }, null, 2));
await browser.close();
