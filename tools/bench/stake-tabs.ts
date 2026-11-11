#!/usr/bin/env node
/**
 * Read-only Stake benchmark: three permanent live tabs vs three page.goto per
 * cycle.
 *
 * The browser uses a temp copy of data/profiles/stake-live-en2. The production
 * profile is never opened. If a Cloudflare/Kasada challenge is shown, the
 * benchmark stops and reports BLOCKED; it does not solve or bypass it.
 *
 * Usage:
 *   npx tsx tools/bench/stake-tabs.ts [profileDir] [cycles]
 */
import { chromium, type BrowserContext, type Page } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  stakeLiveDomRowToRow,
  stakeLiveRowsToQuotes,
  type StakeLiveDomRow,
  type StakeRow,
} from '../../packages/backend/src/sources/stake.ts';
import { minimizeScraperWindow, scraperWindowArgs } from '../../packages/backend/src/session/window.ts';

const SPORTS = ['counter-strike', 'dota-2', 'league-of-legends'] as const;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const profileDir = resolve(process.argv[2] ?? 'C:/Users/Den/AppData/Local/Temp/opencode/bench-profiles/stake-live-en2');
const cycles = Math.max(1, Number(process.argv[3] ?? 2));
const SETTLE_MS = Number(process.env.SCRAPE_STAKE_LIVE_SETTLE_MS ?? 1200);

interface PageRead {
  sport: string;
  rows: number;
  oddsCells: number;
  quotes: number;
  sample: { title: string; competitors: string[]; odds: Array<{ label: string; price: number }> } | null;
}

interface CycleResult {
  mode: 'current-goto' | 'persistent-read';
  cycle: number;
  totalMs: number;
  gotoMs: number;
  gateMs: number;
  waitMs: number;
  settleMs: number;
  readMs: number;
  pages: PageRead[];
  gate: string | null;
}

function detectStakeGateInPage(): string | null {
  const text = (document.body?.innerText ?? '').slice(0, 3000);
  if (/just a moment|performing security verification|verify you are human|checking your browser|security check|are you a robot|выполнение проверки безопасности|один момент|проверка безопасности|подтвердите, что вы человек|проверяем, что вы не робот/i.test(text)) {
    return 'Cloudflare security check';
  }
  if (document.querySelector('#challenge-form, .cf-turnstile, #cf-challenge-running, #challenge-stage, iframe[src*="challenges.cloudflare.com"]')) {
    return 'Cloudflare challenge';
  }
  return null;
}

async function stakeGate(page: Page): Promise<string | null> {
  for (const frame of page.frames()) {
    const marker = await frame.evaluate(detectStakeGateInPage as never).catch(() => null);
    if (marker) return marker as string;
  }
  return null;
}

