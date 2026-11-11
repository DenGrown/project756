#!/usr/bin/env node
/**
 * Read-only Winline benchmark: current tab/scroll pass vs reading an already
 * hydrated persistent page, plus a MutationObserver probe for live odds.
 *
 * The browser uses a temp copy of data/profiles/winline-live-en2. The
 * production profile is never opened. A visible anti-bot challenge stops the
 * benchmark as BLOCKED; it is not solved or bypassed.
 *
 * Usage:
 *   npx tsx tools/bench/winline-persistent.ts [profileDir] [cycles]
 */
import { chromium, type BrowserContext, type Page } from 'playwright';
import { resolve } from 'node:path';
import {
  extractWinlineCards,
  parseWinlineCards,
  type WinlineCard,
} from '../../packages/backend/src/sources/winline.ts';
import { parseWinlineLiveCards } from '../../packages/backend/src/sources/winline-live.ts';
import { minimizeScraperWindow, scraperWindowArgs } from '../../packages/backend/src/session/window.ts';

const ESPORTS_URL = 'https://winline.ru/stavki/sport/kibersport';
const LIVE_URL = 'https://winline.ru/stavki/sport/kibersport/live';
const GAMES = [
  { label: 'DOTA 2', game: 'dota-2' },
  { label: 'Counter-Strike', game: 'cs2' },
  { label: 'League of Legends', game: 'lol' },
  { label: 'Valorant', game: 'valorant' },
] as const;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const CHALLENGE =
  /(captcha|recaptcha|hcaptcha|подтвердите,\s*что\s*вы\s*не\s*робот|проверка\s*безопасности|security\s*check|access\s*denied|доступ\s*ограничен|challenge)/i;
const profileDir = resolve(process.argv[2] ?? 'C:/Users/Den/AppData/Local/Temp/opencode/bench-profiles/winline-live-en2');
const cycles = Math.max(1, Number(process.argv[3] ?? 2));
const prematchOnly = process.argv.includes('--prematch-only');

async function bodyText(page: Page, limit = 4000): Promise<string> {
  return page.evaluate(
    (max) => (document.body?.innerText ?? '').replace(/\s+/g, ' ').slice(0, max),
    limit,
  ).catch(() => '');
}

async function assertNoChallenge(page: Page, stage: string): Promise<void> {
  const text = await bodyText(page);
  if (CHALLENGE.test(text)) throw new Error(`BLOCKED: anti-bot challenge during ${stage}`);
}

interface TabRead {
  label: string;
  game: string;
  clickMs: number;
  settleMs: number;
  allClickMs: number;
  scrollMs: number;
  readMs: number;
  cards: number;
  quotes: number;
  cardsList: WinlineCard[];
  scrolls: number;
  missing?: boolean;
}

async function readGameTab(
  page: Page,
  label: string,
  game: string,
  opts: { settleMs: number; scrolls: number; scrollStepMs: number },
): Promise<TabRead> {
  const clickStarted = Date.now();
  const tab = page.getByRole('button', { name: label, exact: true }).first();
  const tabCount = await tab.count().catch(() => 0);
  if (tabCount === 0) {
    return {
      label,
      game,
      clickMs: Date.now() - clickStarted,
      settleMs: 0,
      allClickMs: 0,
      scrollMs: 0,
      readMs: 0,
      cards: 0,
      quotes: 0,
      cardsList: [],
      scrolls: 0,
      missing: true,
    };
  }
  await tab.click({ timeout: 5000 }).catch(() => undefined);
  const clickMs = Date.now() - clickStarted;
  const settleStarted = Date.now();
  await page.waitForTimeout(opts.settleMs);
  const settleMs = Date.now() - settleStarted;
  const allStarted = Date.now();
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')]
      .find((element) => (element.textContent ?? '').trim() === 'Все');
    button?.click();
  }).catch(() => undefined);
  const allClickMs = Date.now() - allStarted;
  const scrollStarted = Date.now();
  if (opts.scrolls > 0) {
    await page.mouse.move(700, 700);
    for (let i = 0; i < opts.scrolls; i += 1) {
      await page.mouse.wheel(0, 1800);
      await page.keyboard.press('End').catch(() => undefined);
      await page.waitForTimeout(opts.scrollStepMs);
    }
  }
  const scrollMs = Date.now() - scrollStarted;
  const readStarted = Date.now();
  const cards = await extractWinlineCards(page, true, game);
  const readMs = Date.now() - readStarted;
  const quotes = parseWinlineCards(cards, new Date());
  return {
    label,
    game,
    clickMs,
    settleMs,
    allClickMs,
    scrollMs,
    readMs,
    cards: cards.length,
    quotes: quotes.length,
    cardsList: cards,
    scrolls: opts.scrolls,
  };
}

