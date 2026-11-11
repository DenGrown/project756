/**
 * Telegram alerts for genuinely attractive arbitrage.
 *
 * Dependency-free: it uses the global `fetch`, so it can be unit-tested with a
 * fake implementation and never touches the network in tests.
 *
 * The tricky part is NOT sending: a running opportunity can stay in the result
 * for many cycles, so it is de-duplicated by id and only re-sent when its ROI
 * has moved by a meaningful amount AND enough time has passed. Everything here
 * is best-effort: a Telegram outage must never break a pipeline cycle, so every
 * entry point swallows its own errors and logs a warning instead.
 */

import type { ArbitrageLeg, ArbitrageOpportunity, SizeCheck } from '../domain/types.js';
import { log } from './logger.js';

export interface TelegramConfig {
  enabled: boolean;
  token: string | null;
  chatId: string | null;
  /** Alert when the fee-adjusted ROI is at least this (percent). */
  minRoiPercent: number;
  /** Do not repeat the same opportunity more often than this. */
  resendMinutes: number;
  /** Skip alerts whose oldest leg is older than this many seconds. */
  maxLegAgeSeconds: number;
}

/** How far the ROI must move before a stale opportunity is worth re-sending. */
const ROI_CHANGE_THRESHOLD_PERCENT = 1.0;
const SEND_TIMEOUT_MS = 10_000;
const TELEGRAM_API = 'https://api.telegram.org';

