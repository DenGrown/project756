import { chromium, type BrowserContext, type Page } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { canonicalSport } from '../normalization/sports.js';

/**
 * Stake - own sportsbook behind Kasada.
 *
 * Plain HTTP is refused even with the browser's cookies: Kasada binds the
 * clearance to the TLS fingerprint, so Node/undici gets 403 while a real
 * Chromium loads the page. The adapter therefore keeps one headed, off-screen
 * Chromium with a persistent profile, the same contour as Winline/CSGOPositive.
 *
 * The rendered list is server-side and regular:
 *   .fixture-wrapper
 *     a[href="/sports/<sport>/<league>/<fixture-id>-<slug>"]
 *     .fixture-details      -> "Sat, Oct 31 1:00 AM"
 *     [data-testid="fixture-odds"] -> one price per outcome
 *
 * Soccer/hockey render three prices (1X2, regulation time); basketball/tennis
 * render two (winner). Stake's hockey page may show a moneyline including OT
 * on some tabs; the preview's three-way 1X2 is the market this adapter reads.
 */

const PROFILE_ROOT = resolve(process.env.SCRAPE_PROFILE_DIR ?? './data/profiles');
const PROFILE = resolve(PROFILE_ROOT, 'stake-en');
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const SPORTS = ['soccer', 'basketball', 'tennis', 'ice-hockey'] as const;

export interface StakeOdd {
  label: string;
  price: number;
}

