import { chromium } from 'playwright';

const BASE = process.env.BENCH_BASE ?? 'http://127.0.0.1:4183/';
const browser = await chromium.launch({
  headless: true,
  args: ['--enable-precise-memory-info', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addInitScript(() => {
  try { localStorage.setItem('p756:tour:v1:bench-user', 'done'); } catch {}
});
const page = await context.newPage();
const cdp = await context.newCDPSession(page);
await cdp.send('Performance.enable');
await page.goto(BASE, { waitUntil: 'load' });
await page.waitForSelector('.arb-card');
await page.waitForTimeout(800);
const expand = await page.evaluate(async () => {
  let clicks = 0;
  while (clicks < 20) {
    const button = [...document.querySelectorAll('.results-footer .btn')].find((entry) => entry.textContent?.includes('Показать ещё'));
    if (!button) break;
    button.click();
    clicks += 1;
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return { clicks, cards: document.querySelectorAll('.arb-card').length, nodes: document.querySelectorAll('*').length };
});
const perfBefore = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
const open = await page.evaluate(async () => {
  const button = document.querySelector('[data-tour="filters-trigger"]');
  if (!button) return null;
  const start = performance.now();
  button.click();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return {
    elapsed: performance.now() - start,
    drawerNodes: document.querySelectorAll('.filters-drawer *').length,
    totalNodes: document.querySelectorAll('*').length,
    preview: document.querySelector('.filters-apply-count')?.textContent ?? null,
  };
});
const perfAfterOpen = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
const game = await page.evaluate(async () => {
  const buttons = [...document.querySelectorAll('.filters-game-card')];
  if (buttons.length < 2) return null;
  const button = buttons[1];
  const start = performance.now();
  button.click();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return {
    elapsed: performance.now() - start,
    preview: document.querySelector('.filters-apply-count')?.textContent ?? null,
    activeGame: button.className,
  };
});
const source = await page.evaluate(async () => {
  const card = document.querySelector('.filters-source-card');
  if (!card) return null;
  const start = performance.now();
  card.click();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return {
    elapsed: performance.now() - start,
    preview: document.querySelector('.filters-apply-count')?.textContent ?? null,
  };
});
const apply = await page.evaluate(async () => {
  const button = document.querySelector('.filters-apply');
  if (!button) return null;
  const start = performance.now();
  button.click();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return {
    elapsed: performance.now() - start,
    cards: document.querySelectorAll('.arb-card').length,
    cardsTotal: document.querySelectorAll('.arb-card').length,
    drawer: Boolean(document.querySelector('.filters-drawer')),
    nodes: document.querySelectorAll('*').length,
    footer: document.querySelector('.results-footer span')?.textContent ?? null,
  };
});
const perfAfter = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
const metrics = (before, after) => ({
  taskMs: ((after.TaskDuration ?? 0) - (before.TaskDuration ?? 0)) * 1000,
  scriptMs: ((after.ScriptDuration ?? 0) - (before.ScriptDuration ?? 0)) * 1000,
  layoutMs: ((after.LayoutDuration ?? 0) - (before.LayoutDuration ?? 0)) * 1000,
});
console.log(JSON.stringify({
  expand,
  open,
  openMetrics: metrics(perfBefore, perfAfterOpen),
  game,
  source,
  apply,
  totalMetrics: metrics(perfBefore, perfAfter),
}, null, 2));
await context.close();
await browser.close();
