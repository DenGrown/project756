import { chromium } from 'playwright';
import { writeFileSync } from 'node:fs';

const BASE = process.env.BENCH_BASE ?? 'http://127.0.0.1:5174/';
const OUT = process.env.BENCH_OUT ?? 'tools/bench/results-harness.json';
const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 3);
const COUNTS = (process.env.BENCH_COUNTS ?? '4,50,100').split(',').map(Number);
const LAYOUTS = (process.env.BENCH_LAYOUTS ?? 'grid,list').split(',');

const INIT_SCRIPT = `
  window.__perf = { lcp: 0, lcpElement: null, paints: {}, longTasks: [], cls: 0, shifts: [] };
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
      for (const entry of list.getEntries()) {
        window.__perf.paints[entry.name] = entry.startTime;
      }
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
`;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

async function collectMetrics(page) {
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
    const gridStyle = grid ? getComputedStyle(grid) : null;
    return {
      nav: nav ? {
        ttfb: nav.responseStart,
        domContentLoaded: nav.domContentLoadedEventEnd,
        load: nav.loadEventEnd,
        transferSize: nav.transferSize,
        decodedBodySize: nav.decodedBodySize,
      } : null,
      fcp: window.__perf?.paints?.['first-contentful-paint'] ?? null,
      lcp: window.__perf?.lcp ?? null,
      lcpElement: window.__perf?.lcpElement ?? null,
      cls: window.__perf?.cls ?? null,
      longTasks: window.__perf?.longTasks ?? [],
      resources,
      dom: {
        nodes: document.querySelectorAll('*').length,
        cards: cards.length,
        cardNodes: cards.reduce((sum, card) => sum + card.querySelectorAll('*').length, 0),
        images: images.length,
        imagesLoaded: images.filter((img) => img.complete && img.naturalWidth > 0).length,
        imagesFailed: images.filter((img) => img.complete && img.naturalWidth === 0).length,
        fallbackBadges: document.querySelectorAll('.arb-venue-badge').length,
        bodyHeight: document.body.scrollHeight,
        gridTemplateColumns: gridStyle?.gridTemplateColumns ?? null,
        firstCardHeight: cards[0]?.getBoundingClientRect().height ?? null,
      },
      memory: performance.memory ? {
        usedJSHeapSize: performance.memory.usedJSHeapSize,
        totalJSHeapSize: performance.memory.totalJSHeapSize,
      } : null,
      bench: window.__bench?.getSummary() ?? null,
      now: performance.now(),
    };
  });
}

