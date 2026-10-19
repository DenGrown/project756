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

import type { ArbitrageLeg, ArbitrageOpportunity } from '../domain/types.js';
import { log } from './logger.js';

export interface TelegramConfig {
  enabled: boolean;
  token: string | null;
  chatId: string | null;
  /** Alert when the fee-adjusted ROI is at least this (percent). */
  minRoiPercent: number;
  /** Do not repeat the same opportunity more often than this. */
  resendMinutes: number;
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
  };
}

/**
 * The fee-adjusted ROI used for the threshold. `netRoiPercent` already folds in
 * the fees we know about; when it is unknown the gross figure is all we have.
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
  const selected: ArbitrageOpportunity[] = [];

  for (const opportunity of opportunities) {
    const roi = alertRoi(opportunity);
    if (!Number.isFinite(roi) || roi < cfg.minRoiPercent) continue;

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
 * Plain-text alert body. Emoji make it scannable; the ⚠ line is deliberately
 * kept whenever the calculation is preliminary or a human has not confirmed it,
 * because a positive gross ROI is not a guaranteed tradeable arbitrage.
 */
export function formatOpportunity(
  o: ArbitrageOpportunity,
  venueName: (id: string) => string,
): string {
  const gross = freshNumber(o.grossRoiPercent, 2) ?? '—';
  const net = freshNumber(o.netRoiPercent, 2);
  const live = o.isLive ? 'LIVE · ' : '';
  const header = `🟢 ${live}Возможная вилка: ${gross}%${net ? ` (net ${net}%)` : ''}`;

  const sport = SPORT_LABELS[o.sport] ?? o.sport;
  const market = MARKET_LABELS[o.marketType] ?? o.marketType;

  const title = o.eventTitle.replace(/\s+vs\.?\s+/i, ' — ');
  const start = formatStart(o.startTime);

  const lines = [header, `${sport} · ${market}`, start ? `${title}  ·  ${start}` : title];

  for (const leg of o.legs) {
    const venue = venueName(leg.sourceId);
    const link = leg.eventUrl ? `  ${leg.eventUrl}` : '';
    lines.push(`• ${venue} — ${capitalize(leg.outcomeLabel)} @ ${legPrice(leg)}${link}`);
  }

  /*
   * The quoted ROI is a top-of-book number. If the contract leg published its
   * ladder, say what the trade actually costs at a realistic size and how much
   * the book supports - that is the difference between a real edge and a level
   * that holds 120 shares.
   */
  if (o.sizeCheck) {
    const probe = money(o.sizeCheck.probeUsd);
    const atProbe = o.sizeCheck.probeRoiPercent === null
      ? `стакан тоньше ${probe}`
      : `${o.sizeCheck.probeRoiPercent.toFixed(2)}% на ${probe} (средняя ${o.sizeCheck.probeAveragePrice?.toFixed(4)} по контракту)`;
    const max = o.sizeCheck.maxBudgetUsd === null ? '—' : money(o.sizeCheck.maxBudgetUsd);
    lines.push(`📏 ${atProbe} · максимум ≈ ${max}`);
  }

  if (o.isPreliminary || o.validationStatus !== 'validated') {
    lines.push('⚠ правила расчёта не подтверждены — проверьте перед ставкой');
  }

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
  pinnacle: 'Pinnacle',
  bcgame: 'BC.Game',
  gamdom: 'Gamdom',
  riobet: 'Riobet',
  duel: 'Duel.com',
  roobet: 'Roobet',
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
