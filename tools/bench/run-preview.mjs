import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';

const BASE = process.env.BENCH_BASE ?? 'http://127.0.0.1:4173/';
const OUT = process.env.BENCH_OUT ?? 'tools/bench/results-preview.json';
const CREDS = process.env.BENCH_CREDS ?? 'C:/Users/Den/AppData/Local/Temp/opencode/p756-perfaudit-session.json';
const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 3);
const credentials = JSON.parse(readFileSync(CREDS, 'utf8'));

const INIT_SCRIPT = `
  window.__perf = { lcp: 0, lcpElement: null, paints: {}, longTasks: [], cls: 0, shifts: [] };
  window.__sse = { opens: 0, messages: [], errors: 0 };
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        window.__perf.lcp = entry.startTime;
        window.__perf.lcpElement = entry.element ? (entry.element.className || entry.element.tagName) : null;
      }
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        window.__perf.longTasks.push({ start: entry.startTime, duration: entry.duration, name: entry.name });
      }
    }).observe({ type: 'longtask', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.__perf.paints[entry.name] = entry.startTime;
    }).observe({ type: 'paint', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) {
          window.__perf.cls += entry.value;
          window.__perf.shifts.push({ value: entry.value, start: entry.startTime });
        }
      }
    }).observe({ type: 'layout-shift', buffered: true });
  } catch {}
  const NativeEventSource = window.EventSource;
  if (NativeEventSource) {
    window.EventSource = function PatchedEventSource(...args) {
      const source = new NativeEventSource(...args);
      window.__sse.opens += 1;
      const record = (type) => (event) => {
        window.__sse.messages.push({ type, at: performance.now(), bytes: event.data ? event.data.length : 0 });
      };
      source.addEventListener('snapshot', record('snapshot'));
      source.addEventListener('update', record('update'));
      source.addEventListener('open', () => { window.__sse.opens += 0; });
      source.addEventListener('error', () => { window.__sse.errors += 1; });
      return source;
    };
    window.EventSource.prototype = NativeEventSource.prototype;
  }
`;

function median(values) {
  const sorted = [...values].filter((v) => v !== null && v !== undefined).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

async function apiCount(context) {
  const response = await context.request.get(`${BASE}api/arbitrage?limit=2000&sort=roi&bankroll=100`);
  if (!response.ok()) return { status: response.status(), count: null };
  const body = await response.json();
  return { status: response.status(), count: Array.isArray(body.data) ? body.data.length : null };
}

async function collect(page) {
  return page.evaluate(() => {
    const nav = performance.getEntriesByType('navigation')[0];
    const resources = performance.getEntriesByType('resource').map((entry) => ({
      name: entry.name,
      type: entry.initiatorType,
      duration: entry.duration,
      transferSize: entry.transferSize,
      encodedBodySize: entry.encodedBodySize,
      decodedBodySize: entry.decodedBodySize,
    }));
    const cards = [...document.querySelectorAll('.arb-card')];
    const images = [...document.querySelectorAll('.arb-card img')];
    const grid = document.querySelector('.cards-grid');
    const footer = document.querySelector('.results-footer span')?.textContent?.trim() ?? null;
    return {
      nav: nav ? {
        ttfb: nav.responseStart,
        dcl: nav.domContentLoadedEventEnd,
        load: nav.loadEventEnd,
        transferSize: nav.transferSize,
      } : null,
      fcp: window.__perf?.paints?.['first-contentful-paint'] ?? null,
      lcp: window.__perf?.lcp ?? null,
      lcpElement: window.__perf?.lcpElement ?? null,
      cls: window.__perf?.cls ?? null,
      longTasks: window.__perf?.longTasks ?? [],
      resources,
      sse: {
        opens: window.__sse?.opens ?? 0,
        errors: window.__sse?.errors ?? 0,
        messages: window.__sse?.messages ?? [],
      },
      dom: {
        nodes: document.querySelectorAll('*').length,
        cards: cards.length,
        cardNodes: cards.reduce((sum, card) => sum + card.querySelectorAll('*').length, 0),
        images: images.length,
        imagesLoaded: images.filter((img) => img.complete && img.naturalWidth > 0).length,
        imagesFailed: images.filter((img) => img.complete && img.naturalWidth === 0).length,
        fallbackBadges: document.querySelectorAll('.arb-venue-badge').length,
        bodyHeight: document.body.scrollHeight,
        scrollHeight: document.querySelector('.scroll')?.scrollHeight ?? null,
        scrollClientHeight: document.querySelector('.scroll')?.clientHeight ?? null,
        footer,
        cardHeights: cards.map((card) => Math.round(card.getBoundingClientRect().height)),
        gridTemplateColumns: grid ? getComputedStyle(grid).gridTemplateColumns : null,
        view: grid?.getAttribute('data-view') ?? null,
        liveBanner: document.querySelector('.live-empty-banner')?.textContent?.trim() ?? null,
      },
      memory: performance.memory ? {
        usedJSHeapSize: performance.memory.usedJSHeapSize,
        totalJSHeapSize: performance.memory.totalJSHeapSize,
      } : null,
      now: performance.now(),
    };
  });
}

const browser = await chromium.launch({
  headless: true,
  args: [
    '--enable-precise-memory-info',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ],
});

const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
  ignoreHTTPSErrors: true,
});
await context.addInitScript(INIT_SCRIPT);

