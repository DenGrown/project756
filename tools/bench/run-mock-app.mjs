import { chromium } from 'playwright';
import { writeFileSync } from 'node:fs';

const OUT = process.env.BENCH_OUT ?? 'tools/bench/results-mock-app.json';
const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 2);
const SCENARIOS = (process.env.BENCH_SCENARIOS ?? '4:4181,50:4182,100:4183')
  .split(',')
  .map((entry) => {
    const [rows, port] = entry.split(':');
    return { rows: Number(rows), port: Number(port) };
  });

const INIT_SCRIPT = `
  try { localStorage.setItem('p756:tour:v1:bench-user', 'done'); } catch {}
  window.__perf = { lcp: 0, lcpElement: null, paints: {}, longTasks: [], cls: 0 };
  window.__sse = { opens: 0, errors: 0, messages: [] };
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
      for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.__perf.cls += entry.value;
    }).observe({ type: 'layout-shift', buffered: true });
  } catch {}
  const NativeEventSource = window.EventSource;
  if (NativeEventSource) {
    window.EventSource = function Patched(...args) {
      const source = new NativeEventSource(...args);
      window.__sse.opens += 1;
      for (const type of ['snapshot', 'update']) {
        source.addEventListener(type, (event) => {
          window.__sse.messages.push({ type, at: performance.now(), bytes: event.data ? event.data.length : 0 });
        });
      }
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

async function collectDom(page) {
  return page.evaluate(() => {
    const cards = [...document.querySelectorAll('.arb-card')];
    const images = [...document.querySelectorAll('.arb-card img')];
    const grid = document.querySelector('.cards-grid');
    return {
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
      footer: document.querySelector('.results-footer span')?.textContent?.trim() ?? null,
      view: grid?.getAttribute('data-view') ?? null,
      gridTemplateColumns: grid ? getComputedStyle(grid).gridTemplateColumns : null,
      firstCardHeight: cards[0]?.getBoundingClientRect().height ?? null,
      cardHeights: cards.slice(0, 5).map((card) => Math.round(card.getBoundingClientRect().height)),
      memory: performance.memory ? {
        usedJSHeapSize: performance.memory.usedJSHeapSize,
        totalJSHeapSize: performance.memory.totalJSHeapSize,
      } : null,
    };
  });
}

async function runScenario(browser, { rows, port }) {
  const base = `http://127.0.0.1:${port}/`;
  const runs = [];
  for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    await context.addInitScript(INIT_SCRIPT);
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await page.goto(`${base}?run=${iteration}`, { waitUntil: 'load', timeout: 60_000 });
    await page.waitForSelector('.app', { timeout: 30_000 });
    await page.waitForSelector('.arb-card', { timeout: 30_000 });
    await page.waitForTimeout(1_200);
    const initialDom = await collectDom(page);
    const initialPerf = await page.evaluate(() => ({
      nav: performance.getEntriesByType('navigation')[0] ? {
        ttfb: performance.getEntriesByType('navigation')[0].responseStart,
        dcl: performance.getEntriesByType('navigation')[0].domContentLoadedEventEnd,
        load: performance.getEntriesByType('navigation')[0].loadEventEnd,
      } : null,
      fcp: window.__perf.paints['first-contentful-paint'] ?? null,
      lcp: window.__perf.lcp,
      cls: window.__perf.cls,
      longTasks: window.__perf.longTasks.length,
      longTaskMs: window.__perf.longTasks.reduce((sum, task) => sum + task.duration, 0),
    }));

    const expansion = await page.evaluate(async () => {
      const durations = [];
      let clicks = 0;
      while (clicks < 20) {
        const button = [...document.querySelectorAll('.results-footer .btn')].find((entry) => entry.textContent?.includes('Показать ещё'));
        if (!button) break;
        const before = document.querySelectorAll('.arb-card').length;
        const start = performance.now();
        button.click();
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        durations.push(performance.now() - start);
        const after = document.querySelectorAll('.arb-card').length;
        clicks += 1;
        if (after <= before) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      return { clicks, durations, cards: document.querySelectorAll('.arb-card').length };
    });
    await page.waitForTimeout(600);
    const expandedDom = await collectDom(page);

    await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.arb-card')];
      window.__mutations = cards.map(() => []);
      window.__observers = cards.map((card, index) => {
        const observer = new MutationObserver((records) => {
          window.__mutations[index].push({ at: performance.now(), records: records.length });
        });
        observer.observe(card, { childList: true, subtree: true, characterData: true });
        return observer;
      });
      window.__longTasksStart = (window.__perf.longTasks ?? []).length;
      window.__sseStart = (window.__sse?.messages ?? []).length;
      window.__resourceStart = performance.getEntriesByType('resource').length;
    });

    const perfBefore = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
    const timerStart = Date.now();
    await page.waitForTimeout(5_000);
    const timerWindowMs = Date.now() - timerStart;
    const timer = await page.evaluate(() => {
      const messages = (window.__sse?.messages ?? []).slice(window.__sseStart ?? 0);
      const resources = performance.getEntriesByType('resource').slice(window.__resourceStart ?? 0);
      return {
        mutations: window.__mutations ?? [],
        sseMessages: messages.length,
        sseBytes: messages.reduce((sum, message) => sum + message.bytes, 0),
        sseTimes: messages.map((message) => message.at),
        fetches: resources.filter((entry) => entry.initiatorType === 'fetch' || entry.initiatorType === 'xmlhttprequest').map((entry) => ({
          name: entry.name,
          duration: entry.duration,
          transferSize: entry.transferSize,
          start: entry.startTime,
        })),
        longTasks: (window.__perf.longTasks ?? []).slice(window.__longTasksStart ?? 0),
      };
    });
    const perfAfter = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
    const task = (perfAfter.TaskDuration ?? 0) - (perfBefore.TaskDuration ?? 0);
    const script = (perfAfter.ScriptDuration ?? 0) - (perfBefore.ScriptDuration ?? 0);
    const layoutDur = (perfAfter.LayoutDuration ?? 0) - (perfBefore.LayoutDuration ?? 0);

    const perCard = timer.mutations.map((events) => events.length);
    const sseBursts = timer.sseTimes.map((at) => perCard.map((_, cardIndex) => timer.mutations[cardIndex].filter((event) => event.at >= at && event.at <= at + 300).length));
    const sseBurstCards = sseBursts.map((burst) => burst.filter((count) => count > 0).length);
    const maxSseBurst = sseBursts.length ? Math.max(...sseBursts.map((burst) => Math.max(0, ...burst))) : 0;

    const toggle = await page.evaluate(async () => {
      const button = [...document.querySelectorAll('.view-switch-btn')].find((entry) => entry.textContent?.includes('Список'));
      if (!button) return null;
      const grid = document.querySelector('.cards-grid');
      const before = [...document.querySelectorAll('.arb-card')].map((card) => Math.round(card.getBoundingClientRect().height));
      const start = performance.now();
      button.click();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const elapsed = performance.now() - start;
      const after = [...document.querySelectorAll('.arb-card')].map((card) => Math.round(card.getBoundingClientRect().height));
      return {
        elapsed,
        view: grid?.getAttribute('data-view') ?? null,
        firstBefore: before[0] ?? null,
        firstAfter: after[0] ?? null,
        bodyHeight: document.body.scrollHeight,
        nodes: document.querySelectorAll('*').length,
      };
    });
    const listDom = await collectDom(page);
    await page.waitForTimeout(200);
    const toggleBack = await page.evaluate(async () => {
      const button = [...document.querySelectorAll('.view-switch-btn')].find((entry) => entry.textContent?.includes('Плитка'));
      if (!button) return null;
      const start = performance.now();
      button.click();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return performance.now() - start;
    });
    await page.waitForTimeout(200);

    const sort = await page.evaluate(async () => {
      const buttons = [...document.querySelectorAll('.sort-btn')];
      const freshness = buttons.find((entry) => entry.textContent?.includes('Свежесть'));
      const roi = buttons.find((entry) => entry.textContent?.includes('ROI'));
      if (!freshness || !roi) return null;
      const start = performance.now();
      freshness.click();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const freshnessMs = performance.now() - start;
      const cardsAfterFreshness = document.querySelectorAll('.arb-card').length;
      const second = performance.now();
      roi.click();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { freshnessMs, roiMs: performance.now() - second, cardsAfterFreshness };
    });
    // Sorting resets visibleCount to PAGE_SIZE; expand again before scrolling.
    const reExpand = await page.evaluate(async () => {
      let clicks = 0;
      while (clicks < 20) {
        const button = [...document.querySelectorAll('.results-footer .btn')].find((entry) => entry.textContent?.includes('Показать ещё'));
        if (!button) break;
        button.click();
        clicks += 1;
        await new Promise((resolve) => requestAnimationFrame(resolve));
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return { clicks, cards: document.querySelectorAll('.arb-card').length };
    });
    await page.waitForTimeout(300);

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
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) scroller.scrollTop = 0;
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
    const after = await collectDom(page);
    await page.evaluate(() => {
      for (const observer of window.__observers ?? []) observer.disconnect();
    });
    await page.close();
    await context.close();

    runs.push({
      iteration,
      initialDom,
      initialPerf,
      expansion,
      expandedDom,
      timer: {
        windowMs: timerWindowMs,
        sseMessages: timer.sseMessages,
        sseBytes: timer.sseBytes,
        fetches: timer.fetches,
        longTasks: timer.longTasks,
        perCardBatches: perCard,
        mutatedCards: perCard.filter((count) => count > 0).length,
        minCardBatches: Math.min(...perCard),
        maxCardBatches: Math.max(...perCard),
        totalBatches: perCard.reduce((sum, count) => sum + count, 0),
        sseBurstCards,
        maxSseBurst,
        taskMs: task * 1000,
        scriptMs: script * 1000,
        layoutMs: layoutDur * 1000,
        taskFraction: task * 1000 / timerWindowMs,
        scriptFraction: script * 1000 / timerWindowMs,
      },
      toggle,
      listDom,
      toggleBack,
      sort,
      reExpand,
      scroll,
      after,
      longTasksDuringLoad: initialPerf.longTasks,
    });
  }

  const pick = (fn) => median(runs.map(fn).filter((value) => value !== null && value !== undefined));
  return {
    rows,
    port,
    iterations: ITERATIONS,
    initialLoad: {
      ttfb: pick((run) => run.initialPerf.nav?.ttfb),
      dcl: pick((run) => run.initialPerf.nav?.dcl),
      load: pick((run) => run.initialPerf.nav?.load),
      fcp: pick((run) => run.initialPerf.fcp),
      lcp: pick((run) => run.initialPerf.lcp),
      cls: pick((run) => run.initialPerf.cls),
      longTasks: pick((run) => run.initialPerf.longTasks),
      longTaskMs: pick((run) => run.initialPerf.longTaskMs),
      cards: pick((run) => run.initialDom.cards),
      domNodes: pick((run) => run.initialDom.nodes),
      bodyHeight: pick((run) => run.initialDom.bodyHeight),
      heap: pick((run) => run.initialDom.memory?.usedJSHeapSize),
    },
    expanded: {
      cards: pick((run) => run.expandedDom.cards),
      domNodes: pick((run) => run.expandedDom.nodes),
      cardNodes: pick((run) => run.expandedDom.cardNodes),
      bodyHeight: pick((run) => run.expandedDom.bodyHeight),
      heap: pick((run) => run.expandedDom.memory?.usedJSHeapSize),
      footer: runs[0]?.expandedDom.footer ?? null,
      cardsAfterReExpand: pick((run) => run.reExpand.cards),
      expansionClicks: pick((run) => run.expansion.clicks),
      expansionClickMs: pick((run) => run.expansion.durations.length ? run.expansion.durations.reduce((a, b) => a + b, 0) / run.expansion.durations.length : null),
      expansionClickMaxMs: pick((run) => run.expansion.durations.length ? Math.max(...run.expansion.durations) : null),
    },
    timer5s: {
      mutatedCards: pick((run) => run.timer.mutatedCards),
      minCardBatches: pick((run) => run.timer.minCardBatches),
      maxCardBatches: pick((run) => run.timer.maxCardBatches),
      totalBatches: pick((run) => run.timer.totalBatches),
      sseMessages: pick((run) => run.timer.sseMessages),
      sseBytes: pick((run) => run.timer.sseBytes),
      sseBurstCards: runs[0]?.timer.sseBurstCards ?? [],
      maxSseBurst: pick((run) => run.timer.maxSseBurst),
      hiddenOddsFetches: pick((run) => run.timer.fetches.filter((entry) => entry.name.includes('/api/odds')).length),
      hiddenOddsBytes: pick((run) => run.timer.fetches.filter((entry) => entry.name.includes('/api/odds')).reduce((sum, entry) => sum + entry.transferSize, 0)),
      longTasks: pick((run) => run.timer.longTasks.length),
      longTaskMs: pick((run) => run.timer.longTasks.reduce((sum, task) => sum + task.duration, 0)),
      taskMs: pick((run) => run.timer.taskMs),
      scriptMs: pick((run) => run.timer.scriptMs),
      layoutMs: pick((run) => run.timer.layoutMs),
      taskFraction: pick((run) => run.timer.taskFraction),
      scriptFraction: pick((run) => run.timer.scriptFraction),
    },
    listToggle: {
      elapsedMs: pick((run) => run.toggle?.elapsed),
      firstHeightBefore: pick((run) => run.toggle?.firstBefore),
      firstHeightAfter: pick((run) => run.toggle?.firstAfter),
      bodyHeight: pick((run) => run.toggle?.bodyHeight),
      nodes: pick((run) => run.listDom.nodes),
      toggleBackMs: pick((run) => run.toggleBack),
    },
    sort: {
      freshnessMs: pick((run) => run.sort?.freshnessMs),
      roiMs: pick((run) => run.sort?.roiMs),
      cardsAfterFreshness: pick((run) => run.sort?.cardsAfterFreshness),
    },
    scroll: {
      frames: pick((run) => run.scroll.frames),
      p50: pick((run) => run.scroll.p50),
      p95: pick((run) => run.scroll.p95),
      max: pick((run) => run.scroll.max),
      over16: pick((run) => run.scroll.over16),
      over33: pick((run) => run.scroll.over33),
      over50: pick((run) => run.scroll.over50),
    },
    runs,
  };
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

const output = { generatedAt: new Date().toISOString(), scenarios: [] };
for (const scenario of SCENARIOS) {
  console.log(`mock app rows=${scenario.rows} port=${scenario.port}`);
  const result = await runScenario(browser, scenario);
  output.scenarios.push(result);
  console.log(JSON.stringify({
    rows: result.rows,
    initialCards: result.initialLoad.cards,
    expandedCards: result.expanded.cards,
    timer: result.timer5s,
    listToggle: result.listToggle,
    sort: result.sort,
    scroll: result.scroll,
  }));
}
await browser.close();
writeFileSync(OUT, JSON.stringify(output, null, 2));
console.log(`wrote ${OUT}`);
