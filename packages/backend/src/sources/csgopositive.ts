import { chromium, type BrowserContext, type Page } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { playwrightProxy, resolveBrowserProxy } from '../net/proxy.js';

/**
 * CSGOPositive — esports-only bookmaker behind Cloudflare.
 *
 * Plain HTTP is refused with a 403 challenge (page and odds socket alike), but
 * the page runs fine in a real Chromium, where the Cloudflare check passes and
 * the live odds arrive as JSON Socket.IO frames ("koef_change"). The adapter
 * therefore drives one browser and reads the rendered event rows; the socket
 * frames are only deltas, and the DOM already carries the current price.
 *
 * Row shape (verified 28.10.2026):
 *   <div class="event csgo_event" data-id="233917">
 *     <a class="left"><span class="team_name">A</span><span class="odds_icon">2.406</span></a>
 *     <span class="event_name">DFRAG</span>
 *     <span class="timer" data-start="10/28/2026 06:00:00">04:39:37</span>
 *     <a class="right"><span class="team_name">B</span><span class="odds_icon">1.481</span></a>
 *   </div>
 * `data-start` is UTC; the countdown matches it exactly.
 */

const PROFILE_ROOT = resolve(process.env.SCRAPE_PROFILE_DIR ?? './data/profiles');
const PROFILE = resolve(PROFILE_ROOT, 'csgopositive-en');
const PAGE_URL = 'https://csgopositive.com/';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

export interface CsgoRow {
  id: string;
  home: string;
  away: string;
  homeOdds: string;
  awayOdds: string;
  start: string;
  tournament: string;
  game: string;
}

/** "10/28/2026 06:00:00" (UTC) -> ISO. */
export function csgoStartTime(value: string): string | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const [, month, day, year, hour, minute, second] = match;
  const at = Date.UTC(
    Number(year), Number(month) - 1, Number(day),
    Number(hour), Number(minute), Number(second),
  );
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/** Rendered rows -> quotes for the two-way match winner. Pure, pinned by tests. */
export function parseCsgoRows(rows: CsgoRow[], now: Date): RawQuote[] {
  const out: RawQuote[] = [];
  for (const row of rows) {
    if (!row.id || !row.home || !row.away) continue;
    const home = Number(String(row.homeOdds).replace(',', '.'));
    const away = Number(String(row.awayOdds).replace(',', '.'));
    if (!(home > 1) || !(away > 1)) continue;
    const startTime = csgoStartTime(row.start);
    if (!startTime || Date.parse(startTime) <= now.getTime()) continue;

    const externalEventId = `csgopositive_${row.id}`;
    const externalMarketId = `${externalEventId}:mw`;
    const declared = ['home', 'away'] as const;
    const values: Record<'home' | 'away', number> = { home, away };

    for (const role of declared) {
      out.push({
        sourceId: 'csgopositive',
        externalEventId,
        externalMarketId,
        externalOutcomeId: `${externalMarketId}:${role}`,
        rawEventTitle: `${row.home} - ${row.away}`,
        rawMarketTitle: 'Match Winner (12)',
        rawOutcomeLabel: role === 'home' ? 'Home' : 'Away',
        rawValue: values[role],
        oddsType: 'decimal',
        side: role === 'away' ? 'no' : 'yes',
        currency: 'USD',
        commissionRate: 0,
        priceSide: 'ask',
        marketStatus: 'open',
        eventUrl: PAGE_URL,
        metadata: {
          sport: 'esports',
          league: row.tournament || null,
          startTime,
          outcomes: ['home', 'away'],
          competitorName: role === 'home' ? row.home : row.away,
          csgoGame: row.game || null,
          csgoEventId: row.id,
          scraped: true,
        },
      });
    }
  }
  return out;
}

/** Extract the rendered rows inside the page (serialised by Playwright). */
function readRows(): CsgoRow[] {
  const rows: CsgoRow[] = [];
  for (const element of document.querySelectorAll('.event')) {
    if (element.closest('.finished_event')) continue;
    const id = element.getAttribute('data-id') ?? '';
    const home = element.querySelector('.left .team_name')?.textContent?.trim() ?? '';
    const away = element.querySelector('.right .team_name')?.textContent?.trim() ?? '';
    const homeOdds = element.querySelector('.left .odds_icon')?.textContent?.trim() ?? '';
    const awayOdds = element.querySelector('.right .odds_icon')?.textContent?.trim() ?? '';
    const start = element.querySelector('.timer')?.getAttribute('data-start') ?? '';
    const tournament = element.querySelector('.event_name')?.textContent?.trim() ?? '';
    const gameClass = [...element.classList].find((name) => /_(event|app)$/.test(name) || /csgo|dota|lol|valorant|ml|mma/i.test(name)) ?? '';
    rows.push({ id, home, away, homeOdds, awayOdds, start, tournament, game: gameClass });
  }
  return rows;
}

export class CsgoPositiveAdapter implements SourceAdapter {
  readonly id = 'csgopositive' as const;
  readonly displayName = 'CSGOPositive';
  readonly kind = 'browser_session' as const;
  readonly officiallySupported = true;
  readonly accessNote =
    'Browser-only: Cloudflare refuses plain HTTP, but the page passes the check in Chromium and renders the esports line; the adapter reads those rows.';
  readonly docsUrl = null;
  readonly baseUrl = PAGE_URL;
  readonly currency = 'USD';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;
  readonly probeable = false;

  private ctx: BrowserContext | null = null;
  private page: Page | null = null;

  private async ensurePage(): Promise<Page> {
    if (this.ctx && this.page && !this.page.isClosed()) return this.page;
    mkdirSync(PROFILE, { recursive: true });
    const proxy = playwrightProxy(resolveBrowserProxy('csgopositive', 'csgopositive'));
    const ctx = await chromium.launchPersistentContext(PROFILE, {
      headless: process.env.CSGO_HEADED === 'false',
      viewport: { width: 1400, height: 1000 },
      userAgent: UA,
      locale: 'en-US',
      ...(proxy ? { proxy } : {}),
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        '--window-position=-2400,0',
        '--window-size=1400,1000',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
      ],
    });
    ctx.on('close', () => {
      this.ctx = null;
      this.page = null;
    });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    this.ctx = ctx;
    this.page = page;
    return page;
  }

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    const page = await this.ensurePage();
    await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForSelector('.event', { timeout: 30_000 });

    for (let i = 0; i < 8; i += 1) {
      await page.mouse.move(700, 700);
      await page.mouse.wheel(0, 1800);
      await page.waitForTimeout(300);
    }

    const rows = await page.evaluate(readRows);
    const quotes = parseCsgoRows(rows, now);
    if (quotes.length === 0) {
      throw new Error(`CSGOPositive: no prematch rows rendered (${rows.length} rows seen).`);
    }
    return quotes;
  }

  async checkConnection(): Promise<SourceHealth> {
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