const login = await context.request.post(`${BASE}api/auth/login`, {
  data: { username: credentials.username, password: credentials.password },
});
if (!login.ok()) {
  console.error('login failed', login.status(), await login.text());
  await browser.close();
  process.exit(1);
}
const loginBody = await login.json();
if (!loginBody?.ok) {
  console.error('login envelope failed');
  await browser.close();
  process.exit(1);
}
const userId = loginBody?.data?.user?.id;
if (userId) {
  await context.addInitScript(({ id }) => {
    try { localStorage.setItem(`p756:tour:v1:${id}`, 'done'); } catch {}
  }, { id: userId });
}

const counts = await apiCount(context);
console.log('api arbitrage rows:', JSON.stringify(counts));

const runs = [];
for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  const started = Date.now();
  await page.goto(`${BASE}?bench=${iteration}`, { waitUntil: 'load', timeout: 60_000 });
  await page.waitForSelector('.app', { timeout: 30_000 });
  await page.waitForSelector('.arb-card, .empty', { timeout: 30_000 });
  await page.waitForTimeout(2_500);
  const initial = await collect(page);
  const perfBefore = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  const domBefore = await cdp.send('Memory.getDOMCounters').catch(() => null);

  // Observe per-card DOM updates caused by the local 1s timer and SSE refreshes.
  await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.arb-card')];
    window.__mutations = cards.map(() => 0);
    window.__mutationRecords = cards.map(() => 0);
    window.__observers = cards.map((card, index) => {
      const observer = new MutationObserver((records) => {
        window.__mutations[index] += 1;
        window.__mutationRecords[index] += records.length;
      });
      observer.observe(card, { childList: true, subtree: true, characterData: true });
      return observer;
    });
    const fetchEntriesStart = performance.getEntriesByType('resource').length;
    window.__resourceStart = fetchEntriesStart;
    window.__sseStart = (window.__sse?.messages ?? []).length;
  });

  const timerStart = Date.now();
  await page.waitForTimeout(5_000);
  const timerWindowMs = Date.now() - timerStart;
  const timerState = await page.evaluate(() => {
    const messages = window.__sse?.messages ?? [];
    const recent = messages.slice(window.__sseStart ?? 0);
    const resources = performance.getEntriesByType('resource').slice(window.__resourceStart ?? 0);
    return {
      mutations: window.__mutations ?? [],
      mutationRecords: window.__mutationRecords ?? [],
      sseMessages: recent.length,
      sseBytes: recent.reduce((sum, message) => sum + message.bytes, 0),
      sseTypes: recent.reduce((acc, message) => {
        acc[message.type] = (acc[message.type] ?? 0) + 1;
        return acc;
      }, {}),
      fetches: resources.filter((entry) => entry.initiatorType === 'fetch' || entry.initiatorType === 'xmlhttprequest').map((entry) => ({
        name: entry.name,
        duration: entry.duration,
        transferSize: entry.transferSize,
      })),
    };
  });
  const perfAfter = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  const domAfter = await cdp.send('Memory.getDOMCounters').catch(() => null);

  const task = (perfAfter.TaskDuration ?? 0) - (perfBefore.TaskDuration ?? 0);
  const script = (perfAfter.ScriptDuration ?? 0) - (perfBefore.ScriptDuration ?? 0);
  const layoutDur = (perfAfter.LayoutDuration ?? 0) - (perfBefore.LayoutDuration ?? 0);
  const styleDur = (perfAfter.RecalcStyleDuration ?? 0) - (perfBefore.RecalcStyleDuration ?? 0);

  // Toggle to list and measure click-to-paint cost.
  const toggle = await page.evaluate(async () => {
    const button = [...document.querySelectorAll('.view-switch-btn')].find((entry) => entry.textContent?.includes('Список'));
    if (!button) return null;
    const grid = document.querySelector('.cards-grid');
    const cardsBefore = [...document.querySelectorAll('.arb-card')].map((card) => Math.round(card.getBoundingClientRect().height));
    const start = performance.now();
    button.click();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const elapsed = performance.now() - start;
    const cardsAfter = [...document.querySelectorAll('.arb-card')].map((card) => Math.round(card.getBoundingClientRect().height));
    return {
      elapsed,
      view: grid?.getAttribute('data-view') ?? null,
      bodyHeightBefore: null,
      bodyHeightAfter: document.body.scrollHeight,
      firstHeightBefore: cardsBefore[0] ?? null,
      firstHeightAfter: cardsAfter[0] ?? null,
      cardHeightsAfter: cardsAfter,
    };
  });
  await page.waitForTimeout(300);
  const listState = await collect(page);
  const toggleBack = await page.evaluate(async () => {
    const button = [...document.querySelectorAll('.view-switch-btn')].find((entry) => entry.textContent?.includes('Плитка'));
    if (!button) return null;
    const start = performance.now();
    button.click();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return performance.now() - start;
  });

  // Sort switch: click "Свежесть" and "ROI" again.
  const sortToggle = await page.evaluate(async () => {
    const buttons = [...document.querySelectorAll('.sort-btn')];
    const freshness = buttons.find((entry) => entry.textContent?.includes('Свежесть'));
    const roi = buttons.find((entry) => entry.textContent?.includes('ROI'));
    if (!freshness || !roi) return null;
    const start = performance.now();
    freshness.click();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const first = performance.now() - start;
    const secondStart = performance.now();
    roi.click();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { freshnessMs: first, roiMs: performance.now() - secondStart };
  });
  await page.waitForTimeout(200);

  const scroll = await page.evaluate(async () => {
    const scroller = document.querySelector('.scroll') ?? document.scrollingElement ?? document.documentElement;
    const frames = [];
    let last = performance.now();
    const start = performance.now();
    while (performance.now() - start < 2_500) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const now = performance.now();
      frames.push(now - last);
      last = now;
      scroller.scrollTop += 55;
      if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) {
        scroller.scrollTop = 0;
      }
    }
    const sorted = [...frames].sort((a, b) => a - b);
    const at = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] ?? null;
    return {
      frames: frames.length,
      p50: at(50),
      p95: at(95),
      max: Math.max(...frames),
      over16: frames.filter((value) => value > 16.7).length,
      over33: frames.filter((value) => value > 33.4).length,
      over50: frames.filter((value) => value > 50).length,
    };
  });

  const after = await collect(page);
  if (iteration === 0) {
    await page.screenshot({ path: 'tools/bench/preview-app.png', fullPage: false });
  }
  await page.evaluate(() => {
    for (const observer of window.__observers ?? []) observer.disconnect();
  });
  await page.close();

  runs.push({
    iteration,
    elapsedMs: Date.now() - started,
    initial,
    timer: {
      windowMs: timerWindowMs,
      ...timerState,
      mutatedCards: timerState.mutations.filter((value) => value > 0).length,
      minCardMutations: Math.min(...timerState.mutations),
      maxCardMutations: Math.max(...timerState.mutations),
      taskMs: task * 1000,
      scriptMs: script * 1000,
      layoutMs: layoutDur * 1000,
      styleMs: styleDur * 1000,
      taskFraction: task * 1000 / timerWindowMs,
      scriptFraction: script * 1000 / timerWindowMs,
      nodesDelta: domBefore && domAfter ? domAfter.nodes - domBefore.nodes : null,
      listenersDelta: domBefore && domAfter ? domAfter.jsEventListeners - domBefore.jsEventListeners : null,
    },
    toggle,
    listState: {
      dom: listState.dom,
      memory: listState.memory,
      longTasks: listState.longTasks.length,
    },
    toggleBack,
    sortToggle,
    scroll,
    after: {
      dom: after.dom,
      memory: after.memory,
      sseMessages: after.sse.messages.length,
      sseErrors: after.sse.errors,
      sseOpens: after.sse.opens,
      longTasks: after.longTasks.length,
    },
  });
}

