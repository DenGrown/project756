import { chromium, type BrowserContext, type Page } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RawQuote } from '../domain/types.js';
import { playwrightProxy, resolveBrowserProxy } from '../net/proxy.js';
import {
  assetBlockingEnabled,
  assetBlockingLaunchArgs,
  installAssetBlocking,
} from '../session/asset-blocking.js';
import { minimizeScraperWindow, scraperWindowArgs, showScraperWindow } from '../session/window.js';
import {
  extractWinlineCards,
  looksCyber,
  winlineGame,
  winlineSport,
  type WinlineCard,
} from './winline.js';

/**
 * Winline live esports.
 *
 * The live esports tab is a shareable route:
 *   https://winline.ru/stavki/sport/kibersport/live
 * (the generic "Live сейчас" page at /live and the reduced live widget at
 * /live/sport/kibersport only expose the featured subset; the direct esports
 * live route renders every live card, grouped by game).
 *
 * Odds are not available over HTTP, so the reader uses one Chromium tab,
 * exactly like the prematch Winline adapter. It must not share the prematch
 * profile while that worker is running: two Chromium processes cannot open
 * the same user-data directory. The live reader therefore defaults to its own
 * profile (`winline-live-en`) and accepts an explicit override.
 */

const PROFILE_ROOT = resolve(process.env.SCRAPE_PROFILE_DIR ?? './data/profiles');
const LIVE_URL = 'https://winline.ru/stavki/sport/kibersport/live';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const CHALLENGE =
  /(captcha|recaptcha|hcaptcha|подтвердите,\s*что\s*вы\s*не\s*робот|проверка\s*безопасности|security\s*check|access\s*denied|доступ\s*ограничен|challenge)/i;

export interface WinlineLiveReaderOptions {
  /** Absolute path or a name under SCRAPE_PROFILE_DIR. */
  profileDir?: string;
  /** Defaults to WINLINE_LIVE_HEADED=false; headed by default. */
  headed?: boolean;
  /** Initial navigation / card wait budget. */
  timeoutMs?: number;
}

/** A parsed live market, with column positions preserved. */
function liveMarket(card: WinlineCard): {
  roles: Array<'home' | 'draw' | 'away'>;
  values: number[];
} | null {
  const decimal = (text: string | undefined): number | null => {
    if (text === undefined) return null;
    const value = Number(text.replace(',', '.'));
    return Number.isFinite(value) && value > 1 ? value : null;
  };

  const columns = card.oddsColumns;
  if (columns) {
    if (columns.length === 2) {
      const home = decimal(columns[0]);
      const away = decimal(columns[1]);
      if (home === null || away === null) return null;
      return { roles: ['home', 'away'], values: [home, away] };
    }
    if (columns.length === 3) {
      const home = decimal(columns[0]);
      const draw = decimal(columns[1]);
      const away = decimal(columns[2]);
      if (home === null || draw === null || away === null) return null;
      return { roles: ['home', 'draw', 'away'], values: [home, draw, away] };
    }
    return null;
  }

  // Pure tests and older captures may only carry the numeric labels.
  const values = card.odds
    .map((text) => decimal(text))
    .filter((value): value is number => value !== null);
  if (values.length === 3) return { roles: ['home', 'draw', 'away'], values };
  if (values.length === 2) return { roles: ['home', 'away'], values };
  return null;
}

/**
 * Card payload -> live quotes for the full-match winner.
 *
 * Live cards do not publish a kickoff time (the page shows the current map or
 * period, e.g. "2 карта"), so `startTime` is explicitly null instead of being
 * guessed from the live clock. A card whose match market has fewer numeric
 * outcomes than columns (a suspended side) is skipped whole.
 */
export function parseWinlineLiveCards(
  cards: readonly WinlineCard[],
  now: Date,
): RawQuote[] {
  const out: RawQuote[] = [];
  const observedAt = now.toISOString();

  for (const card of cards) {
    if (!card.isLive) continue;
    if (!card.id || card.names.length < 2) continue;
    if (looksCyber(card.names)) continue;

    const sport = winlineSport(card.sportSlug);
    if (sport !== 'esports') continue;

    const market = liveMarket(card);
    if (!market) continue;

    const [home, away] = card.names;
    if (!home || !away) continue;

    const section = card.section ?? null;
    const [sectionGame, sectionLeague] = section?.includes('|')
      ? section.split('|').map((part) => part.trim())
      : [null, null];
    const game = winlineGame(card.game ?? sectionGame);
    const league = sectionLeague || null;
    const declared = market.roles;
    const externalEventId = `winline_${card.id}`;
    const externalMarketId = `${externalEventId}:1x2`;
    const eventUrl = `https://winline.ru/live/event/${card.id}`;

    declared.forEach((role, index) => {
      const value = market.values[index];
      if (value === undefined) return;
      out.push({
        sourceId: 'winline',
        externalEventId,
        externalMarketId,
        externalOutcomeId: `${externalMarketId}:${role}`,
        rawEventTitle: `${home} - ${away}`,
        rawMarketTitle: declared.length === 3 ? 'Match Winner (1X2)' : 'Match Winner (12)',
        rawOutcomeLabel: role === 'home' ? 'Home' : role === 'away' ? 'Away' : 'Draw',
        rawValue: value,
        oddsType: 'decimal',
        side: role === 'away' ? 'no' : 'yes',
        currency: 'RUB',
        commissionRate: 0,
        priceSide: 'ask',
        marketStatus: 'open',
        eventUrl,
        metadata: {
          sport,
          league,
          esportsGame: game,
          startTime: null,
          isLive: true,
          observedAt,
          outcomes: declared,
          competitorName: role === 'draw' ? null : role === 'home' ? home : away,
          winlineEventId: card.id,
          linkParts: {
            section,
            game: card.game ?? sectionGame,
            eventId: card.id,
          },
          livePeriod: card.timeText || null,
          scraped: true,
        },
      });
    });
  }

  return out;
}