async function runScenario(browser, count, layout) {
  const runs = [];
  for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      ignoreHTTPSErrors: true,
    });
    await context.addInitScript(INIT_SCRIPT);
    if (process.env.BENCH_FREEZE === '1') {
      await context.addInitScript(() => {
        const fixed = Date.now();
        Date.now = () => fixed;
      });
    }
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });

    const exp = process.env.BENCH_EXP;
    const url = `${BASE}?count=${count}&layout=${layout}&run=${iteration}${exp ? `&exp=${exp}` : ''}`;
    const started = Date.now();
    await page.goto(url, { waitUntil: 'load', timeout: 60_000 });
    await page.waitForFunction(() => window.__bench?.ready === true, { timeout: 30_000 });
    await page.waitForTimeout(400);
    const initial = await collectMetrics(page);
    const perfBefore = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
    const domCountersBefore = await cdp.send('Memory.getDOMCounters').catch(() => null);

    await page.evaluate(() => window.__bench.resetUpdates());
    const timerStart = Date.now();
    await page.waitForTimeout(5_000);
    const timerWindowMs = Date.now() - timerStart;
    const afterTimer = await page.evaluate(() => window.__bench.getSummary());
    const perfAfter = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
    const domCountersAfter = await cdp.send('Memory.getDOMCounters').catch(() => null);

    const scroll = await page.evaluate(async () => {
      const scroller = document.scrollingElement ?? document.documentElement;
      const frames = [];
      let last = performance.now();
      const start = performance.now();
      while (performance.now() - start < 2_500) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const now = performance.now();
        frames.push(now - last);
        last = now;
        scroller.scrollTop += 55;
        if (scroller.scrollTop + window.innerHeight >= scroller.scrollHeight - 2) {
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
    await page.waitForTimeout(200);
    const afterScroll = await collectMetrics(page);
    const elapsedMs = Date.now() - started;
    await context.close();

    const task = (perfAfter.TaskDuration ?? 0) - (perfBefore.TaskDuration ?? 0);
    const script = (perfAfter.ScriptDuration ?? 0) - (perfBefore.ScriptDuration ?? 0);
    const layoutDur = (perfAfter.LayoutDuration ?? 0) - (perfBefore.LayoutDuration ?? 0);
    const styleDur = (perfAfter.RecalcStyleDuration ?? 0) - (perfBefore.RecalcStyleDuration ?? 0);
    runs.push({
      iteration,
      elapsedMs,
      initial,
      timer: {
        windowMs: timerWindowMs,
        ...afterTimer,
        taskMs: task * 1000,
        scriptMs: script * 1000,
        layoutMs: layoutDur * 1000,
        styleMs: styleDur * 1000,
        taskFraction: task * 1000 / timerWindowMs,
        scriptFraction: script * 1000 / timerWindowMs,
      },
      scroll,
      afterScroll: {
        dom: afterScroll.dom,
        memory: afterScroll.memory,
        longTasks: afterScroll.longTasks.length,
      },
      domCounters: domCountersBefore && domCountersAfter
        ? {
            nodesDelta: domCountersAfter.nodes - domCountersBefore.nodes,
            listenersDelta: domCountersAfter.jsEventListeners - domCountersBefore.jsEventListeners,
          }
        : null,
      longTasksDuringLoad: initial.longTasks.length,
      longTasksTotal: afterScroll.longTasks.length,
    });
  }

  const pick = (fn) => median(runs.map(fn).filter((value) => value !== null && value !== undefined));
  const summary = {
    count,
    layout,
    iterations: runs.length,
    load: {
      ttfb: pick((run) => run.initial.nav?.ttfb),
      dcl: pick((run) => run.initial.nav?.domContentLoaded),
      load: pick((run) => run.initial.nav?.load),
      harnessReady: pick((run) => run.initial.bench?.readyAt),
      fcp: pick((run) => run.initial.fcp),
      lcp: pick((run) => run.initial.lcp),
      cls: pick((run) => run.initial.cls),
      longTasks: pick((run) => run.initial.longTasks.length),
      longTaskMs: pick((run) => run.initial.longTasks.reduce((sum, task) => sum + task.duration, 0)),
      scriptBytes: pick((run) => run.initial.resources.filter((r) => r.type === 'script').reduce((sum, r) => sum + r.decodedBodySize, 0)),
      cssBytes: pick((run) => run.initial.resources.filter((r) => r.type === 'link' || r.name.endsWith('.css')).reduce((sum, r) => sum + r.decodedBodySize, 0)),
      totalTransfer: pick((run) => run.initial.resources.reduce((sum, r) => sum + r.transferSize, 0)),
      heap: pick((run) => run.initial.memory?.usedJSHeapSize),
      domNodes: pick((run) => run.initial.dom.nodes),
      cardNodes: pick((run) => run.initial.dom.cardNodes),
      cards: pick((run) => run.initial.dom.cards),
      images: pick((run) => run.initial.dom.images),
      imagesLoaded: pick((run) => run.initial.dom.imagesLoaded),
      imagesFailed: pick((run) => run.initial.dom.imagesFailed),
      fallbackBadges: pick((run) => run.initial.dom.fallbackBadges),
      bodyHeight: pick((run) => run.initial.dom.bodyHeight),
      firstCardHeight: pick((run) => run.initial.dom.firstCardHeight),
      gridTemplateColumns: runs[0]?.initial.dom.gridTemplateColumns ?? null,
    },
    timer5s: {
      commits: pick((run) => run.timer.commits),
      renderCalls: pick((run) => run.timer.renderCalls),
      updatedCards: pick((run) => run.timer.updatedCards),
      minCardUpdates: pick((run) => run.timer.minCardUpdateCount),
      maxCardUpdates: pick((run) => run.timer.maxCardUpdateCount),
      mutationBatches: pick((run) => run.timer.mutationBatches),
      mutationRecords: pick((run) => run.timer.mutationRecords),
      mutatedCards: pick((run) => run.timer.mutatedCards),
      minCardMutationBatches: pick((run) => run.timer.minCardMutationBatches),
      maxCardMutationBatches: pick((run) => run.timer.maxCardMutationBatches),
      actualMs: pick((run) => run.timer.totalActualMs),
      taskMs: pick((run) => run.timer.taskMs),
      scriptMs: pick((run) => run.timer.scriptMs),
      layoutMs: pick((run) => run.timer.layoutMs),
      styleMs: pick((run) => run.timer.styleMs),
      taskFraction: pick((run) => run.timer.taskFraction),
      scriptFraction: pick((run) => run.timer.scriptFraction),
      nodesDelta: pick((run) => run.domCounters?.nodesDelta ?? null),
      listenersDelta: pick((run) => run.domCounters?.listenersDelta ?? null),
    },
    scroll: {
      frames: pick((run) => run.scroll.frames),
      p50: pick((run) => run.scroll.p50),
      p95: pick((run) => run.scroll.p95),
      max: pick((run) => run.scroll.max),
      over16: pick((run) => run.scroll.over16),
      over33: pick((run) => run.scroll.over33),
      over50: pick((run) => run.scroll.over50),
      longTasksTotal: pick((run) => run.longTasksTotal),
      imagesLoadedAfterScroll: pick((run) => run.afterScroll.dom.imagesLoaded),
      imagesFailedAfterScroll: pick((run) => run.afterScroll.dom.imagesFailed),
      heapAfter: pick((run) => run.afterScroll.memory?.usedJSHeapSize),
    },
  };

  return { summary, runs };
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

const output = { base: BASE, generatedAt: new Date().toISOString(), scenarios: [] };
for (const count of COUNTS) {
  for (const layout of LAYOUTS) {
    console.log(`run count=${count} layout=${layout}`);
    const result = await runScenario(browser, count, layout);
    output.scenarios.push(result.summary);
    console.log(JSON.stringify(result.summary));
  }
}
await browser.close();
writeFileSync(OUT, JSON.stringify(output, null, 2));
console.log(`wrote ${OUT}`);