function envStr(env: NodeJS.ProcessEnv, name: string): string | null {
  const raw = env[name];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

function envNum(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = envStr(env, name);
  if (raw === null) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envBool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = envStr(env, name);
  if (raw === null) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

export function loadTelegramConfig(env: NodeJS.ProcessEnv = process.env): TelegramConfig {
  const token = envStr(env, 'TELEGRAM_BOT_TOKEN');
  const chatId = envStr(env, 'TELEGRAM_CHAT_ID');
  return {
    // Alerts are opt-in through configuration: if a token and chat are present
    // we assume the operator wants them, unless explicitly disabled.
    enabled: envBool(env, 'TELEGRAM_ENABLED', token !== null && chatId !== null),
    token,
    chatId,
    minRoiPercent: envNum(env, 'TELEGRAM_MIN_ROI_PERCENT', 6),
    resendMinutes: envNum(env, 'TELEGRAM_RESEND_MINUTES', 30),
    maxLegAgeSeconds: envNum(env, 'TELEGRAM_MAX_LEG_AGE_SECONDS', 120),
  };
}

/**
 * The fee-adjusted TOP-OF-BOOK ROI used for the threshold and de-duplication.
 * `netRoiPercent` already folds in the fees we know about; when it is unknown
 * the gross figure is all we have.
 *
 * Selection deliberately stays on this number instead of `bankrollRoiPercent`:
 * an opportunity whose depth is thin at the operator's bankroll is still worth
 * reporting, and older rows have no bankroll fields at all. The message shows
 * the bankroll/executable ROI separately, so selection and the displayed size
 * remain honest without changing which opportunities alert.
 */
export function alertRoi(o: ArbitrageOpportunity): number {
  return o.netRoiPercent ?? o.grossRoiPercent;
}

/**
 * Choose which opportunities deserve an alert.
 *
 * Pure and deterministic: `sent` is the caller's memory of previous alerts and
 * `now` is injected so tests do not depend on the wall clock.
 */
export function selectAlerts(
  opportunities: ArbitrageOpportunity[],
  sent: Map<string, { at: number; roi: number }>,
  now: number,
  cfg: TelegramConfig,
): ArbitrageOpportunity[] {
  const resendMs = Math.max(0, cfg.resendMinutes) * 60_000;
  const maxLegAgeSeconds = Number.isFinite(cfg.maxLegAgeSeconds) ? cfg.maxLegAgeSeconds : 120;
  const selected: ArbitrageOpportunity[] = [];

  for (const opportunity of opportunities) {
    const roi = alertRoi(opportunity);
    if (!Number.isFinite(roi) || roi < cfg.minRoiPercent) continue;

    /*
     * Never alert on a price that is already stale or observed at a different
     * time from its pair. A source that stopped refreshing can keep a quote
     * "fresh" in memory while its snapshot is old; the engine exposes both
     * signals on the opportunity.
     */
    if (opportunity.freshnessStatus !== 'fresh') continue;
    if (opportunity.hasTimeSkew) continue;
    if (
      opportunity.oldestLegAgeSeconds !== null
      && Number.isFinite(opportunity.oldestLegAgeSeconds)
      && opportunity.oldestLegAgeSeconds > maxLegAgeSeconds
    ) continue;

    const previous = sent.get(opportunity.id);
    if (previous) {
      const movedEnough = Math.abs(roi - previous.roi) >= ROI_CHANGE_THRESHOLD_PERCENT;
      const oldEnough = now - previous.at >= resendMs;
      // An unchanged opportunity is noise, however long it has been running.
      if (!movedEnough || !oldEnough) continue;
    }

    selected.push(opportunity);
  }

  return selected.sort((a, b) => alertRoi(b) - alertRoi(a));
}

const SPORT_LABELS: Record<string, string> = {
  soccer: 'Футбол',
  football: 'Футбол',
  basketball: 'Баскетбол',
  baseball: 'Бейсбол',
  tennis: 'Теннис',
  'ice-hockey': 'Хоккей',
  hockey: 'Хоккей',
  'american-football': 'Американский футбол',
  volleyball: 'Волейбол',
  handball: 'Гандбол',
  cricket: 'Крикет',
  'table-tennis': 'Настольный теннис',
  esports: 'Киберспорт',
};

const MARKET_LABELS: Record<string, string> = {
  match_winner: 'Победитель 1X2',
  match_winner_no_draw: 'Победитель 12',
  total_points: 'Тотал',
  handicap: 'Фора',
  binary_yes_no: 'Да/Нет',
  map_winner: 'Победитель карты',
  prop: 'Ставка',
  unsupported: 'Рынок',
};

function capitalize(value: string): string {
  if (value.length === 0) return value;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function freshNumber(value: number | null, digits: number): string | null {
  return value !== null && Number.isFinite(value) ? value.toFixed(digits) : null;
}

function finiteNumber(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function positiveNumber(value: number | null | undefined): number | null {
  const number = finiteNumber(value);
  return number !== null && number > 0 ? number : null;
}

/** Share count for the alert text, matching the UI's two decimals. */
function shareCount(value: number): string {
  return value.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** `${dd}.${mm} ${HH}:${MM}` in UTC, or '' when the start time is unknown. */
/** Dollars for the alert text: no pennies above $100, so the line stays short. */
function money(value: number): string {
  const digits = Math.abs(value) < 100 ? 2 : 0;
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function formatStart(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const day = String(date.getUTCDate()).padStart(2, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `${day}.${month} ${hours}:${minutes}`;
}

function legPrice(leg: ArbitrageLeg): string {
  const value = leg.decimalOdds ?? leg.contractPrice ?? leg.quote;
  return value.toFixed(3);
}

/**
 * Escape the few characters Telegram's HTML parse mode treats as markup.
 * Event titles and venue names are third-party text and must never be able to
 * break the message (or inject a link).
 */
export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Stake of one leg, as one-tap copyable text (`<code>` copies on tap). */
function copyableStake(leg: ArbitrageLeg): string {
  const value = leg.stakeNative ?? leg.stake;
  const amount = Number.isFinite(value) ? value.toFixed(2) : '—';
  const currency = leg.currency ? ` ${escapeHtml(leg.currency)}` : '';
  return `<code>${amount}${currency}</code>`;
}

/**
 * One size line based on cumulative depth.
 *
 * `budgetUsd` is the bankroll the engine actually walked the ladder for (the
 * server default unless repriced elsewhere); the legacy `probe*` fields are
 * deliberately ignored because the old $1000 probe is not the operator's
 * current size. When the full bankroll fits, the line shows
 * `bankrollRoiPercent`; otherwise only `executableRoiPercent` is honest and the
 * line says how far the book can actually be filled. If the displayed size ROI
 * differs from the top-of-book ROI in the header, the line names both.
 *
 * Rows written before the cumulative-depth fields existed fall back to the
 * legacy maximum profitable budget, never to the probe as a current size.
 */
function formatSizeCheck(check: SizeCheck, topBookRoi: number): string | null {
  const budget = positiveNumber(check.budgetUsd);
  const bankrollRoi = finiteNumber(check.bankrollRoiPercent);
  const executableRoi = finiteNumber(check.executableRoiPercent);
  const averagePrice = finiteNumber(check.averagePrice);
  const filledShares = finiteNumber(check.filledShares);
  const maxExecutableShares = finiteNumber(check.maxExecutableShares);
  const maxExecutableBudget = positiveNumber(check.maxExecutableBudget);
  const legacyMaxBudget = finiteNumber(check.maxBudgetUsd);

  /*
   * A row may predate `bankrollRoiPercent` while still carrying the execution
   * fields. It is safe to treat executableRoiPercent as the full-bankroll ROI
   * only when the row explicitly says both depth and other-leg liquidity were
   * sufficient.
   */
  const fullBankrollRoi = bankrollRoi ?? (
    budget !== null
    && executableRoi !== null
    && check.depthSufficient === true
    && check.liquiditySufficient !== false
      ? executableRoi
      : null
  );

  const shares = filledShares !== null && maxExecutableShares !== null
    ? `исполнено/макс. ${shareCount(filledShares)}/${shareCount(maxExecutableShares)} долей`
    : filledShares !== null
      ? `исполнено ${shareCount(filledShares)} долей`
      : maxExecutableShares !== null
        ? `макс. ${shareCount(maxExecutableShares)} долей`
        : null;

  const parts: string[] = [];
  if (fullBankrollRoi !== null) {
    parts.push(`${budget !== null ? `@ ${money(budget)}` : 'банк'}: ROI ${fullBankrollRoi.toFixed(2)}%`);
    if (averagePrice !== null) parts.push(`средняя ${averagePrice.toFixed(4)}`);
    if (shares !== null) parts.push(shares);
  } else if (executableRoi !== null) {
    parts.push(maxExecutableBudget !== null
      ? `исполн. до ${money(maxExecutableBudget)}: ROI ${executableRoi.toFixed(2)}%`
      : `исполнимый размер: ROI ${executableRoi.toFixed(2)}%`);
    if (averagePrice !== null) parts.push(`средняя ${averagePrice.toFixed(4)}`);
    if (shares !== null) parts.push(shares);
    if (budget !== null) parts.push(`банк ${money(budget)} не помещается`);
  } else if (maxExecutableBudget !== null) {
    parts.push(`исполн. до ${money(maxExecutableBudget)}`);
    if (shares !== null) parts.push(shares);
  } else if (legacyMaxBudget !== null) {
    parts.push(`макс. ≈ ${money(legacyMaxBudget)}`);
  } else {
    return null;
  }

  const shownRoi = fullBankrollRoi ?? executableRoi;
  const topBookText = Number.isFinite(topBookRoi) ? topBookRoi.toFixed(2) : null;
  const shownRoiText = shownRoi !== null ? shownRoi.toFixed(2) : null;
  // The header percent is top-of-book; make the difference explicit rather
  // than letting the reader assume the size line repeats the headline.
  const topBookPrefix = topBookText !== null
    && shownRoiText !== null
    && topBookText !== shownRoiText
    ? `топ стакана ${topBookText}% → `
    : '';

  return `📏 ${topBookPrefix}${parts.join(' · ')}`;
}

/**
 * Alert body, HTML parse mode.
 *
 * Layout, per the operator's request:
 *   [LIVE/ПРЕМАТЧ] · событие · ≈процент
 *   площадка — коэффициент — ТЫК (hyperlink) — сколько ставить (copyable)
 *   📏 что остаётся от этого процента на реальном размере
 *   ⚠ проверьте перед ставкой
 *
 * The link is a short "ТЫК" anchor rather than the full URL: a BetBy deep link
 * is 120+ characters and made the message unreadable.
 */
export function formatOpportunity(
  o: ArbitrageOpportunity,
  venueName: (id: string) => string,
): string {
  const net = o.netRoiPercent ?? o.grossRoiPercent;
  const percent = Number.isFinite(net) ? net.toFixed(2) : '—';
  const stage = o.isLive ? '🔴 LIVE' : 'ПРЕМАТЧ';

  const title = escapeHtml(o.eventTitle.replace(/\s+vs\.?\s+/i, ' — '));
  const sport = SPORT_LABELS[o.sport] ?? o.sport;
  const market = MARKET_LABELS[o.marketType] ?? o.marketType;
  const start = formatStart(o.startTime);

  const lines = [
    `🟢 [${stage}] · ${title} · ≈${percent}%`,
    escapeHtml([sport, market, start].filter(Boolean).join(' · ')),
  ];

  for (const leg of o.legs) {
    const venue = escapeHtml(venueName(leg.sourceId));
    const link = leg.eventUrl
      ? ` — <a href="${escapeHtml(leg.eventUrl)}">ТЫК</a>`
      : '';
    lines.push(`• ${venue} — ${legPrice(leg)}${link} — ставить ${copyableStake(leg)}`);
  }

  /*
   * The header ROI is top-of-book. If the contract leg published its ladder,
   * say what the trade actually returns at the engine's bankroll or at the
   * largest size that can really be filled - not at the retired $1000 probe.
   */
  if (o.sizeCheck) {
    const sizeLine = formatSizeCheck(o.sizeCheck, net);
    if (sizeLine !== null) lines.push(sizeLine);
  }

  const unconfirmed = o.isPreliminary || o.validationStatus !== 'validated';
  lines.push(unconfirmed
    ? '⚠️ Проверьте перед ставкой: правила расчёта и размер не подтверждены.'
    : '⚠️ Проверьте перед ставкой.');

  return lines.join('\n');
}

/**
 * POST one message to Telegram. Never throws; returns true only when Telegram
 * answers `{ "ok": true }`.
 */
export async function sendAlert(
  text: string,
  cfg: TelegramConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!cfg.token || !cfg.chatId) return false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${TELEGRAM_API}/bot${cfg.token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: cfg.chatId,
        text,
        // HTML so the message can carry a "ТЫК" anchor instead of a 120-char URL
        // and a one-tap copyable stake. Every piece of venue text is escaped by
        // the formatter before it gets here.
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
      signal: controller.signal,
    });
    const payload = (await response.json().catch(() => null)) as { ok?: boolean } | null;
    return payload?.ok === true;
  } catch (err) {
    log.warn('telegram', 'sendAlert failed', err instanceof Error ? err.message : String(err));
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const DEFAULT_VENUE_NAMES: Record<string, string> = {
  polymarket: 'Polymarket',
  kalshi: 'Kalshi',
  melbet: 'Melbet',
  pinnacle: 'Pinnacle',
  bcgame: 'BC.Game',
  betboom: 'BetBoom',
  riobet: 'Riobet',
  duel: 'Duel.com',
  roobet: 'Roobet',
  olimpbet: 'Olimpbet',
  pari: 'PARI',
  fonbet: 'Fonbet',
  shuffle: 'Shuffle',
  winline: 'Winline',
  zenit: 'Zenitbet',
  vbet: 'VBet',
};

function defaultVenueName(id: string): string {
  return DEFAULT_VENUE_NAMES[id] ?? id;
}

/** Alert memory shared by pipeline cycles when the caller passes none. */
const defaultSent = new Map<string, { at: number; roi: number }>();

export interface NotifyOptions {
  cfg?: TelegramConfig;
  sent?: Map<string, { at: number; roi: number }>;
  fetchImpl?: typeof fetch;
  venueName?: (id: string) => string;
  now?: number;
}

/**
 * Send every selected alert in order and record what went out. Returns how many
 * messages were accepted by Telegram. A module-level `sent` map is used when
 * none is passed, so consecutive pipeline cycles de-duplicate naturally.
 */
export async function notifyArbitrage(
  opportunities: ArbitrageOpportunity[],
  opts: NotifyOptions = {},
): Promise<number> {
  try {
    const cfg = opts.cfg ?? loadTelegramConfig();
    if (!cfg.enabled || !cfg.token || !cfg.chatId) return 0;

    const sent = opts.sent ?? defaultSent;
    const venueName = opts.venueName ?? defaultVenueName;
    const now = opts.now ?? Date.now();

    const selected = selectAlerts(opportunities, sent, now, cfg);
    let delivered = 0;

    for (const opportunity of selected) {
      const text = formatOpportunity(opportunity, venueName);
      const ok = await sendAlert(text, cfg, opts.fetchImpl);
      if (ok) {
        sent.set(opportunity.id, { at: now, roi: alertRoi(opportunity) });
        delivered += 1;
      }
    }

    return delivered;
  } catch (err) {
    log.warn('telegram', 'notifyArbitrage failed', err instanceof Error ? err.message : String(err));
    return 0;
  }
}
