import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

const css = readFileSync('packages/frontend/src/index.css', 'utf8');
const cssClasses = new Set();
for (const match of css.matchAll(/\.([A-Za-z_][\w-]*)/g)) cssClasses.add(match[1]);

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addInitScript(() => {
  try { localStorage.setItem('p756:tour:v1:bench-user', 'done'); } catch {}
});
const page = await context.newPage();
await page.goto('http://127.0.0.1:4183/', { waitUntil: 'load' });
await page.waitForSelector('.arb-card');
await page.waitForTimeout(1000);
const beforeExpand = await page.evaluate(() => [...new Set([...document.querySelectorAll('*')].flatMap((el) => [...el.classList]))]);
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
  return { clicks, cards: document.querySelectorAll('.arb-card').length };
});
const expanded = await page.evaluate(() => [...new Set([...document.querySelectorAll('*')].flatMap((el) => [...el.classList]))]);
const afterDrawer = await page.evaluate(async () => {
  document.querySelector('[data-tour="filters-trigger"]')?.click();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return [...new Set([...document.querySelectorAll('*')].flatMap((el) => [...el.classList]))];
});
const list = await context.newPage();
await list.goto('http://127.0.0.1:4183/', { waitUntil: 'load' });
await list.waitForSelector('.arb-card');
await list.waitForTimeout(500);
const beforeToggle = await list.evaluate(() => [...new Set([...document.querySelectorAll('*')].flatMap((el) => [...el.classList]))]);
await list.evaluate(async () => {
  [...document.querySelectorAll('.view-switch-btn')].find((entry) => entry.textContent?.includes('Список'))?.click();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
});
const listClasses = await list.evaluate(() => [...new Set([...document.querySelectorAll('*')].flatMap((el) => [...el.classList]))]);

const summarize = (label, classes) => {
  const present = new Set(classes);
  const missing = [...cssClasses].filter((name) => !present.has(name));
  return {
    label,
    presentClasses: present.size,
    cssClasses: cssClasses.size,
    missingClasses: missing.length,
    missingPercent: Math.round((missing.length / cssClasses.size) * 1000) / 10,
    missingSample: missing.slice(0, 40),
  };
};
const unusedOnPrematch = summarize('prematch-expanded', expanded);
console.log(JSON.stringify({
  expand,
  beforeExpand: summarize('prematch-12', beforeExpand),
  expanded: unusedOnPrematch,
  drawer: summarize('prematch-drawer', afterDrawer),
  list: summarize('list', listClasses),
  beforeToggle: summarize('list-before-toggle', beforeToggle),
}, null, 2));
await browser.close();