export class WinlineLiveReader {
  private ctx: BrowserContext | null = null;
  private page: Page | null = null;
  private loaded = false;

  constructor(private readonly options: WinlineLiveReaderOptions = {}) {}

  private profileDir(): string {
    const configured =
      this.options.profileDir ??
      process.env.WINLINE_LIVE_PROFILE ??
      process.env.WINLINE_LIVE_PROFILE_DIR;
    return configured
      ? resolve(PROFILE_ROOT, configured)
      : resolve(PROFILE_ROOT, 'winline-live-en');
  }

  private async ensurePage(): Promise<Page> {
    if (this.ctx && this.page && !this.page.isClosed()) return this.page;

    const profile = this.profileDir();
    mkdirSync(profile, { recursive: true });
    // Headed off-screen by default: the live page renders more cards in a real
    // window, and a background window is kept alive by the launch flags below.
    const headed =
      this.options.headed ??
      process.env.WINLINE_LIVE_HEADED !== 'false';
    const proxy = playwrightProxy(resolveBrowserProxy('winline', 'winline'));
    const blockAssets = assetBlockingEnabled('winline');
    const ctx = await chromium.launchPersistentContext(profile, {
      headless: !headed,
      viewport: { width: 1500, height: 1100 },
      userAgent: UA,
      locale: 'ru-RU',
      ...(proxy ? { proxy } : {}),
      args: assetBlockingLaunchArgs(blockAssets, [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        '--window-size=1500,1100',
        ...scraperWindowArgs(),
      ]),
    });
    ctx.on('close', () => {
      this.ctx = null;
      this.page = null;
      this.loaded = false;
    });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await installAssetBlocking(page, blockAssets);
    await minimizeScraperWindow(page);
    this.ctx = ctx;
    this.page = page;
    this.loaded = false;
    return page;
  }

  private async bodyText(page: Page, limit = 4000): Promise<string> {
    return page.evaluate(
      (max) => (document.body?.innerText ?? '').replace(/\s+/g, ' ').slice(0, max),
      limit,
    ).catch(() => '');
  }

  private async load(page: Page): Promise<void> {
    const timeout = this.options.timeoutMs ?? 60_000;
    await page.goto(LIVE_URL, { waitUntil: 'domcontentloaded', timeout });
    // Give the SPA a moment, then fail fast on a visible challenge instead of
    // waiting out the full card timeout.
    await page.waitForTimeout(1000);
    const early = await this.bodyText(page);
    if (CHALLENGE.test(early)) {
      await showScraperWindow(page);
      throw new Error(
        'Winline live: anti-bot challenge is shown; manual action is required in the live profile.',
      );
    }
    const rendered = await page.waitForSelector('.event-card', {
      timeout: Math.min(timeout, 30_000),
    }).catch(() => null);
    if (!rendered) {
      const text = await this.bodyText(page);
      if (CHALLENGE.test(text)) {
        await showScraperWindow(page);
        throw new Error(
          'Winline live: anti-bot challenge is shown; manual action is required in the live profile.',
        );
      }
      // A valid but empty live page is not an error: the tab stays open and a
      // later poll will see cards as soon as an event starts.
      return;
    }
    await page.waitForTimeout(1500);
    // Live cards are one short list; a few wheel steps load cards below the fold.
    await page.mouse.move(700, 700).catch(() => undefined);
    for (let index = 0; index < 4; index += 1) {
      await page.mouse.wheel(0, 1800).catch(() => undefined);
      await page.waitForTimeout(200);
    }
  }

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    const page = await this.ensurePage();
    if (!this.loaded) {
      await this.load(page);
      this.loaded = true;
    } else {
      // Keep the tab open: the live page updates over its own WebSocket, while
      // re-navigating on every poll is what triggers Winline's security check.
      await page.waitForTimeout(400);
    }
    if (!page.url().includes('/stavki/sport/kibersport')) {
      this.loaded = false;
      throw new Error(`Winline live: esports route redirected to ${page.url()}`);
    }

    const cards = await extractWinlineCards(page, true, null);
    const quotes = parseWinlineLiveCards(cards, now);
    const seen = new Set<string>();
    return quotes.filter((quote) => {
      if (seen.has(quote.externalOutcomeId)) return false;
      seen.add(quote.externalOutcomeId);
      return true;
    });
  }

  async dispose(): Promise<void> {
    const ctx = this.ctx;
    this.ctx = null;
    this.page = null;
    this.loaded = false;
    await ctx?.close().catch(() => undefined);
  }
}

let sharedReader: WinlineLiveReader | null = null;

/**
 * Live Winline quotes for the current page state. Returns an empty array when
 * the live esports page renders no cards; throws only on navigation or on an
 * anti-bot challenge that needs a human.
 */
export async function fetchWinlineLiveQuotes(now: Date): Promise<RawQuote[]> {
  sharedReader ??= new WinlineLiveReader();
  try {
    return await sharedReader.fetchQuotes(now);
  } catch (error) {
    await sharedReader.dispose().catch(() => undefined);
    sharedReader = null;
    throw error;
  }
}

/** Close the shared live browser tab (worker shutdown / tests). */
export async function disposeWinlineLive(): Promise<void> {
  const reader = sharedReader;
  sharedReader = null;
  await reader?.dispose();
}