export interface StakeRow {
  href: string;
  title: string;
  date: string;
  odds: StakeOdd[];
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/** "Sat, Oct 31 1:00 AM" / "Today 21:00" -> local ISO, with a year guess. */
export function parseStakeDate(text: string, now: Date): string | null {
  const value = text.replace(/\s+/g, ' ').trim();
  if (!value) return null;

  const clock = /(\d{1,2}):(\d{2})\s*(AM|PM)?/i.exec(value);
  if (!clock) return null;
  let hour = Number(clock[1]);
  const minute = Number(clock[2]);
  const meridiem = (clock[3] ?? '').toUpperCase();
  if (meridiem === 'PM' && hour < 12) hour += 12;
  if (meridiem === 'AM' && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;

  const date = new Date(now);
  if (/\btomorrow\b/i.test(value)) {
    date.setDate(date.getDate() + 1);
  } else {
    const named = /([A-Za-z]{3}),?\s+([A-Za-z]{3})\s+(\d{1,2})/i.exec(value);
    if (!named) {
      if (!/\btoday\b/i.test(value)) return null;
    } else {
      const month = MONTHS[(named[2] ?? '').toLowerCase()];
      const day = Number(named[3] ?? 0);
      if (month === undefined || day < 1 || day > 31) return null;
      date.setFullYear(now.getFullYear(), month, day);
      // A date more than half a year in the past is next year's fixture.
      if (date.getTime() < now.getTime() - 180 * 86_400_000) {
        date.setFullYear(date.getFullYear() + 1);
      }
    }
  }
  date.setHours(hour, minute, 0, 0);
  return date.toISOString();
}

function splitTitle(title: string): [string, string] | null {
  const parts = title.split(/\s+-\s+/);
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return [parts[0].trim(), parts[1].trim()];
}

/** Rendered rows -> role-tagged match-winner quotes. Pure, pinned by tests. */
export function stakeRowsToQuotes(
  rows: readonly StakeRow[],
  sport: string,
  now: Date,
): RawQuote[] {
  const canonical = canonicalSport(sport) ?? sport;
  const out: RawQuote[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const teams = splitTitle(row.title);
    const startTime = parseStakeDate(row.date, now);
    if (!teams || !startTime) continue;
    if (Date.parse(startTime) <= now.getTime()) continue;

    /*
     * Only the primary match-winner market is read. Basketball/tennis are
     * two-way; soccer and ice hockey must be the three-way 1X2 (regulation
     * time). A two-way hockey price includes overtime and must not meet a
     * Russian book's 1X2, so such a row is skipped rather than guessed.
     */
    const expected = sport === 'basketball' || sport === 'tennis' ? 2 : 3;
    const odds = row.odds
      .filter((odd) => Number.isFinite(odd.price) && odd.price > 1)
      .slice(0, expected);
    if (odds.length < expected) continue;
    const threeWay = expected === 3;
    const declared: Array<'home' | 'draw' | 'away'> = threeWay
      ? ['home', 'draw', 'away']
      : ['home', 'away'];
    const idMatch = /\/(\d+)-[^/]+$/.exec(row.href);
    const fixtureId = idMatch?.[1] ?? row.href;
    const externalEventId = `stake_${fixtureId}`;
    const externalMarketId = `${externalEventId}:1x2`;
    const eventUrl = row.href.startsWith('http') ? row.href : `https://stake.com${row.href}`;
    const segments = row.href.split('/').filter(Boolean);
    const league = segments.length >= 4 ? segments.slice(2, -1).join(' / ') : null;

    for (let index = 0; index < declared.length; index += 1) {
      const odd = odds[index];
      if (!odd) continue;
      const role = declared[index];
      const outcomeId = `${externalMarketId}:${role}`;
      if (seen.has(outcomeId)) continue;
      seen.add(outcomeId);
      out.push({
        sourceId: 'stake',
        externalEventId,
        externalMarketId,
        externalOutcomeId: outcomeId,
        rawEventTitle: `${teams[0]} - ${teams[1]}`,
        rawMarketTitle: threeWay ? 'Match Winner (1X2)' : 'Match Winner (12)',
        rawOutcomeLabel: role === 'home' ? 'Home' : role === 'draw' ? 'Draw' : 'Away',
        rawValue: odd.price,
        oddsType: 'decimal',
        side: role === 'away' ? 'no' : 'yes',
        currency: 'USD',
        commissionRate: 0,
        priceSide: 'ask',
        marketStatus: 'open',
        eventUrl,
        metadata: {
          sport: canonical,
          league,
          startTime,
          outcomes: declared,
          competitorName:
            role === 'draw' ? null : role === 'home' ? teams[0] : teams[1],
          stakeFixtureId: fixtureId,
          stakeMarket: row.odds.map((item) => item.label).join(' | '),
          scraped: true,
        },
      });
    }
  }
  return out;
}

/** Serialised by Playwright inside the page. */
function readRows(): StakeRow[] {
  const rows: StakeRow[] = [];
  /*
   * `.fixture-wrapper` wraps a whole league section, not one fixture. The
   * per-fixture node is the preview, and its link is an absolute overlay
   * sibling carrying the accessible title in `.sr-only`.
   */
  for (const link of document.querySelectorAll('a[href^="/sports/"]')) {
    const title = link.querySelector('.sr-only')?.textContent?.trim() ?? '';
    if (!title) continue;
    const href = link.getAttribute('href') ?? '';
    const container = link.parentElement;
    const preview = container?.querySelector('[data-testid="fixture-preview"]');
    if (!href || !preview) continue;
    const date = preview
      .querySelector('.fixture-details')
      ?.textContent?.replace(/\s+/g, ' ')
      .trim() ?? '';
    const odds = [...preview.querySelectorAll('[data-testid="fixture-odds"]')]
      .map((element) => {
        const text = (element.textContent ?? '').replace(/\s+/g, ' ').trim();
        const price = Number(text.replace(',', '.'));
        const content =
          element.closest('.outcome-content')?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
        const label = content.replace(/[\d.,]+\s*$/, '').trim();
        return { label, price };
      })
      .filter((odd) => Number.isFinite(odd.price) && odd.price > 1);
    if (date && odds.length >= 2) {
      rows.push({ href, title, date, odds });
    }
  }
  return rows;
}

export class StakeAdapter implements SourceAdapter {
  readonly id = 'stake' as const;
  readonly displayName = 'Stake';
  readonly kind = 'browser_session' as const;
  readonly officiallySupported = true;
  readonly accessNote =
    'Browser-only: Kasada binds the clearance to the TLS fingerprint, so the rendered sportsbook is read in one persistent Chromium.';
  readonly docsUrl = null;
  readonly baseUrl = 'https://stake.com/sports';
  readonly currency = 'USD';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;
  readonly probeable = false;

  private ctx: BrowserContext | null = null;
  private page: Page | null = null;

  private async ensurePage(): Promise<Page> {
    if (this.ctx && this.page && !this.page.isClosed()) return this.page;
    mkdirSync(PROFILE, { recursive: true });
    const ctx = await chromium.launchPersistentContext(PROFILE, {
      headless: false,
      viewport: null,
      locale: 'en-US',
      userAgent: UA,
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
    const quotes: RawQuote[] = [];
    const errors: string[] = [];

    for (const sport of SPORTS) {
      try {
        await page.goto(`https://stake.com/sports/${sport}`, {
          waitUntil: 'domcontentloaded',
          timeout: 60_000,
        });
        await page.waitForSelector('.fixture-wrapper', { timeout: 45_000 });
        for (let i = 0; i < 8; i += 1) {
          await page.mouse.move(700, 700);
          await page.mouse.wheel(0, 1800);
          await page.waitForTimeout(350);
        }
        const rows = await page.evaluate(readRows);
        quotes.push(...stakeRowsToQuotes(rows, sport, now));
      } catch (error) {
        errors.push(`${sport}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (quotes.length === 0) {
      throw new Error(
        `Stake: no prematch rows rendered${errors.length ? ` (${errors.slice(0, 2).join('; ')})` : ''}`,
      );
    }
    return quotes;
  }

  async checkConnection(now: Date): Promise<SourceHealth> {
    return {
      sourceId: this.id,
      displayName: this.displayName,
      kind: this.kind,
      status: 'degraded',
      statusReason: 'Browser-only source; health is decided by the next scrape.',
      officiallyConnected: false,
      lastFetchAt: now.toISOString(),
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
    await this.ctx?.close().catch(() => undefined);
    this.ctx = null;
    this.page = null;
  }
}