await context.close();
await browser.close();

const summary = {
  base: BASE,
  generatedAt: new Date().toISOString(),
  apiRows: counts.count,
  iterations: ITERATIONS,
  load: {
    ttfb: median(runs.map((run) => run.initial.nav?.ttfb)),
    dcl: median(runs.map((run) => run.initial.nav?.dcl)),
    load: median(runs.map((run) => run.initial.nav?.load)),
    fcp: median(runs.map((run) => run.initial.fcp)),
    lcp: median(runs.map((run) => run.initial.lcp)),
    cls: median(runs.map((run) => run.initial.cls)),
    longTasks: median(runs.map((run) => run.initial.longTasks.length)),
    longTaskMs: median(runs.map((run) => run.initial.longTasks.reduce((sum, task) => sum + task.duration, 0))),
    scriptBytes: median(runs.map((run) => run.initial.resources.filter((r) => r.type === 'script').reduce((sum, r) => sum + r.decodedBodySize, 0))),
    cssBytes: median(runs.map((run) => run.initial.resources.filter((r) => r.type === 'link' || r.name.endsWith('.css')).reduce((sum, r) => sum + r.decodedBodySize, 0))),
    totalTransfer: median(runs.map((run) => run.initial.resources.reduce((sum, r) => sum + r.transferSize, 0))),
    heap: median(runs.map((run) => run.initial.memory?.usedJSHeapSize)),
    domNodes: median(runs.map((run) => run.initial.dom.nodes)),
    cardNodes: median(runs.map((run) => run.initial.dom.cardNodes)),
    cards: median(runs.map((run) => run.initial.dom.cards)),
    images: median(runs.map((run) => run.initial.dom.images)),
    imagesLoaded: median(runs.map((run) => run.initial.dom.imagesLoaded)),
    imagesFailed: median(runs.map((run) => run.initial.dom.imagesFailed)),
    fallbackBadges: median(runs.map((run) => run.initial.dom.fallbackBadges)),
    bodyHeight: median(runs.map((run) => run.initial.dom.bodyHeight)),
    footer: runs[0]?.initial.dom.footer ?? null,
    view: runs[0]?.initial.dom.view ?? null,
    gridTemplateColumns: runs[0]?.initial.dom.gridTemplateColumns ?? null,
  },
  timer5s: {
    mutatedCards: median(runs.map((run) => run.timer.mutatedCards)),
    minCardMutations: median(runs.map((run) => run.timer.minCardMutations)),
    maxCardMutations: median(runs.map((run) => run.timer.maxCardMutations)),
    mutationBatches: median(runs.map((run) => run.timer.mutations.reduce((sum, value) => sum + value, 0))),
    mutationRecords: median(runs.map((run) => run.timer.mutationRecords.reduce((sum, value) => sum + value, 0))),
    sseMessages: median(runs.map((run) => run.timer.sseMessages)),
    sseBytes: median(runs.map((run) => run.timer.sseBytes)),
    fetches: median(runs.map((run) => run.timer.fetches.length)),
    taskMs: median(runs.map((run) => run.timer.taskMs)),
    scriptMs: median(runs.map((run) => run.timer.scriptMs)),
    layoutMs: median(runs.map((run) => run.timer.layoutMs)),
    styleMs: median(runs.map((run) => run.timer.styleMs)),
    taskFraction: median(runs.map((run) => run.timer.taskFraction)),
    nodesDelta: median(runs.map((run) => run.timer.nodesDelta)),
    listenersDelta: median(runs.map((run) => run.timer.listenersDelta)),
  },
  listToggle: {
    elapsedMs: median(runs.map((run) => run.toggle?.elapsed)),
    firstHeightBefore: median(runs.map((run) => run.toggle?.firstHeightBefore)),
    firstHeightAfter: median(runs.map((run) => run.toggle?.firstHeightAfter)),
    bodyHeightAfter: median(runs.map((run) => run.toggle?.bodyHeightAfter)),
    nodes: median(runs.map((run) => run.listState.dom.nodes)),
    cardNodes: median(runs.map((run) => run.listState.dom.cardNodes)),
    toggleBackMs: median(runs.map((run) => run.toggleBack)),
  },
  sortToggle: {
    freshnessMs: median(runs.map((run) => run.sortToggle?.freshnessMs)),
    roiMs: median(runs.map((run) => run.sortToggle?.roiMs)),
  },
  scroll: {
    frames: median(runs.map((run) => run.scroll.frames)),
    p50: median(runs.map((run) => run.scroll.p50)),
    p95: median(runs.map((run) => run.scroll.p95)),
    max: median(runs.map((run) => run.scroll.max)),
    over16: median(runs.map((run) => run.scroll.over16)),
    over33: median(runs.map((run) => run.scroll.over33)),
    over50: median(runs.map((run) => run.scroll.over50)),
  },
  sse: {
    opens: median(runs.map((run) => run.after.sseOpens)),
    errors: median(runs.map((run) => run.after.sseErrors)),
    totalMessages: median(runs.map((run) => run.after.sseMessages)),
  },
  runs,
};

writeFileSync(OUT, JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
