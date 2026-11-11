import { chromium } from 'playwright';

const BASE = process.env.BENCH_BASE ?? 'http://127.0.0.1:4183/';
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const cdp = await context.newCDPSession(page);
await cdp.send('DOM.enable');
await cdp.send('CSS.enable');
await cdp.send('Performance.enable');
const sheets = [];
cdp.on('CSS.styleSheetAdded', (event) => {
  sheets.push({
    styleSheetId: event.header.styleSheetId,
    sourceURL: event.header.sourceURL,
    length: event.header.length,
    startLine: event.header.startLine,
  });
});
await cdp.send('CSS.startRuleUsageTracking');
await page.goto(BASE, { waitUntil: 'load', timeout: 60_000 });
await page.waitForSelector('.arb-card', { timeout: 30_000 });
await page.waitForTimeout(2_000);
const { ruleUsage } = await cdp.send('CSS.stopRuleUsageTracking');
const perf = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));

const bySheet = new Map();
for (const rule of ruleUsage) {
  const entry = bySheet.get(rule.styleSheetId) ?? { used: 0, unused: 0, rules: 0, usedRules: 0 };
  const length = Math.max(0, rule.endOffset - rule.startOffset);
  if (rule.used) {
    entry.used += length;
    entry.usedRules += 1;
  } else {
    entry.unused += length;
  }
  entry.rules += 1;
  bySheet.set(rule.styleSheetId, entry);
}

const sheetSummary = sheets.map((sheet) => {
  const usage = bySheet.get(sheet.styleSheetId) ?? { used: 0, unused: 0, rules: 0, usedRules: 0 };
  return {
    sourceURL: sheet.sourceURL,
    headerLength: sheet.length,
    rules: usage.rules,
    usedRules: usage.usedRules,
    usedBytes: usage.used,
    unusedBytes: usage.unused,
    coveragePercent: usage.used + usage.unused > 0 ? Math.round((usage.used / (usage.used + usage.unused)) * 1000) / 10 : null,
  };
});

const styles = await page.evaluate(() => {
  const card = document.querySelector('.arb-card');
  const grid = document.querySelector('.cards-grid');
  const cardStyle = card ? getComputedStyle(card) : null;
  const gridStyle = grid ? getComputedStyle(grid) : null;
  return {
    card: cardStyle ? {
      display: cardStyle.display,
      minHeight: cardStyle.minHeight,
      padding: cardStyle.padding,
      border: cardStyle.border,
      borderRadius: cardStyle.borderRadius,
      background: cardStyle.backgroundImage,
      boxShadow: cardStyle.boxShadow,
      transition: cardStyle.transition,
      willChange: cardStyle.willChange,
      contentVisibility: cardStyle.contentVisibility,
      contain: cardStyle.contain,
    } : null,
    grid: gridStyle ? {
      display: gridStyle.display,
      gridTemplateColumns: gridStyle.gridTemplateColumns,
      gap: gridStyle.gap,
    } : null,
    cardCount: document.querySelectorAll('.arb-card').length,
    imageStyles: [...document.querySelectorAll('.arb-card img')].slice(0, 2).map((img) => {
      const style = getComputedStyle(img);
      return { width: style.width, height: style.height, objectFit: style.objectFit, loading: img.loading };
    }),
  };
});

console.log(JSON.stringify({
  base: BASE,
  sheets: sheetSummary,
  totals: {
    usedBytes: sheetSummary.reduce((sum, sheet) => sum + sheet.usedBytes, 0),
    unusedBytes: sheetSummary.reduce((sum, sheet) => sum + sheet.unusedBytes, 0),
    coveragePercent: (() => {
      const used = sheetSummary.reduce((sum, sheet) => sum + sheet.usedBytes, 0);
      const unused = sheetSummary.reduce((sum, sheet) => sum + sheet.unusedBytes, 0);
      return used + unused > 0 ? Math.round((used / (used + unused)) * 1000) / 10 : null;
    })(),
  },
  perf: {
    RecalcStyleCount: perf.RecalcStyleCount,
    LayoutCount: perf.LayoutCount,
    LayoutDuration: perf.LayoutDuration,
    RecalcStyleDuration: perf.RecalcStyleDuration,
    ScriptDuration: perf.ScriptDuration,
    TaskDuration: perf.TaskDuration,
  },
  styles,
}, null, 2));

await context.close();
await browser.close();