async function installObserver(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = { version: 0, mutations: 0, lastAt: 0, startedAt: performance.now() };
    (window as unknown as { __wlObs?: typeof state }).__wlObs = state;
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        const target = mutation.target;
        const element = target.nodeType === Node.TEXT_NODE
          ? (target.parentElement as Element | null)
          : (target as Element);
        if (!element?.closest?.('.event-card')) continue;
        if (!element.closest('.coefficient-button') && !element.closest('.card__market')) continue;
        state.mutations += 1;
        state.version += 1;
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
}

async function observerState(page: Page): Promise<{ version: number; mutations: number; lastAt: number; startedAt: number } | null> {
  return page.evaluate(() => {
    const state = (window as unknown as { __wlObs?: { version: number; mutations: number; lastAt: number; startedAt: number } }).__wlObs;
    return state ?? null;
  });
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
const output: Record<string, unknown> = {
  generatedAt: new Date().toISOString(),
  profileDir,
  cycles,
};

try {
  const page = context.pages()[0] ?? await context.newPage();
  await minimizeScraperWindow(page);
  const prematchStarted = Date.now();
  await page.goto(ESPORTS_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  const gotoMs = Date.now() - prematchStarted;
  await assertNoChallenge(page, 'prematch navigation');
  const selectorStarted = Date.now();
  const rendered = await page.waitForSelector('.event-card', { timeout: 30_000 }).catch(() => null);
  const selectorMs = Date.now() - selectorStarted;
  if (!rendered) {
    await assertNoChallenge(page, 'prematch empty page');
  }

  const tabs: TabRead[] = [];
  for (const game of GAMES) {
    tabs.push(await readGameTab(page, game.label, game.game, {
      settleMs: 1500,
      scrolls: 18,
      scrollStepMs: 250,
    }));
  }
  await page.waitForTimeout(400);
  const currentUniqueCards = new Map<string, WinlineCard>();
  for (const tab of tabs) {
    for (const card of tab.cardsList) currentUniqueCards.set(card.id, card);
  }
  const currentUniqueQuotes = parseWinlineCards([...currentUniqueCards.values()], new Date());
  const preMatchCurrent: Record<string, unknown> = {
    gotoMs,
    selectorMs,
    totalMs: Date.now() - prematchStarted,
    tabs: tabs.map(({ cardsList, ...rest }) => rest),
    cards: tabs.reduce((sum, tab) => sum + tab.cards, 0),
    quotes: tabs.reduce((sum, tab) => sum + tab.quotes, 0),
    uniqueCards: currentUniqueCards.size,
    uniqueQuotes: currentUniqueQuotes.length,
    fixedWaitMs: tabs.reduce((sum, tab) => sum + tab.settleMs + tab.scrollMs + 400, 0),
    scrollSteps: tabs.reduce((sum, tab) => sum + tab.scrolls, 0),
  };

  // Persisted page: read the already hydrated tab without navigation/scroll.
  const inPlace: Array<Record<string, unknown>> = [];
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const started = Date.now();
    const cards = await extractWinlineCards(page, true, GAMES[GAMES.length - 1]!.game);
    const readMs = Date.now() - started;
    inPlace.push({
      cycle: cycle + 1,
      totalMs: Date.now() - started,
      readMs,
      cards: cards.length,
      quotes: parseWinlineCards(cards, new Date()).length,
      url: page.url(),
    });
    await page.waitForTimeout(500);
  }

  // Persisted page with tab switches but no 18-step scroll per tab.
  const switched: TabRead[] = [];
  for (const game of GAMES) {
    switched.push(await readGameTab(page, game.label, game.game, {
      settleMs: 300,
      scrolls: 0,
      scrollStepMs: 0,
    }));
  }

  const switchedUniqueCards = new Map<string, WinlineCard>();
  for (const tab of switched) {
    for (const card of tab.cardsList) switchedUniqueCards.set(card.id, card);
  }
  const switchedUniqueQuotes = parseWinlineCards([...switchedUniqueCards.values()], new Date());
  output.prematch = {
    current: preMatchCurrent,
    inPlace,
    switched: switched.map(({ cardsList, ...rest }) => rest),
    switchedCards: switched.reduce((sum, tab) => sum + tab.cards, 0),
    switchedQuotes: switched.reduce((sum, tab) => sum + tab.quotes, 0),
    switchedUniqueCards: switchedUniqueCards.size,
    switchedUniqueQuotes: switchedUniqueQuotes.length,
  };

  if (prematchOnly) {
    output.live = { skipped: true, reason: '--prematch-only; live route was BLOCKED in an earlier run' };
    output.blocked = null;
    console.log(JSON.stringify(output));
    await context.close().catch(() => undefined);
    process.exit(0);
  }

  const livePage = await context.newPage();
  await minimizeScraperWindow(livePage);
  const liveStarted = Date.now();
  await livePage.goto(LIVE_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  const liveGotoMs = Date.now() - liveStarted;
  await livePage.waitForTimeout(1000);
  await assertNoChallenge(livePage, 'live navigation');
  const liveRendered = await livePage
    .waitForSelector('.event-card', { timeout: 30_000 })
    .catch(() => null);
  if (!liveRendered) await assertNoChallenge(livePage, 'live empty page');
  await livePage.waitForTimeout(1500);
  await livePage.mouse.move(700, 700).catch(() => undefined);
  for (let index = 0; index < 4; index += 1) {
    await livePage.mouse.wheel(0, 1800).catch(() => undefined);
    await livePage.waitForTimeout(200);
  }
  const liveColdReadStarted = Date.now();
  const liveColdCards = await extractWinlineCards(livePage, true, null);
  const liveColdReadMs = Date.now() - liveColdReadStarted;
  const liveCurrent = {
    gotoMs: liveGotoMs,
    coldTotalMs: Date.now() - liveStarted,
    coldCards: liveColdCards.length,
    coldQuotes: parseWinlineLiveCards(liveColdCards, new Date()).length,
    coldReadMs: liveColdReadMs,
    fixedWaitMs: 1000 + 1500 + 4 * 200,
  };

  const liveWarm: Array<Record<string, unknown>> = [];
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const started = Date.now();
    await livePage.waitForTimeout(400);
    const readStarted = Date.now();
    const cards = await extractWinlineCards(livePage, true, null);
    liveWarm.push({
      cycle: cycle + 1,
      totalMs: Date.now() - started,
      readMs: Date.now() - readStarted,
      cards: cards.length,
      quotes: parseWinlineLiveCards(cards, new Date()).length,
    });
    await livePage.waitForTimeout(500);
  }

  await installObserver(livePage);
  const moStarted = Date.now();
  let moDetected = false;
  await livePage.waitForFunction(
    () => ((window as unknown as { __wlObs?: { version: number } }).__wlObs?.version ?? 0) > 0,
    undefined,
    { timeout: 6000, polling: 50 },
  ).then(() => {
    moDetected = true;
  }).catch(() => undefined);
  const moDetectMs = Date.now() - moStarted;
  const moStateAfterWait = await observerState(livePage);
  const moReadStarted = Date.now();
  const moCards = await extractWinlineCards(livePage, true, null);
  const moReadMs = Date.now() - moReadStarted;
  const moStateAfterRead = await observerState(livePage);

  output.live = {
    current: liveCurrent,
    warm: liveWarm,
    observer: {
      detected: moDetected,
      detectMs: moDetectMs,
      beforeRead: moStateAfterWait,
      afterRead: moStateAfterRead,
      readMs: moReadMs,
      cards: moCards.length,
      quotes: parseWinlineLiveCards(moCards, new Date()).length,
    },
  };
  output.blocked = null;
  console.log(JSON.stringify(output));
} catch (error) {
  output.blocked = error instanceof Error ? error.message : String(error);
  console.log(JSON.stringify(output));
} finally {
  await context.close().catch(() => undefined);
}
