import {
  chromium,
  type BrowserContext,
  type CDPSession,
  type Page,
  type Response,
} from 'playwright';
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { canonicalSport } from '../normalization/sports.js';
import { minimizeScraperWindow, scraperWindowArgs, showScraperWindow } from '../session/window.js';
import { escapeHtml, loadTelegramConfig, sendAlert } from '../monitoring/telegram.js';

/**
 * Stake - own sportsbook behind Kasada.
 *
 * Plain HTTP is refused even with the browser's cookies: Kasada binds the
 * clearance to the TLS fingerprint, so Node/undici gets 403 while a real
 * Chromium loads the page. The adapter therefore keeps one headed, off-screen
 * Chromium with a persistent profile, the same contour as Winline.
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
/**
 * The prematch worker keeps `stake-en` open for its whole lifetime, so a live
 * worker can never launch a second Chromium on the same user-data-dir. Live
 * therefore owns a dedicated copy. It is seeded once from a readable profile
 * snapshot (by default the prematch profile, or SCRAPE_STAKE_LIVE_SEED when
 * the production profile is locked) and then keeps its own Cloudflare
 * clearance across live cycles.
 */
const LIVE_PROFILE = resolve(
  process.env.SCRAPE_STAKE_LIVE_PROFILE ?? join(PROFILE_ROOT, 'stake-live-en'),
);
const LIVE_SEED = process.env.SCRAPE_STAKE_LIVE_SEED
  ? resolve(process.env.SCRAPE_STAKE_LIVE_SEED)
  : null;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/**
 * Esports-only product scope. Stake's general sports pages are intentionally
 * not visited: they were the largest browser cost and every price would be
 * discarded by the pipeline anyway.
 */
const SPORTS = [
  'counter-strike',
  'dota-2',
  'league-of-legends',
] as const;

/**
 * Opt-in persistent live-tabs path. Default is false so a deployment without
 * the flag keeps the historical 3 x `page.goto` cycle byte-for-byte.
 */
export function stakePersistentLiveEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env.STAKE_PERSISTENT_LIVE;
  if (value === undefined || value.trim() === '') return false;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** The live transport selected by the feature flag. */
export function stakeLiveFetchMode(
  env: NodeJS.ProcessEnv = process.env,
): 'goto' | 'persistent' {
  return stakePersistentLiveEnabled(env) ? 'persistent' : 'goto';
}

export interface StakePersistentLiveOptions {
  /** Per-tab period between soft navigations. */
  softRefreshMs: number;
  /** An empty live list is refreshed after this long. */
  emptyRefreshMs: number;
  /** No DOM mutation for this long is treated as a frozen tab. */
  staleMutationMs: number;
  /** Recycle the whole browser context after this age. */
  contextMaxAgeMs: number;
  /** Recycle the whole browser context after this many cycles. */
  contextMaxCycles: number;
  /** Recycle when a tab's JS heap exceeds this value. Zero disables the cap. */
  memoryCapMb: number;
  /** Minimum gap between CDP memory probes. Zero probes every cycle. */
  memoryCheckMs: number;
  /** Render settle time after a navigation. */
  settleMs: number;
  /** How long a human gets to clear a challenge. Zero stops immediately. */
  humanWaitMs: number;
  /** Cooldown after a failed human wait, so the worker does not hammer the gate. */
  gateCooldownMs: number;
}

export function stakePersistentLiveOptions(
  env: NodeJS.ProcessEnv = process.env,
): StakePersistentLiveOptions {
  const softRefreshMs = numberFromEnv(env, 'STAKE_LIVE_SOFT_REFRESH_MS', 60_000, 5_000);
  return {
    softRefreshMs,
    emptyRefreshMs: numberFromEnv(
      env,
      'STAKE_LIVE_EMPTY_REFRESH_MS',
      softRefreshMs,
      5_000,
    ),
    staleMutationMs: numberFromEnv(
      env,
      'STAKE_LIVE_STALE_MUTATION_MS',
      Math.max(softRefreshMs * 5, 300_000),
      30_000,
    ),
    contextMaxAgeMs: numberFromEnv(
      env,
      'STAKE_LIVE_CONTEXT_MAX_AGE_MS',
      6 * 60 * 60_000,
      60_000,
    ),
    contextMaxCycles: numberFromEnv(env, 'STAKE_LIVE_CONTEXT_MAX_CYCLES', 10_000, 1),
    memoryCapMb: numberFromEnv(env, 'STAKE_LIVE_MEMORY_CAP_MB', 300, 0),
    memoryCheckMs: numberFromEnv(env, 'STAKE_LIVE_MEMORY_CHECK_MS', 60_000, 0),
    settleMs: numberFromEnv(env, 'SCRAPE_STAKE_LIVE_SETTLE_MS', 1200, 0),
    humanWaitMs: numberFromEnv(env, 'SCRAPE_HUMAN_WAIT_MS', 120_000, 0),
    gateCooldownMs: numberFromEnv(env, 'STAKE_LIVE_GATE_COOLDOWN_MS', 60_000, 0),
  };
}

function numberFromEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
): number {
  const value = env[name];
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, parsed);
}

export interface StakeOdd {
  label: string;
  price: number;
}

export interface StakeRow {
  href: string;
  title: string;
  date: string;
  /** Epoch timestamp carried by some Stake fixture slugs. */
  startTime?: string | null;
  odds: StakeOdd[];
  /** True for rows rendered on a live page. */
  isLive?: boolean;
  /** Stake replaced the prices with "Приостановлено" / suspended. */
  suspended?: boolean;
  marketName?: string | null;
  /** Live period label, e.g. "2-я карта". */
  period?: string | null;
}

/** Raw row read from a live `[data-testid="fixture-preview"]` node. */
export interface StakeLiveDomRow {
  href: string;
  text: string;
  competitors: string[];
  odds: StakeOdd[];
  marketName?: string | null;
  period?: string | null;
  /** Visible match title when the page exposed one (`.sr-only` or parent text). */
  title?: string | null;
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};
const RU_MONTHS: Record<string, number> = {
  янв: 0, фев: 1, мар: 2, апр: 3, май: 4, июн: 5,
  июл: 6, авг: 7, сен: 8, окт: 9, ноя: 10, дек: 11,
};

