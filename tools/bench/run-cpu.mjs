import { chromium } from 'playwright';

const URL = process.env.BENCH_URL ?? 'http://127.0.0.1:5175/?count=100&layout=grid';
const DURATION = Number(process.env.BENCH_CPU_MS ?? 5_000);

const browser = await chromium.launch({
  headless: true,
  args: [
    '--enable-precise-memory-info',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ],
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const cdp = await context.newCDPSession(page);
await cdp.send('Profiler.enable');
await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
await page.goto(URL, { waitUntil: 'load', timeout: 60_000 });
await page.waitForFunction(() => window.__bench?.ready === true, { timeout: 30_000 });
await page.waitForTimeout(500);
await page.evaluate(() => window.__bench.resetUpdates());
await cdp.send('Profiler.start');
const wallStart = Date.now();
await page.waitForTimeout(DURATION);
const wall = Date.now() - wallStart;
const { profile } = await cdp.send('Profiler.stop');
const summary = await page.evaluate(() => window.__bench.getSummary());

const byNode = new Map();
for (const node of profile.nodes) {
  const frame = node.callFrame;
  const key = `${frame.functionName || '(anonymous)'} @ ${frame.url || 'native'}:${frame.lineNumber + 1}`;
  const entry = byNode.get(key) ?? { key, hits: 0, selfMs: 0 };
  entry.hits += node.hitCount ?? 0;
  entry.selfMs += (node.hitCount ?? 0) * (profile.samples?.length ? 0.5 : 1);
  byNode.set(key, entry);
}
const totalSamples = profile.samples?.length ?? 0;
const totalHits = [...byNode.values()].reduce((sum, entry) => sum + entry.hits, 0);
const top = [...byNode.values()]
  .sort((a, b) => b.hits - a.hits)
  .slice(0, 25)
  .map((entry) => ({
    function: entry.key,
    hits: entry.hits,
    selfMs: Math.round(entry.selfMs * 10) / 10,
    share: totalHits ? Math.round((entry.hits / totalHits) * 1000) / 10 : 0,
  }));

console.log(JSON.stringify({
  url: URL,
  wallMs: wall,
  samples: totalSamples,
  durationMs: profile.endTime - profile.startTime,
  summary,
  top,
}, null, 2));
await context.close();
await browser.close();
