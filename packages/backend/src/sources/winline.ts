import { chromium, type BrowserContext, type Page } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { canonicalSport } from '../normalization/sports.js';
import { playwrightProxy, resolveBrowserProxy } from '../net/proxy.js';
import {
  assetBlockingEnabled,
  assetBlockingLaunchArgs,
  installAssetBlocking,
} from '../session/asset-blocking.js';
import { minimizeScraperWindow, scraperWindowArgs } from '../session/window.js';

/**
 * Winline — browser-only source.
 *
 * The line is not available over HTTP: the document is a 13 KB shell, the API
 * endpoints under /api/cls are logos, /api/xds is video, and the odds arrive
 * over a private binary WebSocket (gzip frames in a custom format). The only
 * reliable way to read the odds is the page's own rendered cards, so this
 * adapter drives one Chromium and parses the DOM.
 *
 * The line lives at /nearest ("Ближайшие"); each `.event-card` carries the
 * teams, a countdown ("через 02:06") or a day label ("Завтра 11:00"), a sport
 * icon (`svg g[id="football"]`) and the full-match 1X2 as the first
 * `.card__market` of the first `.card__body` (the second body is "1 тайм").
 */

const PROFILE_ROOT = resolve(process.env.SCRAPE_PROFILE_DIR ?? './data/profiles');
const PROFILE = resolve(PROFILE_ROOT, 'winline-en');
const LINE_URL = 'https://winline.ru/nearest';
const ESPORTS_URL = 'https://winline.ru/stavki/sport/kibersport';
const ESPORTS_GAMES = [
  { label: 'DOTA 2', game: 'dota-2' },
  { label: 'Counter-Strike', game: 'cs2' },
  { label: 'League of Legends', game: 'lol' },
  { label: 'Valorant', game: 'valorant' },
] as const;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

export interface WinlineCard {
  id: string;
  names: string[];
  timeText: string;
  sportSlug: string | null;
  /** Game icon/id on the esports page (dota2, csgo, lol, valorant, ...). */
  game?: string | null;
  /** Tournament section header, e.g. "Counter-Strike | Ranked". */
  section?: string | null;
  /** Raw coefficient labels, in card order (numeric labels only). */
  odds: string[];
  /**
   * Every button label of the first market, including "-" placeholders where
   * an outcome is suspended. The live parser needs the column positions to
   * tell a genuine two-way market from a three-way one with a missing outcome.
   */
  oddsColumns?: string[];
  isLive: boolean;
  eventPath: string | null;
}

/** Sport icons Winline uses for its own "cyber" products. */
const SPORT_ALIASES: Record<string, string> = {
  football: 'soccer',
  hockey: 'ice-hockey',
  // Winline's own spelling in the DOM.
  bascketball: 'basketball',
  // Winline's "cyber" products are virtual sports (nicknames in brackets),
  // not competitive Dota/LoL/CS2/Valorant. They must never enter esports.
  'cyber-football': 'virtual',
  'cyber-basketball': 'virtual',
  'cyber-hockey': 'virtual',
  'cyber-tennis': 'virtual',
  cybersport: 'esports',
  esports: 'esports',
  'table-tennis': 'table-tennis',
  volleyball: 'volleyball',
  handball: 'handball',
  basketball: 'basketball',
  tennis: 'tennis',
  baseball: 'baseball',
  boxing: 'boxing',
  mma: 'mixed-martial-arts',
  darts: 'darts',
  cricket: 'cricket',
  rugby: 'rugby',
  squash: 'squash',
  futsal: 'futsal',
  badminton: 'badminton',
  'water-polo': 'waterpolo',
  'american-football': 'american-football',
};

export function winlineSport(slug: string | null): string | null {
  if (!slug) return null;
  const key = slug.trim().toLowerCase();
  return SPORT_ALIASES[key] ?? canonicalSport(key);
}

/**
 * Winline shows the kickoff either as a countdown or as a local (Moscow) day
 * label. The collector runs in the same timezone, so a local Date is correct.
 */