/** Exact copy of the production page-side live-row reader. */
function readLiveRows(): StakeLiveDomRow[] {
  const rows: StakeLiveDomRow[] = [];
  for (const preview of document.querySelectorAll('[data-testid="fixture-preview"]')) {
    const element = preview as HTMLElement;
    const text = (element.innerText ?? '').replace(/\s+/g, ' ').trim();
    const badges = [...element.querySelectorAll('.badge')].map((badge) =>
      (badge.textContent ?? '').replace(/\s+/g, ' ').trim(),
    );
    const isLive =
      badges.some((badge) => /^(?:Лайв|Live)$/i.test(badge)) ||
      /(?:^|\s)(?:Лайв|Live)(?:\s|$)/i.test(text);
    if (!isLive) continue;

    const anchor =
      element.querySelector('a[href*="/sports/"]') ??
      element.parentElement?.querySelector('a[href*="/sports/"]');
    const href = anchor?.getAttribute('href') ?? '';
    if (!href) continue;

    const competitors: string[] = [];
    for (const group of element.querySelectorAll('[role="group"][aria-label]')) {
      const label = (group.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
      if (label && !competitors.includes(label)) competitors.push(label);
    }
    if (competitors.length < 2) {
      for (const outcome of element.querySelectorAll('[data-testid="fixture-outcome"][aria-label]')) {
        const label = (outcome.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
        if (label && !competitors.includes(label)) competitors.push(label);
      }
    }

    const odds = [...element.querySelectorAll('[data-testid="fixture-odds"]')]
      .map((node) => {
        const price = Number((node.textContent ?? '').replace(/\s+/g, '').replace(',', '.'));
        const button = node.closest('[data-testid="fixture-outcome"]');
        const label = (button?.getAttribute('aria-label') ?? button?.textContent ?? '')
          .replace(/\s+/g, ' ')
          .trim();
        return { label, price };
      })
      .filter((odd) => Number.isFinite(odd.price) && odd.price > 1);

    const firstOutcome = element.querySelector('[data-testid="fixture-outcome"]');
    const marketName =
      (firstOutcome?.parentElement?.previousElementSibling?.textContent ?? '')
        .replace(/\s+/g, ' ')
        .trim() || null;
    const periodMatch =
      /(\d+)\s*[- ]?\s*(?:я|й|ая)\s+карта|(\d+)(?:st|nd|rd|th)?\s+(?:map|game)/i.exec(text);
    const period = periodMatch
      ? periodMatch[0].replace(/\s+/g, ' ').trim()
      : null;

    let title = '';
    const srOnly = (anchor?.querySelector('.sr-only')?.textContent ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    if (/\s+-\s+/.test(srOnly)) {
      title = srOnly;
    } else {
      const parentText = (element.parentElement?.innerText ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      const prefix = /^(.+?)\s+(?:Лайв|Live)\b/i.exec(parentText);
      if (prefix) title = (prefix[1] ?? '').replace(/\s+/g, ' ').trim();
    }

    rows.push({ href, text, competitors, odds, marketName, period, title });
  }
  return rows;
}

function rowsToQuotes(rows: StakeLiveDomRow[], sport: string, now: Date) {
  const parsed = rows
    .map((row) => stakeLiveDomRowToRow(row))
    .filter((row): row is StakeRow => row !== null);
  return stakeLiveRowsToQuotes(parsed, sport, now);
}

async function waitForLiveMarkers(page: Page): Promise<{ waitMs: number }> {
  const started = Date.now();
  await page
    .waitForFunction(
      () => {
        if (document.querySelector('[data-testid="fixture-preview"]')) return true;
        const text = document.body?.innerText ?? '';
        return /Результаты в режиме лайв недоступны|no live (?:events|results)|no events/i.test(text);
      },
      undefined,
      { timeout: 20_000 },
    )
    .catch(() => undefined);
  return { waitMs: Date.now() - started };
}

const context: BrowserContext = await chromium.launchPersistentContext(profileDir, {
  headless: false,
  viewport: null,
  locale: 'ru-RU',
  userAgent: UA,
  args: [
    '--disable-blink-features=AutomationControlled',
    '--no-sandbox',
    '--window-size=1400,1000',
    ...scraperWindowArgs(),
  ],
});
const pages: Page[] = [];
const cold: Array<Record<string, unknown>> = [];
let blocked: string | null = null;

try {
  for (let i = 0; i < SPORTS.length; i += 1) {
    const sport = SPORTS[i]!;
    const page = i === 0 ? context.pages()[0] ?? await context.newPage() : await context.newPage();
    await minimizeScraperWindow(page);
    pages.push(page);
    const started = Date.now();
    await page.goto(`https://stake.com/ru/sports/live/${sport}`, {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });
    const gotoMs = Date.now() - started;
    const gate = await stakeGate(page);
    if (gate) {
      blocked = `${gate} on ${sport}`;
      cold.push({ sport, gotoMs, gate, blocked: true });
      break;
    }
    const wait = await waitForLiveMarkers(page);
    await page.waitForTimeout(SETTLE_MS);
    const readStarted = Date.now();
    const rows = await page.evaluate(readLiveRows);
    const readMs = Date.now() - readStarted;
    const quotes = rowsToQuotes(rows, sport, new Date());
    cold.push({
      sport,
      gotoMs,
      gate: null,
      waitMs: wait.waitMs,
      settleMs: SETTLE_MS,
      readMs,
      rows: rows.length,
      quotes: quotes.length,
      url: page.url(),
    });
  }

  if (blocked) {
    console.log(JSON.stringify({ event: 'blocked', reason: blocked, profileDir, cold }));
  } else {
    const current: CycleResult[] = [];
    const persistent: CycleResult[] = [];

    for (let cycle = 0; cycle < cycles; cycle += 1) {
      const cycleStarted = Date.now();
      let gotoMs = 0;
      let gateMs = 0;
      let waitMs = 0;
      let settleMs = 0;
      let readMs = 0;
      const pageReads: PageRead[] = [];
      let cycleGate: string | null = null;
      for (let i = 0; i < SPORTS.length; i += 1) {
        const page = pages[i]!;
        const sport = SPORTS[i]!;
        const gotoStarted = Date.now();
        await page.goto(`https://stake.com/ru/sports/live/${sport}`, {
          waitUntil: 'domcontentloaded',
          timeout: 60_000,
        });
        gotoMs += Date.now() - gotoStarted;
        const gateStarted = Date.now();
        const gate = await stakeGate(page);
        gateMs += Date.now() - gateStarted;
        if (gate) {
          cycleGate = `${gate} on ${sport}`;
          break;
        }
        const wait = await waitForLiveMarkers(page);
        waitMs += wait.waitMs;
        const settleStarted = Date.now();
        await page.waitForTimeout(SETTLE_MS);
        settleMs += Date.now() - settleStarted;
        const readStarted = Date.now();
        const rows = await page.evaluate(readLiveRows);
        readMs += Date.now() - readStarted;
        pageReads.push({
          sport,
          rows: rows.length,
          oddsCells: rows.reduce((sum, row) => sum + row.odds.length, 0),
          quotes: rowsToQuotes(rows, sport, new Date()).length,
          sample: rows[0]
            ? { title: rows[0].title ?? '', competitors: rows[0].competitors, odds: rows[0].odds }
            : null,
        });
      }
      current.push({
        mode: 'current-goto',
        cycle: cycle + 1,
        totalMs: Date.now() - cycleStarted,
        gotoMs,
        gateMs,
        waitMs,
        settleMs,
        readMs,
        pages: pageReads,
        gate: cycleGate,
      });
      if (cycleGate) {
        blocked = cycleGate;
        break;
      }

      const warmStarted = Date.now();
      const reads = await Promise.all(
        pages.map(async (page, index) => {
          const readStarted = Date.now();
          const rows = await page.evaluate(readLiveRows);
          return {
            sport: SPORTS[index]!,
            rows: rows.length,
            oddsCells: rows.reduce((sum, row) => sum + row.odds.length, 0),
            quotes: rowsToQuotes(rows, SPORTS[index]!, new Date()).length,
            sample: rows[0]
              ? { title: rows[0].title ?? '', competitors: rows[0].competitors, odds: rows[0].odds }
              : null,
            readMs: Date.now() - readStarted,
          };
        }),
      );
      persistent.push({
        mode: 'persistent-read',
        cycle: cycle + 1,
        totalMs: Date.now() - warmStarted,
        gotoMs: 0,
        gateMs: 0,
        waitMs: 0,
        settleMs: 0,
        readMs: reads.reduce((sum, read) => sum + read.readMs, 0),
        pages: reads.map(({ sport, rows, oddsCells, quotes, sample }) => ({ sport, rows, oddsCells, quotes, sample })),
        gate: null,
      });
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 500));
    }

    console.log(JSON.stringify({
      event: 'summary',
      generatedAt: new Date().toISOString(),
      profileDir,
      cycles,
      settleMs: SETTLE_MS,
      cold,
      current,
      persistent,
      blocked,
    }));
  }
} finally {
  await context.close().catch(() => undefined);
}