/** Stake's `/ru` pages localise the date even though team names stay English. */
export function stakeDateFragment(text: string): string | null {
  const value = text.replace(/\s+/g, ' ').trim();
  const named = /(?:Today|Tomorrow|Сегодня|Завтра)\s+\d{1,2}:\d{2}\s*(?:AM|PM)?/i.exec(value);
  if (named) return named[0].trim();
  const weekday = /(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{1,2}:\d{2}\s*(?:AM|PM)?/i.exec(value);
  if (weekday) return weekday[0].trim();
  const ruWeekday = /(?:Пн|Вт|Ср|Чт|Пт|Сб|Вс),?\s+\d{1,2}\s+[А-Яа-яЁё]{3,}\.?\s+\d{1,2}:\d{2}/i.exec(value);
  return ruWeekday?.[0]?.trim() ?? null;
}

/** Start time embedded in the slug, when Stake includes the 13-digit epoch. */
export function stakeStartTimeFromHref(href: string): string | null {
  const match = /\/(\d{13})-[^/?#]+/.exec(href);
  if (!match) return null;
  const timestamp = Number(match[1]);
  if (!Number.isFinite(timestamp)) return null;
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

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
  if (/(?:tomorrow|завтра)/i.test(value)) {
    date.setDate(date.getDate() + 1);
  } else {
    const named = /([A-Za-z]{3}),?\s+([A-Za-z]{3})\s+(\d{1,2})/i.exec(value);
    const ruNamed = /(?:Пн|Вт|Ср|Чт|Пт|Сб|Вс),?\s+(\d{1,2})\s+([А-Яа-яЁё]{3,})\.?/i.exec(value);
    if (!named && !ruNamed) {
      if (!/(?:today|сегодня)/i.test(value)) return null;
    } else {
      const monthName = named ? named[2] : ruNamed?.[2];
      const day = Number(named ? named[3] : ruNamed?.[1] ?? 0);
      const month = named
        ? MONTHS[(monthName ?? '').toLowerCase()]
        : RU_MONTHS[(monthName ?? '').toLowerCase().slice(0, 3)];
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

/** Stake's URL slugs -> the game labels used by the rest of the system. */
export function stakeGameSlug(slug: string | undefined): string | null {
  if (!slug) return null;
  if (slug === 'counter-strike' || slug === 'cs2' || slug === 'csgo') return 'cs2';
  if (slug === 'league-of-legends' || slug === 'lol') return 'lol';
  if (slug === 'dota-2' || slug === 'dota') return 'dota-2';
  return slug;
}

/** Strip the locale prefix while keeping the original URL for the UI. */
export function stakePath(href: string): string {
  const path = href.replace(/^https?:\/\/[^/]+/i, '');
  return path.replace(/^\/[a-z]{2,3}(?=\/sports\/)/i, '');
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
  const isEsports =
    sport === 'esports' ||
    sport === 'cs2' ||
    sport === 'counter-strike' ||
    sport === 'dota-2' ||
    sport === 'league-of-legends' ||
    sport === 'valorant';
  const canonical = isEsports ? 'esports' : canonicalSport(sport) ?? sport;
  const out: RawQuote[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const teams = splitTitle(row.title);
    const startTime = row.startTime ?? parseStakeDate(row.date, now);
    if (!teams || !startTime) continue;
    if (Date.parse(startTime) <= now.getTime()) continue;

    /*
     * Only the primary match-winner market is read. Basketball/tennis are
     * two-way; soccer and ice hockey must be the three-way 1X2 (regulation
     * time). A two-way hockey price includes overtime and must not meet a
     * Russian book's 1X2, so such a row is skipped rather than guessed.
     */
    const expected = sport === 'basketball' || sport === 'tennis' || isEsports ? 2 : 3;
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
    const path = stakePath(row.href);
    const segments = path.split('/').filter(Boolean);
    const sportKey = segments[1] ?? null;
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
          esportsGame: isEsports ? stakeGameSlug(sportKey ?? undefined) : null,
          linkParts: {
            sportKey,
            league: league ?? null,
            eventId: fixtureId,
          },
          scraped: true,
        },
      });
    }
  }
  return out;
}

/**
 * Stable identity for a live fixture. Live URLs carry a start timestamp in
 * front of the slug (`.../1794153600000-puckchamp-inner-circle`), and many
 * matches share the same timestamp. Using only the leading digits would merge
 * different matches into one event, so live identity is the whole last path
 * segment. Prematch keeps its numeric fixture id.
 */
export function stakeLiveFixtureId(href: string): string {
  const path = stakePath(href).replace(/[?#].*$/, '').replace(/\/+$/, '');
  const segment = path.split('/').filter(Boolean).pop() ?? path;
  return segment || href;
}

function looksLikeMapOrPropMarket(marketName: string | null | undefined): boolean {
  if (!marketName) return false;
  return /карт|\bmap\b|round|раунд|total|тотал|handicap|фора|period|период|series|серия/i.test(
    marketName,
  );
}

/** Parse one live preview node into the shared row shape. Pure, pinned by tests. */
export function stakeLiveDomRowToRow(input: StakeLiveDomRow): StakeRow | null {
  const href = input.href.trim();
  if (!href.includes('/sports/')) return null;

  const fromCompetitors =
    input.competitors.length >= 2
      ? `${input.competitors[0]!.trim()} - ${input.competitors[1]!.trim()}`
      : '';
  const visible = (input.title ?? '').trim();
  const title = splitTitle(visible)
    ? visible
    : splitTitle(fromCompetitors)
      ? fromCompetitors
      : null;
  if (!title) return null;

  return {
    href,
    title,
    // A live row has no scheduled date; the epoch in the slug is its start.
    date: '',
    startTime: stakeStartTimeFromHref(href),
    odds: input.odds.filter((odd) => Number.isFinite(odd.price) && odd.price > 1),
    isLive: true,
    // A row with both prices visible is open even if unrelated text mentions a
    // suspended secondary market; no prices at all is the real suspension.
    suspended:
      /Приостановлено|suspended/i.test(input.text) && input.odds.length < 2,
    marketName: input.marketName ?? null,
    period: input.period ?? null,
  };
}

/**
 * Live rows -> two-way match-winner quotes.
 *
 * Unlike the prematch converter this accepts a start time in the past, marks
 * every quote `isLive`, and skips rows whose prices Stake suspended. It also
 * refuses map/round/total markets so a live map winner can never be compared
 * with another book's full-match winner.
 */
export function stakeLiveRowsToQuotes(
  rows: readonly StakeRow[],
  sport: string,
  now: Date,
): RawQuote[] {
  const isEsports =
    sport === 'esports' ||
    sport === 'cs2' ||
    sport === 'counter-strike' ||
    sport === 'dota-2' ||
    sport === 'league-of-legends';
  if (!isEsports) return [];

  const out: RawQuote[] = [];
  const seen = new Set<string>();
  const observedAt = now.toISOString();

  for (const row of rows) {
    if (row.isLive === false) continue;
    if (row.suspended) continue;
    if (looksLikeMapOrPropMarket(row.marketName)) continue;

    const teams = splitTitle(row.title);
    if (!teams) continue;
    const odds = row.odds
      .filter((odd) => Number.isFinite(odd.price) && odd.price > 1)
      .slice(0, 2);
    if (odds.length < 2) continue;

    const parsedStart = row.startTime ?? parseStakeDate(row.date, now);
    const startTimeEstimated = parsedStart === null;
    // A live event started in the past. The slug carries the exact epoch for
    // every observed fixture; this fallback is only for a DOM without one.
    const startTime = parsedStart ?? new Date(now.getTime() - 1000).toISOString();

    const fixtureId = stakeLiveFixtureId(row.href);
    const externalEventId = `stake_${fixtureId}`;
    const externalMarketId = `${externalEventId}:1x2`;
    const eventUrl = row.href.startsWith('http') ? row.href : `https://stake.com${row.href}`;
    const path = stakePath(row.href);
    const segments = path.split('/').filter(Boolean);
    const sportKey = segments[1] ?? null;
    const league = segments.length >= 4 ? segments.slice(2, -1).join(' / ') : null;
    const declared: Array<'home' | 'away'> = ['home', 'away'];

    for (let index = 0; index < declared.length; index += 1) {
      const odd = odds[index];
      if (!odd) continue;
      const role = declared[index]!;
      const outcomeId = `${externalMarketId}:${role}`;
      if (seen.has(outcomeId)) continue;
      seen.add(outcomeId);
      out.push({
        sourceId: 'stake',
        externalEventId,
        externalMarketId,
        externalOutcomeId: outcomeId,
        rawEventTitle: `${teams[0]} - ${teams[1]}`,
        rawMarketTitle: 'Match Winner (12)',
        rawOutcomeLabel: role === 'home' ? 'Home' : 'Away',
        rawValue: odd.price,
        oddsType: 'decimal',
        side: role === 'away' ? 'no' : 'yes',
        currency: 'USD',
        commissionRate: 0,
        priceSide: 'ask',
        marketStatus: 'open',
        eventUrl,
        metadata: {
          sport: 'esports',
          league,
          startTime,
          ...(startTimeEstimated ? { startTimeEstimated: true } : {}),
          outcomes: declared,
          competitorName: role === 'home' ? teams[0] : teams[1],
          stakeFixtureId: fixtureId,
          stakeMarket: row.odds.map((item) => item.label).join(' | '),
          stakeMarketName: row.marketName ?? null,
          livePeriod: row.period ?? null,
          esportsGame: stakeGameSlug(sportKey ?? sport),
          linkParts: {
            sportKey,
            league: league ?? null,
            eventId: fixtureId,
          },
          isLive: true,
          observedAt,
          scraped: true,
        },
      });
    }
  }
  return out;
}

/**
 * One outcome's last observed raw value plus the moment it actually changed.
 * `observedAt` is deliberately not part of this state: a re-read of the same
 * DOM value must not make an old price look fresh.
 */
export interface StakeLiveChangeRecord {
  value: string;
  changedAt: string;
}

export interface StakeLiveChangedAtResult {
  quotes: RawQuote[];
  state: Map<string, StakeLiveChangeRecord>;
}

/**
 * Stamp every quote with a stable `changedAt`/`sourceUpdatedAt`.
 *
 * - a new outcome, or a changed raw value, gets the read time;
 * - an unchanged outcome keeps the previous `changedAt`;
 * - outcomes missing from this read are dropped from the returned state, so a
 *   later reappearance starts a new change interval instead of inheriting one.
 *
 * The engine still uses `observedAt` for its own freshness checks; this helper
 * only adds the source-side change timestamp requested by the live contract.
 */
export function applyStakeLiveChangedAt(
  quotes: readonly RawQuote[],
  observedAt: Date,
  previous: ReadonlyMap<string, StakeLiveChangeRecord> = new Map(),
): StakeLiveChangedAtResult {
  const readAt = observedAt.toISOString();
  const state = new Map<string, StakeLiveChangeRecord>();
  const out = quotes.map((quote) => {
    const value = String(quote.rawValue);
    const prior = previous.get(quote.externalOutcomeId);
    const changedAt = prior && prior.value === value ? prior.changedAt : readAt;
    state.set(quote.externalOutcomeId, { value, changedAt });
    return {
      ...quote,
      sourceUpdatedAt: changedAt,
      metadata: { ...(quote.metadata ?? {}), changedAt },
    };
  });
  return { quotes: out, state };
}

const STAKE_GATE_TEXT =
  /just a moment|performing security verification|verify you are human|checking your browser|security check|are you a robot|выполнение проверки безопасности|один момент|проверка безопасности|подтвердите, что вы человек|проверяем, что вы не робот|access denied|attention required|доступ ограничен/i;
const STAKE_GATE_URL =
  /\/cdn-cgi\/challenge-platform|\/cdn-cgi\/l\/chk_|challenges\.cloudflare\.com/i;

export interface StakeGateSignatureInput {
  title?: string | null;
  body?: string | null;
  url?: string | null;
  status?: number | null;
  challengeMarker?: boolean;
}

/**
 * Pure gate classifier shared by the browser probe and unit tests.
 *
 * Cloudflare's interstitial is text-based in run 1 of the shadow test: the
 * body was only 280 bytes but the title was "Один момент…". HTTP 403/429 is
 * also a gate even when the DOM does not expose a challenge marker.
 */
export function stakeGateSignature(input: StakeGateSignatureInput): string | null {
  if (input.status === 403 || input.status === 429) return `HTTP ${input.status}`;
  const haystack = `${input.title ?? ''}\n${input.body ?? ''}`;
  if (STAKE_GATE_TEXT.test(haystack)) return 'Cloudflare security check';
  if (input.challengeMarker) return 'Cloudflare challenge';
  if (STAKE_GATE_URL.test(input.url ?? '')) return 'Cloudflare challenge URL';
  return null;
}

export class StakeGateError extends Error {
  readonly gate: string;

  constructor(gate: string) {
    super(`Stake: ${gate}`);
    this.name = 'StakeGateError';
    this.gate = gate;
  }
}

/**
 * Human-readable alert sent when Stake requires a visible Cloudflare/Kasada
 * check. It intentionally contains no cookies or page credentials.
 */
export function stakeGateNotificationText(gate: string, context?: string): string {
  return [
    '⚠️ <b>Stake: требуется ручная проверка</b>',
    `Проверка: <code>${escapeHtml(gate)}</code>`,
    context ? `Где: ${escapeHtml(context)}` : null,
    'Открой видимое окно Chromium на сервере и пройди проверку. CAPTCHA автоматически не решается.',
    `Время: ${new Date().toISOString()}`,
  ].filter((line): line is string => line !== null).join('\n');
}

let lastStakeGateNotificationAt = 0;

/**
 * Best-effort Telegram alert. A challenge is an operational event, not a
 * reason to hammer the chat: the same gate is reported at most once per
 * five minutes. Missing Telegram credentials are a no-op.
 */
async function notifyStakeGate(gate: string, context?: string): Promise<void> {
  const now = Date.now();
  const cooldownMs = numberFromEnv(
    process.env,
    'STAKE_GATE_NOTIFY_COOLDOWN_MS',
    5 * 60_000,
    0,
  );
  if (
    lastStakeGateNotificationAt > 0 &&
    now - lastStakeGateNotificationAt < cooldownMs
  ) {
    return;
  }
  lastStakeGateNotificationAt = now;
  try {
    const cfg = loadTelegramConfig();
    if (!cfg.enabled || !cfg.token || !cfg.chatId) {
      console.warn(`Stake: ${gate}; Telegram gate notification is not configured`);
      return;
    }
    const delivered = await sendAlert(stakeGateNotificationText(gate, context), cfg);
    if (!delivered) console.warn(`Stake: ${gate}; Telegram gate notification failed`);
  } catch (error) {
    console.warn(
      `Stake: ${gate}; Telegram gate notification failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Detect Cloudflare/Kasada's human-verification interstitial. The managed
 * challenge is text-based, so the title/body check is as important as the DOM
 * marker. Stake can show it on the top page or in a frame.
 */
function detectStakeGate(): string | null {
  const title = document.title ?? '';
  const text = (document.body?.innerText ?? '').slice(0, 3000);
  if (/just a moment|performing security verification|verify you are human|checking your browser|security check|are you a robot|выполнение проверки безопасности|один момент|проверка безопасности|подтвердите, что вы человек|проверяем, что вы не робот|access denied|attention required|доступ ограничен/i.test(`${title}\n${text}`)) {
    return 'Cloudflare security check';
  }
  if (document.querySelector('#challenge-form, .cf-turnstile, #cf-challenge-running, #challenge-stage, iframe[src*="challenges.cloudflare.com"]')) {
    return 'Cloudflare challenge';
  }
  if (/\/cdn-cgi\/challenge-platform|\/cdn-cgi\/l\/chk_|challenges\.cloudflare\.com/i.test(location.href)) {
    return 'Cloudflare challenge URL';
  }
  return null;
}

async function stakeGate(
  page: Page,
  status: number | null = null,
): Promise<string | null> {
  for (const frame of page.frames()) {
    const marker = await frame.evaluate(detectStakeGate as never).catch(() => null);
    if (marker) return marker as string;
  }
  try {
    if (STAKE_GATE_URL.test(page.url())) return 'Cloudflare challenge URL';
  } catch {
    /* a closed page is handled by the caller */
  }
  if (status === 403 || status === 429) return `HTTP ${status}`;
  return null;
}

/**
 * Wait for a human to clear the gate; never click or solve it automatically.
 *
 * A DOM challenge restores the window and polls until it disappears. A bare
 * HTTP 403/429 without a visible challenge stops immediately: there is nothing
 * a human can solve, and continuing would silently read an empty page.
 */
async function waitForStakeGate(
  page: Page,
  status: number | null = null,
  timeoutOverride?: number,
): Promise<void> {
  const timeoutMs = timeoutOverride ?? Number(process.env.SCRAPE_HUMAN_WAIT_MS ?? 120_000);
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let gate = await stakeGate(page, status);
  if (!gate) return;
  // Alert immediately, before the potentially long human-wait window.
  void notifyStakeGate(gate, page.url());
  await showScraperWindow(page).catch(() => undefined);
  if (gate.startsWith('HTTP ')) {
    throw new StakeGateError(gate);
  }
  console.warn(`Stake: ${gate}; solve it once in the visible window (${timeoutMs} ms max)`);
  while (Date.now() < deadline) {
    await page.waitForTimeout(3000);
    gate = await stakeGate(page);
    if (!gate) {
      /*
       * The 403/429 was the initial navigation response, not a DOM marker. A
       * human just cleared the challenge, so re-check the same page once; a
       * second 403 is a real block and must stop.
       */
      if (status === 403 || status === 429) {
        const response = await page
          .reload({ waitUntil: 'domcontentloaded', timeout: 60_000 })
          .catch(() => null);
        const reloaded = await stakeGate(page, response?.status() ?? null);
        if (reloaded) {
          if (reloaded.startsWith('HTTP ')) throw new StakeGateError(reloaded);
          /*
           * A second visible challenge after the 403 reload is still solvable
           * by the operator. Do not discard the session just because the
           * intercept ran twice; continue the same bounded human wait.
           */
          gate = reloaded;
          status = null;
          continue;
        }
      }
      return;
    }
  }
  throw new StakeGateError(`${gate} was not cleared in ${timeoutMs} ms`);
}

/** Serialised by Playwright inside the page. */
function readRows(): StakeRow[] {
  const rows: StakeRow[] = [];
  /*
   * Keep the date/timestamp extraction inline: Playwright serialises this
   * function into the browser, where module-level helpers do not exist.
   * `.fixture-wrapper` wraps a whole league section, not one fixture. The
   * per-fixture node is the preview, and its link is an absolute overlay
   * sibling carrying the accessible title in `.sr-only`.
   */
  for (const link of document.querySelectorAll('a[href*="/sports/"]')) {
    const title = link.querySelector('.sr-only')?.textContent?.trim() ?? '';
    if (!title) continue;
    const href = link.getAttribute('href') ?? '';
    const container = link.parentElement;
    const preview = container?.querySelector('[data-testid="fixture-preview"]')
      ?? link.closest('[data-testid="fixture-preview"]');
    if (!href || !preview) continue;
    const previewText = (preview as HTMLElement).innerText?.replace(/\s+/g, ' ').trim() ?? '';
    const dateMatch = /(?:Today|Tomorrow|Сегодня|Завтра)\s+\d{1,2}:\d{2}\s*(?:AM|PM)?/i.exec(previewText)
      ?? /(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{1,2}:\d{2}\s*(?:AM|PM)?/i.exec(previewText)
      ?? /(?:Пн|Вт|Ср|Чт|Пт|Сб|Вс),?\s+\d{1,2}\s+[А-Яа-яЁё]{3,}\.?\s+\d{1,2}:\d{2}/i.exec(previewText);
    const date = preview
      .querySelector('.fixture-details')
      ?.textContent?.replace(/\s+/g, ' ')
      .trim()
      ?? dateMatch?.[0]?.trim()
      ?? '';
    const timestampMatch = /\/(\d{13})-[^/?#]+/.exec(href);
    const startTime = timestampMatch
      ? new Date(Number(timestampMatch[1])).toISOString()
      : null;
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
    if ((date || startTime) && odds.length >= 2) {
      rows.push({ href, title, date, startTime, odds });
    }
  }
  return rows;
}

/**
 * Serialised by Playwright inside the page. Live previews no longer carry the
 * prematch `.sr-only` title; the teams are exposed as `role="group"
 * aria-label` on the competitor rows, and the event link is the team anchor
 * inside the preview. Suspended outcomes simply have no
 * `[data-testid="fixture-odds"]` child, so the node remains in the list until
 * the converter drops it.
 */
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
      // The preview's parent starts with the visible "Home - Away" title,
      // followed by the live badge and the current map/period.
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

/**
 * Per-read page diagnostics. Kept in one `evaluate` call so a warm cycle costs
 * one DOM walk for rows and one short probe for liveness/gate evidence.
 */
export interface StakeLivePageStatus {
  url: string;
  title: string;
  readyState: string;
  bodyLength: number;
  empty: boolean;
  gate: string | null;
  heartbeat: {
    installedAt: number;
    mutations: number;
    lastMutationAt: number;
  } | null;
}

function readLivePageStatus(): StakeLivePageStatus {
  const text = document.body?.innerText ?? '';
  const title = document.title ?? '';
  const state = (
    window as unknown as {
      __stakeLiveObserver?: {
        installedAt: number;
        mutations: number;
        lastMutationAt: number;
      };
    }
  ).__stakeLiveObserver;
  let gate: string | null = null;
  if (/just a moment|performing security verification|verify you are human|checking your browser|security check|are you a robot|выполнение проверки безопасности|один момент|проверка безопасности|подтвердите, что вы человек|проверяем, что вы не робот|access denied|attention required|доступ ограничен/i.test(`${title}\n${text.slice(0, 3000)}`)) {
    gate = 'Cloudflare security check';
  } else if (document.querySelector(
    '#challenge-form, .cf-turnstile, #cf-challenge-running, #challenge-stage, iframe[src*="challenges.cloudflare.com"]',
  )) {
    gate = 'Cloudflare challenge';
  } else if (/\/cdn-cgi\/challenge-platform|\/cdn-cgi\/l\/chk_|challenges\.cloudflare\.com/i.test(location.href)) {
    gate = 'Cloudflare challenge URL';
  }
  return {
    url: location.href,
    title,
    readyState: document.readyState,
    bodyLength: text.length,
    empty: /Результаты в режиме лайв недоступны|no live (?:events|results)|no events/i.test(text),
    gate,
    heartbeat: state
      ? {
          installedAt: state.installedAt,
          mutations: state.mutations,
          lastMutationAt: state.lastMutationAt,
        }
      : null,
  };
}

/**
 * Installed before every navigation. The observer is a liveness heartbeat, not
 * a price source: a page that mutates ads every second but stops updating the
 * odds still needs the explicit soft refresh driven by `changedAt`.
 */
function installLiveObserver(): void {
  const holder = window as unknown as {
    __stakeLiveObserver?: {
      installedAt: number;
      mutations: number;
      lastMutationAt: number;
    };
  };
  if (holder.__stakeLiveObserver) {
    holder.__stakeLiveObserver.lastMutationAt = Math.max(
      holder.__stakeLiveObserver.lastMutationAt,
      Date.now(),
    );
    return;
  }
  const state = {
    installedAt: Date.now(),
    mutations: 0,
    lastMutationAt: Date.now(),
  };
  const observer = new MutationObserver((records) => {
    state.mutations += records.length;
    state.lastMutationAt = Date.now();
  });
  observer.observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['aria-label', 'class', 'data-testid'],
  });
  holder.__stakeLiveObserver = state;
}

function stakeLiveMarkersPresent(): boolean {
  if (document.querySelector('[data-testid="fixture-preview"]')) return true;
  const text = document.body?.innerText ?? '';
  return /Результаты в режиме лайв недоступны|no live (?:events|results)|no events/i.test(text);
}

async function waitForStakeLiveMarkers(page: Page, timeoutMs = 20_000): Promise<void> {
  await page.waitForFunction(stakeLiveMarkersPresent, undefined, { timeout: timeoutMs }).catch(
    () => undefined,
  );
}

/** True when the tab is still on the live page for `sport`. */
function stakeLiveUrlMatches(url: string, sport: string): boolean {
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, '');
    return pathname.endsWith(`/sports/live/${sport}`);
  } catch {
    return false;
  }
}

export type StakeLiveRefreshReason =
  | 'missing'
  | 'url'
  | 'empty'
  | 'mutation'
  | 'age';

export interface StakeLiveTabHealthInput {
  sport: string;
  url: string;
  now: number;
  hydratedAt: number;
  needsHydrate: boolean;
  emptySince: number | null;
  lastMutationAt: number | null;
  softRefreshMs: number;
  emptyRefreshMs: number;
  staleMutationMs: number;
}

/**
 * Decide why a persistent tab should navigate again. Pure and pinned by tests:
 * `null` means "keep reading in place".
 */
export function stakeLiveRefreshReason(
  input: StakeLiveTabHealthInput,
): StakeLiveRefreshReason | null {
  if (input.needsHydrate || !input.url) return 'missing';
  if (!stakeLiveUrlMatches(input.url, input.sport)) return 'url';
  if (
    input.emptySince !== null &&
    input.now - input.emptySince >= input.emptyRefreshMs
  ) {
    return 'empty';
  }
  if (
    input.lastMutationAt !== null &&
    input.now - input.lastMutationAt >= input.staleMutationMs
  ) {
    return 'mutation';
  }
  if (input.now - input.hydratedAt >= input.softRefreshMs) return 'age';
  return null;
}

/**
 * CDP JS-heap read used by the per-tab memory cap. Returns null instead of
 * throwing: a failed metric must not turn a healthy scrape into an error.
 */
export async function stakePageHeapMb(page: Page): Promise<number | null> {
  let cdp: CDPSession | null = null;
  try {
    cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const result = (await cdp.send('Performance.getMetrics')) as {
      metrics?: Array<{ name: string; value: number }>;
    };
    const heap = result.metrics?.find((metric) => metric.name === 'JSHeapUsedSize')?.value;
    return typeof heap === 'number' && Number.isFinite(heap)
      ? heap / (1024 * 1024)
      : null;
  } catch {
    return null;
  } finally {
    await cdp?.detach().catch(() => undefined);
  }
}

/** Files needed to revive a browser session (cookies decrypt with Local State). */
const PROFILE_SEED_FILES = [
  'Local State',
  'Default/Preferences',
  'Default/Secure Preferences',
  'Default/Network/Cookies',
  'Default/Network/Cookies-journal',
  'Default/Cookies',
  'Default/Cookies-journal',
] as const;

function fileHasBytes(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).size > 0;
  } catch {
    return false;
  }
}

function copyProfileFile(sourceRoot: string, relative: string): boolean {
  const source = join(sourceRoot, relative);
  if (!existsSync(source)) return false;
  const destination = join(LIVE_PROFILE, relative);
  try {
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
    return true;
  } catch {
    return false;
  }
}

/**
 * Seed the dedicated live profile once. A running Chromium keeps its cookie
 * database open without FILE_SHARE_READ on Windows, so copying the production
 * `stake-en` profile can legitimately fail while its prematch worker is alive.
 * In that case the live browser starts without cookies and the normal visible
 * Cloudflare wait asks a human to pass the check; no CAPTCHA is ever clicked.
 * `SCRAPE_STAKE_LIVE_SEED` can point at an unlocked profile snapshot instead.
 */
function seedLiveProfile(): { cookies: boolean; seed: string | null } {
  const liveCookies = join(LIVE_PROFILE, 'Default', 'Network', 'Cookies');
  const liveLocalState = join(LIVE_PROFILE, 'Local State');
  if (fileHasBytes(liveCookies) && fileHasBytes(liveLocalState)) {
    return { cookies: true, seed: null };
  }

  const candidates: string[] = [];
  const push = (candidate: string | null): void => {
    if (!candidate) return;
    const absolute = resolve(candidate);
    if (absolute === resolve(LIVE_PROFILE) || candidates.includes(absolute)) return;
    candidates.push(absolute);
  };
  push(LIVE_SEED);
  push(PROFILE);
  /*
   * A diagnostic snapshot (for example `stake-probe`) is often unlocked and
   * still carries a valid Cloudflare clearance. Prefer any such sibling over
   * starting from an empty profile, which would force a human check on every
   * restart.
   */
  try {
    for (const entry of readdirSync(PROFILE_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^stake/i.test(entry.name)) continue;
      const candidate = join(PROFILE_ROOT, entry.name);
      if (fileHasBytes(join(candidate, 'Default', 'Network', 'Cookies'))) push(candidate);
    }
  } catch {
    /* profile root may not exist yet */
  }

  for (const seed of candidates) {
    if (!existsSync(seed)) continue;
    let cookies = false;
    for (const relative of PROFILE_SEED_FILES) {
      const copied = copyProfileFile(seed, relative);
      if (relative.includes('Cookies')) cookies = cookies || copied;
    }
    if (cookies) return { cookies: true, seed };
    console.warn(
      `Stake live: could not copy the cookie database from ${seed}; ` +
        'trying the next profile snapshot.',
    );
  }
  return { cookies: false, seed: null };
}

interface StakePersistentTabState {
  sport: string;
  page: Page | null;
  hydratedAt: number;
  lastReadAt: number;
  lastSuccessfulReadAt: number;
  lastMutationAt: number | null;
  emptySince: number | null;
  lastStatus: number | null;
  statusAt: number;
  needsHydrate: boolean;
  crashed: boolean;
  refreshCount: number;
  restartCount: number;
  readErrors: number;
  heapMb: number | null;
}

export interface StakePersistentLiveDeps {
  launchContext: () => Promise<BrowserContext>;
  measureHeapMb?: (page: Page) => Promise<number | null>;
  now?: () => number;
  log?: (level: 'info' | 'warn', message: string, data?: Record<string, unknown>) => void;
}

export interface StakePersistentLiveTabStats {
  sport: string;
  url: string | null;
  isClosed: boolean;
  needsHydrate: boolean;
  lastStatus: number | null;
  hydratedAt: string | null;
  lastReadAt: string | null;
  lastSuccessfulReadAt: string | null;
  emptySince: string | null;
  lastMutationAt: string | null;
  heapMb: number | null;
  refreshCount: number;
  restartCount: number;
  readErrors: number;
}

export interface StakePersistentLiveStats {
  cycles: number;
  restarts: number;
  contextStartedAt: string | null;
  lastSoftRefreshAt: string | null;
  recyclePending: string | null;
  gateBlockedUntil: string | null;
  lastGate: string | null;
  tabs: StakePersistentLiveTabStats[];
}

function timestamp(value: number | null): string | null {
  return value !== null && value > 0 ? new Date(value).toISOString() : null;
}

function safePageUrl(page: Page): string | null {
  try {
    return page.url();
  } catch {
    return null;
  }
}

/**
 * Production lifecycle for the opt-in three-tab live path.
 *
 * One BrowserContext owns exactly `SPORTS.length` pages. Each page is hydrated
 * once, then read in place. Navigation happens only through the soft-refresh
 * heartbeat, an empty/stale page, a closed/crashed page, or a context recycle.
 * All timers are demand-driven: no `setInterval` exists here.
 */
export class StakePersistentLiveSession {
  private readonly options: StakePersistentLiveOptions;
  private readonly deps: StakePersistentLiveDeps;
  private ctx: BrowserContext | null = null;
  private tabs: StakePersistentTabState[] = [];
  private starting: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private contextStartedAt = 0;
  private cycles = 0;
  private restarts = 0;
  private lastSoftRefreshAt = 0;
  private lastMemoryCheckAt = 0;
  private recyclePending: string | null = null;
  private gateBlockedUntil = 0;
  private lastGate: string | null = null;
  private readonly changedBySport = new Map<
    string,
    Map<string, StakeLiveChangeRecord>
  >();

  constructor(options: StakePersistentLiveOptions, deps: StakePersistentLiveDeps) {
    this.options = options;
    this.deps = deps;
  }

  private nowMs(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private log(
    level: 'info' | 'warn',
    message: string,
    data?: Record<string, unknown>,
  ): void {
    if (this.deps.log) {
      this.deps.log(level, message, data);
      return;
    }
    const line = data ? `${message} ${JSON.stringify(data)}` : message;
    if (level === 'warn') console.warn(line);
    else console.info(line);
  }

  /**
   * Serialise cycles so a slow human-wait cannot overlap a second read. The
   * queue is a promise chain, not a timer; it is bounded by the caller's loop.
   */
  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    const run = this.queue.then(
      () => this.runCycle(now),
      () => this.runCycle(now),
    );
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async runCycle(now: Date): Promise<RawQuote[]> {
    try {
      return await this.runCycleInner(now);
    } catch (error) {
      if (error instanceof StakeGateError) this.rememberGate(error);
      throw error;
    }
  }

  private async runCycleInner(now: Date): Promise<RawQuote[]> {
    if (this.disposed) throw new Error('Stake live persistent: session disposed');
    const nowMs = this.nowMs();
    if (this.gateBlockedUntil > nowMs) {
      throw new StakeGateError(this.lastGate ?? 'challenge cooldown');
    }

    await this.ensureSession();

    if (this.recyclePending) {
      const reason = this.recyclePending;
      this.recyclePending = null;
      await this.restartContext(reason);
    } else {
      const recycleReason = this.recycleReason(nowMs);
      if (recycleReason) await this.restartContext(recycleReason);
    }

    this.cycles += 1;
    const errors: string[] = [];

    /*
     * Recover closed/crashed pages and finish any hydration that was deferred
     * by a transient failure. A gate here is fatal for the cycle: publishing
     * only the healthy tabs would silently hide a live-source outage.
     */
    for (const tab of this.tabs) {
      try {
        if (!tab.page || tab.page.isClosed() || tab.crashed) {
          await this.ensureTabPage(tab);
        }
        if (tab.needsHydrate) {
          const hydrated = await this.hydrateTab(tab, 'missing');
          if (!hydrated) errors.push(`${tab.sport}: hydration failed`);
        }
      } catch (error) {
        if (error instanceof StakeGateError) throw error;
        errors.push(`${tab.sport}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    await this.maybeSoftRefresh(nowMs);

    const settled = await Promise.allSettled(
      this.tabs.map((tab) => this.readTab(tab, nowMs)),
    );
    const quotes: RawQuote[] = [];
    let pagesRead = 0;
    for (let index = 0; index < settled.length; index += 1) {
      const result = settled[index]!;
      const tab = this.tabs[index]!;
      if (result.status === 'rejected') {
        const reason = result.reason;
        if (reason instanceof StakeGateError) throw reason;
        tab.readErrors += 1;
        tab.needsHydrate = true;
        errors.push(`${tab.sport}: ${reason instanceof Error ? reason.message : String(reason)}`);
        continue;
      }
      pagesRead += 1;
      quotes.push(...result.value);
    }

    if (pagesRead === 0) {
      throw new Error(
        `Stake live persistent: no tab rendered${errors.length ? ` (${errors.slice(0, 2).join('; ')})` : ''}`,
      );
    }

    /*
     * Memory is sampled after reads so the number covers the DOM/WS work the
     * cap is meant to bound. A breach schedules a recycle for the next cycle;
     * the current snapshot is still valid and is returned.
     */
    await this.maybeMeasureMemory(nowMs);

    this.lastGate = null;
    this.gateBlockedUntil = 0;
    return quotes;
  }

  private async ensureSession(): Promise<void> {
    if (this.disposed) throw new Error('Stake live persistent: session disposed');
    if (
      this.ctx &&
      this.isContextAlive() &&
      this.tabs.length === SPORTS.length &&
      this.tabs.some((tab) => tab.page !== null && !tab.page.isClosed())
    ) {
      return;
    }
    if (this.starting) {
      await this.starting;
      return;
    }
    this.starting = this.startSession().finally(() => {
      this.starting = null;
    });
    await this.starting;
  }

  private isContextAlive(): boolean {
    if (!this.ctx) return false;
    try {
      return this.ctx.browser()?.isConnected() !== false;
    } catch {
      return false;
    }
  }

  private async startSession(): Promise<void> {
    if (this.disposed) throw new Error('Stake live persistent: session disposed');

    if (!this.ctx || !this.isContextAlive()) {
      if (this.ctx) await this.ctx.close().catch(() => undefined);
      this.ctx = null;
      const ctx = await this.deps.launchContext();
      if (this.disposed) {
        await ctx.close().catch(() => undefined);
        throw new Error('Stake live persistent: session disposed during launch');
      }
      this.ctx = ctx;
      this.contextStartedAt = this.nowMs();
      this.cycles = 0;
      this.lastMemoryCheckAt = 0;
      this.tabs = [];
      this.changedBySport.clear();
      ctx.on('close', () => {
        if (this.ctx !== ctx) return;
        this.ctx = null;
        this.tabs = [];
        this.changedBySport.clear();
      });
      this.log('info', 'Stake live persistent: browser context started');
    }

    if (!this.ctx) throw new Error('Stake live persistent: context unavailable');
    const assigned = new Set(
      this.tabs.map((tab) => tab.page).filter((page): page is Page => page !== null),
    );
    const existing = this.ctx
      .pages()
      .filter((page) => !page.isClosed() && !assigned.has(page));

    for (const sport of SPORTS) {
      let tab = this.tabs.find((candidate) => candidate.sport === sport);
      if (!tab) {
        tab = this.newTabState(sport);
        this.tabs.push(tab);
      }
      if (!tab.page || tab.page.isClosed()) {
        const page = existing.shift() ?? (await this.ctx.newPage());
        tab.page = page;
        tab.needsHydrate = true;
        tab.crashed = false;
        this.instrumentPage(tab, page);
        await minimizeScraperWindow(page).catch(() => undefined);
        await this.installObserver(page);
      }
    }

    for (const tab of this.tabs) {
      if (!tab.needsHydrate) continue;
      await this.hydrateTab(tab, 'initial');
    }
  }

  private newTabState(sport: string): StakePersistentTabState {
    return {
      sport,
      page: null,
      hydratedAt: 0,
      lastReadAt: 0,
      lastSuccessfulReadAt: 0,
      lastMutationAt: null,
      emptySince: null,
      lastStatus: null,
      statusAt: 0,
      needsHydrate: true,
      crashed: false,
      refreshCount: 0,
      restartCount: 0,
      readErrors: 0,
      heapMb: null,
    };
  }

  private instrumentPage(tab: StakePersistentTabState, page: Page): void {
    page.on('close', () => {
      if (tab.page === page) tab.page = null;
    });
    page.on('crash', () => {
      tab.crashed = true;
      tab.needsHydrate = true;
    });
    page.on('response', (response) => {
      if (!response.request().isNavigationRequest()) return;
      const frame = response.frame();
      if (frame && frame.parentFrame()) return;
      tab.lastStatus = response.status();
      tab.statusAt = this.nowMs();
    });
    page.on('framenavigated', (frame) => {
      if (frame.parentFrame()) return;
      tab.statusAt = this.nowMs();
    });
  }

  private async installObserver(page: Page): Promise<void> {
    await page.addInitScript(installLiveObserver).catch(() => undefined);
    await page.evaluate(installLiveObserver).catch(() => undefined);
  }

  private async ensureTabPage(tab: StakePersistentTabState): Promise<Page> {
    if (tab.page && !tab.page.isClosed() && !tab.crashed) return tab.page;
    if (!this.ctx || !this.isContextAlive()) {
      throw new Error('Stake live persistent: context is not connected');
    }
    const old = tab.page;
    const page = await this.ctx.newPage();
    if (this.disposed) {
      await page.close().catch(() => undefined);
      throw new Error('Stake live persistent: session disposed');
    }
    tab.page = page;
    tab.crashed = false;
    tab.needsHydrate = true;
    tab.hydratedAt = 0;
    tab.emptySince = null;
    tab.restartCount += 1;
    tab.heapMb = null;
    // A recreated page is a new DOM session; do not carry old change stamps.
    this.changedBySport.delete(tab.sport);
    this.instrumentPage(tab, page);
    await minimizeScraperWindow(page).catch(() => undefined);
    await this.installObserver(page);
    if (old && !old.isClosed()) await old.close().catch(() => undefined);
    this.log('warn', 'Stake live persistent: tab restarted', { sport: tab.sport });
    return page;
  }

  private async hydrateTab(
    tab: StakePersistentTabState,
    reason: 'initial' | StakeLiveRefreshReason,
  ): Promise<boolean> {
    const started = this.nowMs();
    try {
      const page = await this.ensureTabPage(tab);
      const target = `https://stake.com/ru/sports/live/${tab.sport}`;
      const response: Response | null = await page.goto(target, {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      });
      const status = response?.status() ?? null;
      await waitForStakeGate(page, status, this.options.humanWaitMs);
      if (status !== null && status >= 400) {
        throw new Error(`HTTP ${status}`);
      }
      if (!stakeLiveUrlMatches(page.url(), tab.sport)) {
        throw new Error(`unexpected URL ${page.url()}`);
      }
      await waitForStakeLiveMarkers(page);
      if (this.options.settleMs > 0) await page.waitForTimeout(this.options.settleMs);
      await page.evaluate(installLiveObserver).catch(() => undefined);

      tab.hydratedAt = this.nowMs();
      /*
       * `waitForStakeGate` may have reloaded a 403/429 page after a human
       * cleared it. The original status is stale evidence; keeping it would
       * make the next read reject a perfectly healthy page.
       */
      tab.lastStatus =
        status === 403 || status === 429 ? 200 : status;
      tab.statusAt = tab.hydratedAt;
      tab.lastMutationAt = null;
      tab.emptySince = null;
      tab.needsHydrate = false;
      tab.crashed = false;
      tab.readErrors = 0;
      /*
       * A soft refresh deliberately keeps the per-sport changedAt map: after
       * the reload the same outcome is compared with its pre-reload value, so
       * an unchanged price keeps its original change time. Only a recreated
       * tab or browser context clears the map.
       */
      if (reason !== 'initial') {
        tab.refreshCount += 1;
        this.lastSoftRefreshAt = tab.hydratedAt;
      }
      this.log('info', 'Stake live persistent: tab hydrated', {
        sport: tab.sport,
        reason,
        status,
        ms: tab.hydratedAt - started,
      });
      return true;
    } catch (error) {
      tab.needsHydrate = true;
      tab.readErrors += 1;
      if (error instanceof StakeGateError) throw error;
      this.log('warn', 'Stake live persistent: tab hydration failed', {
        sport: tab.sport,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private async maybeSoftRefresh(nowMs: number): Promise<void> {
    const candidates = this.tabs
      .filter((tab) => tab.page !== null && !tab.page.isClosed() && !tab.needsHydrate)
      .map((tab) => ({
        tab,
        reason: stakeLiveRefreshReason({
          sport: tab.sport,
          url: tab.page!.url(),
          now: nowMs,
          hydratedAt: tab.hydratedAt,
          needsHydrate: tab.needsHydrate,
          emptySince: tab.emptySince,
          lastMutationAt: tab.lastMutationAt,
          softRefreshMs: this.options.softRefreshMs,
          emptyRefreshMs: this.options.emptyRefreshMs,
          staleMutationMs: this.options.staleMutationMs,
        }),
      }))
      .filter(
        (candidate): candidate is { tab: StakePersistentTabState; reason: StakeLiveRefreshReason } =>
          candidate.reason !== null,
      )
      .sort((left, right) => {
        const priority = (reason: StakeLiveRefreshReason): number =>
          reason === 'age' ? 2 : 1;
        return (
          priority(left.reason) - priority(right.reason) ||
          left.tab.hydratedAt - right.tab.hydratedAt
        );
      });

    if (candidates.length === 0) return;
    const next = candidates[0]!;
    /*
     * Spread age refreshes over the cycle cadence so three tabs never navigate
     * in the same burst. A stale/empty/URL reason bypasses the spacing; it is
     * already a health signal, not a routine heartbeat.
     */
    if (next.reason === 'age') {
      /*
       * Spread the three age refreshes instead of navigating them in one
       * burst. The per-tab `hydratedAt` already enforces the 60 s period; this
       * small floor only prevents two tabs from navigating in the same second
       * when the worker cadence is very fast.
       */
      const spacing = Math.min(
        5_000,
        Math.max(1_000, Math.floor(this.options.softRefreshMs / SPORTS.length)),
      );
      if (this.lastSoftRefreshAt > 0 && nowMs - this.lastSoftRefreshAt < spacing) {
        return;
      }
    }
    await this.hydrateTab(next.tab, next.reason);
  }

  private async readTab(tab: StakePersistentTabState, nowMs: number): Promise<RawQuote[]> {
    const page = tab.page;
    if (!page || page.isClosed()) {
      tab.needsHydrate = true;
      throw new Error('page is closed');
    }
    if (tab.needsHydrate) throw new Error('page needs hydration');

    const status =
      tab.statusAt > 0 && nowMs - tab.statusAt <= 60_000 ? tab.lastStatus : null;
    if (status === 403 || status === 429) {
      await waitForStakeGate(page, status, this.options.humanWaitMs);
      tab.lastStatus = 200;
      tab.statusAt = nowMs;
    }
    if (!stakeLiveUrlMatches(page.url(), tab.sport)) {
      tab.needsHydrate = true;
      throw new Error(`unexpected URL ${page.url()}`);
    }

    /*
     * One probe per tab returns the title/body/URL gate decision plus the DOM
     * mutation heartbeat. It is intentionally cheap: no selector walk here.
     */
    const pageStatus = await page.evaluate(readLivePageStatus);
    if (pageStatus.gate) {
      await waitForStakeGate(page, status, this.options.humanWaitMs);
      tab.needsHydrate = true;
      throw new Error(`gate cleared on ${tab.sport}; reload required`);
    }

    const domRows = await page.evaluate(readLiveRows);
    const readAt = new Date(this.nowMs());
    const rows = domRows
      .map((row) => stakeLiveDomRowToRow(row))
      .filter((row): row is StakeRow => row !== null);
    const converted = stakeLiveRowsToQuotes(rows, tab.sport, readAt);
    const stamped = applyStakeLiveChangedAt(
      converted,
      readAt,
      this.changedBySport.get(tab.sport),
    );
    this.changedBySport.set(tab.sport, stamped.state);

    tab.lastReadAt = readAt.getTime();
    tab.lastSuccessfulReadAt = readAt.getTime();
    tab.lastStatus = 200;
    tab.statusAt = readAt.getTime();
    tab.lastMutationAt = pageStatus.heartbeat?.lastMutationAt ?? null;
    tab.readErrors = 0;

    if (domRows.length === 0) {
      if (tab.emptySince === null) tab.emptySince = readAt.getTime();
      if (pageStatus.bodyLength < 200 || pageStatus.readyState !== 'complete') {
        tab.needsHydrate = true;
        throw new Error(`blank live page (${pageStatus.bodyLength} bytes)`);
      }
    } else {
      tab.emptySince = null;
    }

    return stamped.quotes;
  }

  private recycleReason(nowMs: number): string | null {
    if (
      this.options.contextMaxAgeMs > 0 &&
      this.contextStartedAt > 0 &&
      nowMs - this.contextStartedAt >= this.options.contextMaxAgeMs
    ) {
      return `context age ${nowMs - this.contextStartedAt} ms`;
    }
    if (
      this.options.contextMaxCycles > 0 &&
      this.cycles >= this.options.contextMaxCycles
    ) {
      return `context cycles ${this.cycles}`;
    }
    return null;
  }

  private async maybeMeasureMemory(nowMs: number): Promise<void> {
    if (this.options.memoryCapMb <= 0) return;
    if (
      this.options.memoryCheckMs > 0 &&
      this.lastMemoryCheckAt > 0 &&
      nowMs - this.lastMemoryCheckAt < this.options.memoryCheckMs
    ) {
      return;
    }
    this.lastMemoryCheckAt = nowMs;
    const measure = this.deps.measureHeapMb ?? stakePageHeapMb;
    for (const tab of this.tabs) {
      if (!tab.page || tab.page.isClosed()) continue;
      const heap = await measure(tab.page).catch(() => null);
      tab.heapMb = heap;
      if (heap !== null && heap > this.options.memoryCapMb) {
        this.recyclePending = `memory ${heap.toFixed(1)} MB > ${this.options.memoryCapMb} MB`;
        this.log('warn', 'Stake live persistent: memory cap exceeded', {
          sport: tab.sport,
          heapMb: Number(heap.toFixed(1)),
          capMb: this.options.memoryCapMb,
        });
        break;
      }
    }
  }

  private rememberGate(error: StakeGateError): void {
    this.lastGate = error.gate;
    this.gateBlockedUntil = this.nowMs() + this.options.gateCooldownMs;
    this.log('warn', 'Stake live persistent: challenge detected', {
      gate: error.gate,
      cooldownMs: this.options.gateCooldownMs,
    });
    void notifyStakeGate(error.gate, 'persistent live tabs');
  }

  private async restartContext(reason: string): Promise<void> {
    this.restarts += 1;
    this.log('warn', 'Stake live persistent: recycling browser context', { reason });
    await this.closeContext(reason);
    await this.ensureSession();
  }

  private async closeContext(reason: string): Promise<void> {
    const ctx = this.ctx;
    this.ctx = null;
    this.tabs = [];
    this.changedBySport.clear();
    this.contextStartedAt = 0;
    this.lastMemoryCheckAt = 0;
    this.lastSoftRefreshAt = 0;
    this.recyclePending = null;
    if (ctx) {
      await ctx.close().catch(() => undefined);
      this.log('info', 'Stake live persistent: browser context closed', { reason });
    }
  }

  /** Structured diagnostics for operators and the shadow run. */
  stats(): StakePersistentLiveStats {
    return {
      cycles: this.cycles,
      restarts: this.restarts,
      contextStartedAt: timestamp(this.contextStartedAt),
      lastSoftRefreshAt: timestamp(this.lastSoftRefreshAt),
      recyclePending: this.recyclePending,
      gateBlockedUntil: timestamp(this.gateBlockedUntil),
      lastGate: this.lastGate,
      tabs: this.tabs.map((tab) => ({
        sport: tab.sport,
        url: tab.page ? safePageUrl(tab.page) : null,
        isClosed: tab.page ? tab.page.isClosed() : true,
        needsHydrate: tab.needsHydrate,
        lastStatus: tab.lastStatus,
        hydratedAt: timestamp(tab.hydratedAt),
        lastReadAt: timestamp(tab.lastReadAt),
        lastSuccessfulReadAt: timestamp(tab.lastSuccessfulReadAt),
        emptySince: timestamp(tab.emptySince),
        lastMutationAt: timestamp(tab.lastMutationAt),
        heapMb: tab.heapMb,
        refreshCount: tab.refreshCount,
        restartCount: tab.restartCount,
        readErrors: tab.readErrors,
      })),
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.closeContext('dispose');
    await this.starting?.catch(() => undefined);
    await this.queue.catch(() => undefined);
    await this.closeContext('dispose-finished');
  }
}

function stakeLiveLaunchArgs(): string[] {
  return [
    '--disable-blink-features=AutomationControlled',
    '--no-sandbox',
    // Full headed browser, minimized until a Cloudflare check needs a human.
    '--window-size=1400,1000',
    ...scraperWindowArgs(),
  ];
}

/**
 * Launch the dedicated live profile. Both live paths share this exactly so a
 * flag flip cannot change the browser fingerprint or the seeded cookies.
 */
async function launchStakeLiveContext(): Promise<BrowserContext> {
  mkdirSync(LIVE_PROFILE, { recursive: true });
  const seeded = seedLiveProfile();
  if (!seeded.cookies) {
    console.warn(
      'Stake live: no readable session cookies in the live profile; ' +
        'the visible Cloudflare window may need a human check.',
    );
  }
  return chromium.launchPersistentContext(LIVE_PROFILE, {
    headless: false,
    viewport: null,
    locale: 'ru-RU',
    userAgent: UA,
    args: stakeLiveLaunchArgs(),
  });
}

let liveCtx: BrowserContext | null = null;
let livePage: Page | null = null;
let liveStarting: Promise<Page> | null = null;

async function ensureLivePage(): Promise<Page> {
  if (liveCtx && livePage && !livePage.isClosed()) return livePage;
  if (liveStarting) return liveStarting;

  if (liveCtx) {
    // The context is still alive but its last tab was closed: reuse it instead
    // of launching a second browser on the same user-data-dir.
    const page =
      liveCtx.pages().find((candidate) => !candidate.isClosed()) ??
      (await liveCtx.newPage().catch(() => null));
    if (page) {
      livePage = page;
      return page;
    }
    await disposeStakeLive().catch(() => undefined);
  }

  liveStarting = (async () => {
    const ctx = await launchStakeLiveContext();
    ctx.on('close', () => {
      liveCtx = null;
      livePage = null;
    });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await minimizeScraperWindow(page);
    liveCtx = ctx;
    livePage = page;
    return page;
  })().finally(() => {
    liveStarting = null;
  });

  return liveStarting;
}

let persistentLive: StakePersistentLiveSession | null = null;

function persistentLiveSession(): StakePersistentLiveSession {
  persistentLive ??= new StakePersistentLiveSession(stakePersistentLiveOptions(), {
    launchContext: launchStakeLiveContext,
    measureHeapMb: stakePageHeapMb,
  });
  return persistentLive;
}

/** Diagnostics for the persistent path; null when the flag has not been used. */
export function stakePersistentLiveStats(): StakePersistentLiveStats | null {
  return persistentLive?.stats() ?? null;
}

/** Separate lifecycle for the persistent tabs. */
export async function disposeStakePersistentLive(): Promise<void> {
  const session = persistentLive;
  persistentLive = null;
  await session?.dispose().catch(() => undefined);
}

/** Close both live contours without touching the prematch adapter's context. */
export async function disposeStakeLive(): Promise<void> {
  await disposeStakePersistentLive();
  await liveCtx?.close().catch(() => undefined);
  liveCtx = null;
  livePage = null;
}

/**
 * Historical live path: one page, three `page.goto` calls per cycle. Kept
 * byte-for-byte for `STAKE_PERSISTENT_LIVE` off, with the only change being the
 * title/HTTP-status-aware gate check required by the shadow report.
 */
async function fetchStakeLiveQuotesViaGoto(now: Date): Promise<RawQuote[]> {
  const page = await ensureLivePage();
  const quotes: RawQuote[] = [];
  const errors: string[] = [];
  let pagesLoaded = 0;

  const settleMs = Math.max(
    0,
    Number(process.env.SCRAPE_STAKE_LIVE_SETTLE_MS ?? 1200),
  );

  for (const sport of SPORTS) {
    try {
      const response = await page.goto(`https://stake.com/ru/sports/live/${sport}`, {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      });
      await waitForStakeGate(page, response?.status() ?? null);
      // Resolve as soon as either a live row or the explicit empty-list message
      // appears. Without the empty marker a page with no events would burn the
      // whole selector timeout on every cycle.
      await waitForStakeLiveMarkers(page);
      if (settleMs > 0) await page.waitForTimeout(settleMs);

      const domRows = await page.evaluate(readLiveRows);
      const rows = domRows
        .map((row) => stakeLiveDomRowToRow(row))
        .filter((row): row is StakeRow => row !== null);
      pagesLoaded += 1;
      quotes.push(...stakeLiveRowsToQuotes(rows, sport, now));
    } catch (error) {
      if (error instanceof StakeGateError) {
        void notifyStakeGate(error.gate, `${sport} live page`);
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${sport}: ${message}`);
      console.warn(`Stake live: ${sport} page failed: ${message}`);
    }
  }

  if (pagesLoaded === 0) {
    throw new Error(
      `Stake live: no live page rendered${errors.length ? ` (${errors.slice(0, 2).join('; ')})` : ''}`,
    );
  }
  return quotes;
}

/**
 * Read only the three live esports pages on a dedicated copy of the profile.
 * The premarkets worker owns `stake-en`; this function never opens it while
 * that process is running.
 *
 * `STAKE_PERSISTENT_LIVE=false` (default) keeps the 3 x goto path above. When
 * true, one context owns three hydrated tabs and each cycle only reads the DOM.
 */
export async function fetchStakeLiveQuotes(now: Date): Promise<RawQuote[]> {
  if (stakeLiveFetchMode() === 'persistent') {
    return persistentLiveSession().fetchQuotes(now);
  }
  return fetchStakeLiveQuotesViaGoto(now);
}

export class StakeAdapter implements SourceAdapter {
  readonly id = 'stake' as const;
  readonly displayName = 'Stake';
  readonly kind = 'browser_session' as const;
  readonly officiallySupported = true;
  readonly accessNote =
    'Browser-only: Cloudflare/Kasada binds clearance to the browser; one persistent Chromium keeps the profile after the first human check.';
  readonly docsUrl = null;
  readonly baseUrl = 'https://stake.com/ru/sports';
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
      locale: 'ru-RU',
      userAgent: UA,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        // Full headed browser, minimized until a Cloudflare check needs a human.
        '--window-size=1400,1000',
        ...scraperWindowArgs(),
      ],
    });
    ctx.on('close', () => {
      this.ctx = null;
      this.page = null;
    });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await minimizeScraperWindow(page);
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
        await page.goto(`https://stake.com/ru/sports/${sport}`, {
          waitUntil: 'domcontentloaded',
          timeout: 60_000,
        });
        await waitForStakeGate(page);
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

  /**
   * Live collection uses a dedicated browser on a copy of the profile, so it
   * can run beside the prematch worker without touching `stake-en`.
   */
  async fetchLiveQuotes(now: Date): Promise<RawQuote[]> {
    return fetchStakeLiveQuotes(now);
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
    await disposeStakeLive().catch(() => undefined);
  }
}