export function winlineStartTime(text: string, now: Date): string | null {
  const value = text.replace(/\s+/g, ' ').trim();
  if (!value) return null;

  const relative = /через\s+(?:(\d{1,2}):)?(\d{1,2}):(\d{2})/i.exec(value);
  if (relative) {
    const hours = Number(relative[1] ?? 0);
    const minutes = Number(relative[2]);
    const seconds = Number(relative[3]);
    if (minutes < 60 && seconds < 60) {
      return new Date(now.getTime() + ((hours * 60 + minutes) * 60 + seconds) * 1000).toISOString();
    }
  }

  const clock = /(\d{1,2}):(\d{2})/.exec(value);
  if (!clock) return null;
  const hour = Number(clock[1]);
  const minute = Number(clock[2]);
  if (hour > 23 || minute > 59) return null;

  const day = value.toLowerCase();
  if (/завтра/.test(day)) {
    const d = new Date(now);
    d.setDate(d.getDate() + 1);
    d.setHours(hour, minute, 0, 0);
    return d.toISOString();
  }
  if (/послезавтра/.test(day)) {
    const d = new Date(now);
    d.setDate(d.getDate() + 2);
    d.setHours(hour, minute, 0, 0);
    return d.toISOString();
  }
  const date = /(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?/.exec(value);
  if (date) {
    const d = new Date(now);
    const year = date[3] ? Number(date[3].length === 2 ? `20${date[3]}` : date[3]) : now.getFullYear();
    d.setFullYear(year, Number(date[2]) - 1, Number(date[1]));
    d.setHours(hour, minute, 0, 0);
    return d.toISOString();
  }
  // "Сегодня 13:30" or a bare time: today, or tomorrow when already past.
  const d = new Date(now);
  d.setHours(hour, minute, 0, 0);
  if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
  return d.toISOString();
}

/**
 * Winline's virtual cyber products (FIFA/NBA/NHL) put the player's nickname in
 * parentheses ("Ливерпуль (Uruchi)"). These are simulated fixtures, not real
 * esports; the adapter drops them so they can never meet a real match.
 */
/** Winline route slug: "Counter-Strike" -> "counter-strike". */
export function winlineSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Winline game icon -> the game slug used across the system. */
export function winlineGame(value: string | null | undefined): string | null {
  if (!value) return null;
  const game = value.trim().toLowerCase();
  if (/dota/.test(game)) return 'dota-2';
  if (/cs2|csgo|counter/.test(game)) return 'cs2';
  if (/lol|league/.test(game)) return 'lol';
  if (/valorant/.test(game)) return 'valorant';
  return null;
}

export function looksCyber(names: string[]): boolean {
  return names.length >= 2 && names.every((name) => /\([^)]+\)\s*$/.test(name.trim()));
}

/** Card payload -> quotes for the full-match winner. Pure, pinned by tests. */
export function parseWinlineCards(
  cards: WinlineCard[],
  now: Date,
): RawQuote[] {
  const out: RawQuote[] = [];

  for (const card of cards) {
    if (card.isLive) continue;
    if (!card.id || card.names.length < 2) continue;
    // Virtual cyber products (FIFA/NBA/NHL with nicknames) are not esports.
    if (looksCyber(card.names)) continue;
    const sport = winlineSport(card.sportSlug);
    if (!sport || sport === 'virtual') continue;
    const startTime = winlineStartTime(card.timeText, now);
    if (!startTime) continue;
    if (Date.parse(startTime) <= now.getTime()) continue;

    const odds = card.odds
      .map((value) => Number(value.replace(',', '.')))
      .filter((value) => Number.isFinite(value) && value > 1);
    if (odds.length < 2) continue;

    const declared: Array<'home' | 'draw' | 'away'> = odds.length >= 3
      ? ['home', 'draw', 'away']
      : ['home', 'away'];
    const [home, away] = card.names;

    const externalEventId = `winline_${card.id}`;
    const externalMarketId = `${externalEventId}:1x2`;
    /*
     * `/stavki/event/<id>` is an SPA fallback: a direct navigation redirects to
     * the home page. The router's real external route is
     * /stavki/sport/kibersport/<game>/<league>/<eventId>, and the game/league are
     * in the tournament section header ("Counter-Strike | Ranked").
     */
    const eventUrl = (() => {
      if (card.section?.includes('|')) {
        const [game, league] = card.section.split('|').map((part) => part.trim());
        if (game && league) {
          return `https://winline.ru/stavki/sport/kibersport/${winlineSlug(game)}/${winlineSlug(league)}/${card.id}`;
        }
      }
      return card.eventPath
        ? new URL(card.eventPath, 'https://winline.ru').toString()
        : LINE_URL;
    })();

    declared.forEach((role, index) => {
      const value = odds[index];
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
          league: null,
          esportsGame: sport === 'esports' ? winlineGame(card.game ?? card.sportSlug) : null,
          linkParts: {
            section: card.section ?? null,
            game: card.game ?? null,
            eventId: card.id,
          },
          startTime,
          outcomes: declared,
          competitorName: role === 'draw' ? null : role === 'home' ? home : away,
          winlineEventId: card.id,
          scraped: true,
        },
      });
    });
  }
  return out;
}

