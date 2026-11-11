#!/usr/bin/env node
/**
 * Focused Winline MutationObserver probe on the prematch esports page.
 *
 * The live route was challenged during the main benchmark, so this probe uses
 * the same temp profile on the prematch route only. It measures:
 *  - per-step cost of the current 18 x (wheel + End + 250 ms) scroll;
 *  - whether an already hydrated tab can be re-read in place with full coverage;
 *  - odds-cell MutationObserver changes over an 8 s idle window.
 *
 * No challenge is solved or bypassed.
 *
 * Usage:
 *   npx tsx tools/bench/winline-mo.ts [profileDir]
 */
import { chromium, type BrowserContext, type Page } from 'playwright';
import { resolve } from 'node:path';
import { extractWinlineCards, parseWinlineCards } from '../../packages/backend/src/sources/winline.ts';
import { minimizeScraperWindow, scraperWindowArgs } from '../../packages/backend/src/session/window.ts';

const ESPORTS_URL = 'https://winline.ru/stavki/sport/kibersport';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const CHALLENGE =
  /(captcha|recaptcha|hcaptcha|подтвердите,\s*что\s*вы\s*не\s*робот|проверка\s*безопасности|security\s*check|access\s*denied|доступ\s*ограничен|challenge)/i;
const profileDir = resolve(process.argv[2] ?? 'C:/Users/Den/AppData/Local/Temp/opencode/bench-profiles/winline-live-en2');

async function bodyText(page: Page): Promise<string> {
  return page.evaluate(() => (document.body?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 4000)).catch(() => '');
}

const context: BrowserContext = await chromium.launchPersistentContext(profileDir, {
  headless: false,
  viewport: { width: 1400, height: 1000 },
  userAgent: UA,
  locale: 'ru-RU',
  args: [
    '--disable-blink-features=AutomationControlled',
    '--no-sandbox',
    '--window-size=1400,1000',
    ...scraperWindowArgs(),
  ],
});

const output: Record<string, unknown> = { generatedAt: new Date().toISOString(), profileDir };

try {
  const page = context.pages()[0] ?? await context.newPage();
  await minimizeScraperWindow(page);
  const started = Date.now();
  await page.goto(ESPORTS_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  const gotoMs = Date.now() - started;
  if (CHALLENGE.test(await bodyText(page))) throw new Error('BLOCKED: anti-bot challenge on prematch');
  const selectorStarted = Date.now();
  const rendered = await page.waitForSelector('.event-card', { timeout: 30_000 }).catch(() => null);
  const selectorMs = Date.now() - selectorStarted;
  if (!rendered) {
    if (CHALLENGE.test(await bodyText(page))) throw new Error('BLOCKED: anti-bot challenge on empty prematch');
    throw new Error('no .event-card rendered');
  }

  const tab = page.getByRole('button', { name: 'Counter-Strike', exact: true }).first();
  const clickStarted = Date.now();
  if ((await tab.count()) > 0) await tab.click({ timeout: 5000 }).catch(() => undefined);
  const clickMs = Date.now() - clickStarted;
  await page.waitForTimeout(1500);
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')]
      .find((element) => (element.textContent ?? '').trim() === 'Все');
    button?.click();
  }).catch(() => undefined);

  await page.evaluate(() => {
    const state = {
      version: 0,
      mutations: 0,
      allMutations: 0,
      firstAt: 0,
      lastAt: 0,
      startedAt: performance.now(),
    };
    (window as unknown as { __wlMo?: typeof state }).__wlMo = state;
    const observer = new MutationObserver((mutations) => {
      state.allMutations += mutations.length;
      for (const mutation of mutations) {
        const target = mutation.target;
        const element = target.nodeType === Node.TEXT_NODE
          ? (target.parentElement as Element | null)
          : (target as Element);
        if (!element?.closest?.('.event-card')) continue;
        if (!element.closest('.coefficient-button') && !element.closest('.card__market')) continue;
        state.version += 1;
        state.mutations += 1;
        if (state.firstAt === 0) state.firstAt = performance.now();
        state.lastAt = performance.now();
      }
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class'],
    });
  });

  const steps: Array<{ wheelMs: number; endMs: number; waitMs: number; cards: number }> = [];
  await page.mouse.move(700, 700);
  for (let i = 0; i < 18; i += 1) {
    const wheelStarted = Date.now();
    await page.mouse.wheel(0, 1800);
    const wheelMs = Date.now() - wheelStarted;
    const endStarted = Date.now();
    await page.keyboard.press('End').catch(() => undefined);
    const endMs = Date.now() - endStarted;
    const waitStarted = Date.now();
    await page.waitForTimeout(250);
    const waitMs = Date.now() - waitStarted;
    const cards = await page.evaluate(() => document.querySelectorAll('.event-card').length);
    steps.push({ wheelMs, endMs, waitMs, cards });
  }
  await page.waitForTimeout(400);
  const readStarted = Date.now();
  const hydratedCards = await extractWinlineCards(page, true, 'cs2');
  const hydratedReadMs = Date.now() - readStarted;
  const hydratedQuotes = parseWinlineCards(hydratedCards, new Date());

  const idleStarted = Date.now();
  let detected = false;
  await page.waitForFunction(
    () => ((window as unknown as { __wlMo?: { version: number } }).__wlMo?.version ?? 0) > 0,
    undefined,
    { timeout: 8000, polling: 50 },
  ).then(() => {
    detected = true;
  }).catch(() => undefined);
  const detectMs = Date.now() - idleStarted;
  const moBeforeRead = await page.evaluate(() => (window as unknown as { __wlMo?: unknown }).__wlMo ?? null);
  const moReadStarted = Date.now();
  const moCards = await extractWinlineCards(page, true, 'cs2');
  const moReadMs = Date.now() - moReadStarted;
  const moAfterRead = await page.evaluate(() => (window as unknown as { __wlMo?: unknown }).__wlMo ?? null);

  output.prematch = {
    gotoMs,
    selectorMs,
    clickMs,
    settleMs: 1500,
    scroll: {
      steps: steps.length,
      totalMs: steps.reduce((sum, step) => sum + step.wheelMs + step.endMs + step.waitMs, 0),
      wheelMs: steps.reduce((sum, step) => sum + step.wheelMs, 0),
      endMs: steps.reduce((sum, step) => sum + step.endMs, 0),
      waitMs: steps.reduce((sum, step) => sum + step.waitMs, 0),
      cardsPerStep: steps.map((step) => step.cards),
      stepDetails: steps,
    },
    hydratedRead: {
      readMs: hydratedReadMs,
      cards: hydratedCards.length,
      quotes: hydratedQuotes.length,
    },
    observer: {
      detected,
      detectMs,
      beforeRead: moBeforeRead,
      afterRead: moAfterRead,
      readMs: moReadMs,
      cards: moCards.length,
    },
    blocked: null,
    totalMs: Date.now() - started,
  };
  console.log(JSON.stringify(output));
} catch (error) {
  output.prematch = { blocked: error instanceof Error ? error.message : String(error) };
  console.log(JSON.stringify(output));
} finally {
  await context.close().catch(() => undefined);
}