/**
 * Read every rendered `.event-card` on the current page.
 *
 * The same DOM component is used by the prematch and live pages. `esports`
 * marks the sport explicitly because the esports page's cards carry no sport
 * icon, and `game` supplies the game tab when the caller clicked one. The
 * first `.card__body` is the match market; `oddsColumns` keeps blank/suspended
 * columns so the live parser can tell two-way and three-way markets apart.
 */
export async function extractWinlineCards(
  page: Page,
  esports: boolean,
  forcedGame: string | null = null,
): Promise<WinlineCard[]> {
  return page.evaluate(
    ({ isEsports, game }: { isEsports: boolean; game: string | null }): WinlineCard[] => {
      const seen = new Map<string, WinlineCard>();
      for (const card of document.querySelectorAll('.event-card')) {
        const host = card.querySelector('[id^="eventId-"]') ?? card;
        const id = (host.getAttribute('id') ?? '').replace('eventId-', '');
        if (!id) continue;
        const names = [...card.querySelectorAll('.body-left__names > .name')]
          .map((node) => (node.textContent ?? '').trim())
          .filter(Boolean);
        const timeText = (card.querySelector('.header-left__time')?.textContent ?? '').trim();
        const icon = card.querySelector('svg g[id]')?.getAttribute('id') ?? null;
        const section =
          card
            .closest('.block-tournament')
            ?.querySelector('.block-tournament-header__title')
            ?.textContent?.replace(/\s+/g, ' ')
            .trim() ?? null;
        const body = card.querySelector('.card__body:not(.card__body--second)') ?? card;
        const market = body.querySelector('.card__market');
        const oddsColumns = market
          ? [...market.querySelectorAll('.coefficient-button')]
            .map((button) => (button.textContent ?? '').trim())
          : [];
        const odds = oddsColumns
          .filter((text) => /^\d+(?:[.,]\d+)?$/.test(text));
        const link = card.querySelector('a[href*="/event/"]')?.getAttribute('href') ?? null;
        seen.set(id, {
          id,
          names,
          timeText,
          // The esports page itself is the signal: its cards carry no sport icon.
          sportSlug: isEsports ? 'cybersport' : icon,
          game: game ?? icon,
          section,
          odds,
          oddsColumns,
          isLive: !!card.querySelector('.card--live'),
          eventPath: link,
        });
      }
      return [...seen.values()];
    },
    { isEsports: esports, game: forcedGame },
  );
}

export class WinlineAdapter implements SourceAdapter {
  readonly id = 'winline' as const;
  readonly displayName = 'Winline';
  readonly kind = 'browser_session' as const;
  readonly officiallySupported = true;
  readonly accessNote =
    'Browser-only: the line arrives over a private binary WebSocket, so the adapter reads the rendered cards at winline.ru/nearest in one Chromium.';
  readonly docsUrl = null;
  readonly baseUrl = LINE_URL;
  readonly currency = 'RUB';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;
  /** A scrape is the only reliable probe; never auto-recover on a guess. */
  readonly probeable = false;

  private ctx: BrowserContext | null = null;
  private page: Page | null = null;

  private async ensurePage(): Promise<Page> {
    if (this.ctx && this.page && !this.page.isClosed()) return this.page;
    mkdirSync(PROFILE, { recursive: true });
    // Headless by default: this browser only renders cards in the background.
    const headed = process.env.WINLINE_HEADED !== 'false';
    const proxy = playwrightProxy(resolveBrowserProxy('winline', 'winline'));
    const blockAssets = assetBlockingEnabled('winline');
    const ctx = await chromium.launchPersistentContext(PROFILE, {
      headless: !headed,
      viewport: { width: 1400, height: 1000 },
      userAgent: UA,
      locale: 'ru-RU',
      ...(proxy ? { proxy } : {}),
      args: assetBlockingLaunchArgs(blockAssets, [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        /*
         * Headless Chromium never expands Winline's "Все" list beyond ~40
         * cards, while a rendered window loads 450+. The window is moved off
         * screen and the throttling flags keep a background window rendering.
         */
        '--window-size=1400,1000',
        ...scraperWindowArgs(),
      ]),
    });
    ctx.on('close', () => {
      this.ctx = null;
      this.page = null;
    });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await installAssetBlocking(page, blockAssets);
    await minimizeScraperWindow(page);
    this.ctx = ctx;
    this.page = page;
    return page;
  }

  private async extractCards(
    page: Page,
    esports: boolean,
    forcedGame: string | null = null,
  ): Promise<WinlineCard[]> {
    return extractWinlineCards(page, esports, forcedGame);
  }

  /**
   * The esports page lists all four games in one list; its tabs are buttons
   * (no shareable URLs). Click each tab and read the filtered cards, so every
   * quote gets a game label instead of an unattributed "esports".
   */
  private async readEsportsPages(): Promise<WinlineCard[]> {
    const page = await this.ensurePage();
    await page.goto(ESPORTS_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForSelector('.event-card', { timeout: 30_000 });

    const cards: WinlineCard[] = [];
    const seen = new Set<string>();
    for (const { label, game } of ESPORTS_GAMES) {
      const tab = page.getByRole('button', { name: label, exact: true }).first();
      if ((await tab.count()) === 0) continue;
      await tab.click({ timeout: 5000 }).catch(() => undefined);
      await page.waitForTimeout(1500);
      await page.evaluate(() => {
        const button = [...document.querySelectorAll('button')]
          .find((element) => (element.textContent ?? '').trim() === 'Все');
        button?.click();
      }).catch(() => undefined);
      await page.mouse.move(700, 700);
      for (let i = 0; i < 18; i += 1) {
        await page.mouse.wheel(0, 1800);
        await page.keyboard.press('End').catch(() => undefined);
        await page.waitForTimeout(250);
      }
      await page.waitForTimeout(400);
      for (const card of await this.extractCards(page, true, game)) {
        if (seen.has(card.id)) continue;
        seen.add(card.id);
        cards.push(card);
      }
    }
    return cards;
  }

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    /*
     * Esports-only product scope: read the cyber section and its four game
     * tabs. The old /nearest pass pulled the whole traditional-sport line just
     * so the pipeline could discard it.
     */
    const esports = await this.readEsportsPages().catch(() => []);
    const seen = new Set<string>();
    const quotes = parseWinlineCards(esports, now)
      .filter((quote) => {
        if (seen.has(quote.externalOutcomeId)) return false;
        seen.add(quote.externalOutcomeId);
        return true;
      });
    if (quotes.length === 0) {
      throw new Error(`Winline: no prematch esports cards rendered (${esports.length} cards).`);
    }
    return quotes;
  }

  async checkConnection(): Promise<SourceHealth> {
    /*
     * A browser probe would cost as much as a scrape, so it must never claim a
     * connection it did not observe: report degraded and let the scrape decide.
     */
    return {
      sourceId: this.id,
      displayName: this.displayName,
      kind: this.kind,
      status: 'degraded',
      statusReason: 'Browser-only source; health is decided by the next scrape.',
      officiallyConnected: false,
      lastFetchAt: null,
      lastSuccessAt: null,
      latencyMs: null,
      quotesLastRun: 0,
      errorCount: 0,
      lastError: null,
      isDemo: false,
      baseUrl: this.baseUrl,
      docsUrl: this.docsUrl,
    };
  }

  async dispose(): Promise<void> {
    const ctx = this.ctx;
    this.ctx = null;
    this.page = null;
    await ctx?.close().catch(() => undefined);
  }
}
