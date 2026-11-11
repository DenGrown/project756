import { Fragment, memo, useEffect, useState } from 'react';
import type { ArbitrageOpportunity, DisplayCurrency } from '../api';
import { convertMoney } from '../money';
import { sportLabel } from './sportLabels';
import { SportArt, sportCardStyle } from './SportArt';
import { esportsGameOf } from './EsportsTiles';
import { venueBadgeMeta, venueEventUrl } from '../venueMeta';
import { getStreamSeenAt } from '../streamClock';

export type ArbRowLayout = 'grid' | 'list';

/**
 * A prematch row is kept on screen after kick-off for continuity only. A short
 * grace period avoids dimming the card at the exact second the event starts,
 * while a market that is really in the past stops looking like an opportunity.
 */
const OUTDATED_START_GRACE_MS = 2 * 60_000;

interface Props {
  opp: ArbitrageOpportunity;
  venueLabel: (id: string) => string;
  /** Card density: the classic tile grid or a full-width scanner row. */
  layout?: ArbRowLayout;
  /** Fallback venue home page when a leg has no direct event link. */
  venueUrl?: (id: string) => string | null;
  /** Open the detail sheet (order book, volumes, sizing). */
  onOpen: () => void;
  /** Starred by the operator (persisted in localStorage). */
  isFavorite?: boolean;
  onFavorite?: () => void;
  /** Hide this combination until the page is reloaded. */
  onHide?: () => void;
  /** Pin this row in the scanner list. */
  onPin?: () => void;
  isPinned?: boolean;
  /** The pinned snapshot is no longer present in the current feed. */
  noFeed?: boolean;
  /** No current engine row: the shown prices are the last known ones. */
  stale?: boolean;
  /** Last scoped check of a pinned row, independent of quote freshness. */
  checkedAt?: string | null;
  displayCurrency?: DisplayCurrency;
  usdRub?: number | null;
  /** Total bankroll; engine stakes are scaled to this amount. */
  bankroll?: number;
  /** Optional data-tour value for the first visible card. */
  dataTour?: string;
}

/**
 * Venue identity inside a leg.
 *
 * A logo is only decoration: the readable venue name must exist even when the
 * PNG is absent. If the file fails, the icon is replaced by a brand-coloured
 * text chip with the full name (not a lone letter), and it stays inside the
 * event link.
 */
function VenueMark({
  sourceId,
  label,
  href,
}: {
  sourceId: string;
  label: string;
  href: string | null;
}) {
  const [missing, setMissing] = useState(false);
  const displayLabel = label.trim() || sourceId || 'Площадка';
  const badge = venueBadgeMeta(sourceId, displayLabel);
  const content = (
    <>
      {missing ? (
        <span
          className="arb-venue-badge"
          style={{ background: badge.background, color: badge.color ?? '#fff' }}
          title={displayLabel}
        >
          {badge.label}
        </span>
      ) : (
        <span className="arb-venue-icon" aria-hidden="true">
          <img
            src={`/venues/${sourceId}.png?v=2`}
            alt=""
            loading="lazy"
            onError={() => setMissing(true)}
          />
        </span>
      )}
      {/*
       * Keep the readable name outside the image fallback. A failed logo used
       * to replace the whole VenueMark content with a badge, which made list
       * rows show only a coloured square and no venue name/link label.
       */}
      <span className="arb-venue">{displayLabel}</span>
    </>
  );

  if (href) {
    return (
      <a
        className="arb-venue-link"
        href={href}
        target="_blank"
        rel="noreferrer"
        title={`Открыть событие на площадке: ${displayLabel}`}
        data-source-id={sourceId}
        aria-label={`Открыть событие на площадке: ${displayLabel}`}
      >
        {content}
      </a>
    );
  }
  return (
    <span
      className="arb-venue-link"
      title={displayLabel}
      data-source-id={sourceId}
    >
      {content}
    </span>
  );
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    document.body.removeChild(area);
  }
}

function ageSeconds(iso: string, now: number): number {
  return Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
}

/** "1:32" / "1:02:03" for the "живёт" badge. */
function formatHeld(iso: string, now: number): string {
  const elapsed = Math.max(0, Math.floor((now - Date.parse(iso)) / 1000));
  const hours = Math.floor(elapsed / 3600);
  const minutes = Math.floor((elapsed % 3600) / 60);
  const seconds = elapsed % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** Reference-style countdown: "1 ч 47 мин" / "47 мин 30 с". */
function formatCountdown(opp: ArbitrageOpportunity, now: number): string {
  if (opp.isLive) return 'LIVE';
  if (!opp.startTime) return '—';
  const left = Date.parse(opp.startTime) - now;
  if (!Number.isFinite(left) || left <= 0) return 'вот-вот';
  const totalSeconds = Math.floor(left / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days} д ${hours} ч`;
  if (hours > 0) return `${hours} ч ${minutes} мин`;
  return `${minutes} мин ${seconds} с`;
}

function marketLabel(opp: ArbitrageOpportunity): string {
  if (opp.marketType === 'map_winner') {
    return opp.line !== null ? `Карта ${opp.line} · победитель` : 'Карта · победитель';
  }
  if (opp.marketType === 'match_winner_no_draw' || opp.marketType === 'match_winner') {
    return 'Матч · победитель';
  }
  return opp.marketType.replace(/_/g, ' ');
}

const ESPORTS_GAME_LABELS: Record<string, string> = {
  cs2: 'CS2',
  'dota-2': 'Dota 2',
  lol: 'LoL',
  valorant: 'Valorant',
};

/** Square game marks used by the compact list. All four share one format. */
const ESPORTS_ICON_ASSETS: Record<string, string> = {
  cs2: '/sport-icons/cs2.svg',
  'dota-2': '/sport-icons/dota-2.webp',
  lol: '/sport-icons/lol.svg',
  valorant: '/sport-icons/valorant.svg',
};

/** Discipline is the closest equivalent of a league in the current payload. */
function gameLabel(opp: ArbitrageOpportunity): string | null {
  const game = opp.legs.find((leg) => leg.esportsGame)?.esportsGame;
  return game ? ESPORTS_GAME_LABELS[game] ?? game : null;
}

function displayAmount(value: number, currency: string): string {
  const symbol = currency.toUpperCase() === 'RUB' ? '₽' : currency;
  const digits = Math.abs(value - Math.round(value)) < 0.005 ? 0 : 2;
  return `${value.toLocaleString('ru-RU', {
    minimumFractionDigits: digits,
    maximumFractionDigits: 2,
  })} ${symbol}`;
}

function displayMoney(value: number, currency: string): string {
  const symbol = currency.toUpperCase() === 'RUB' ? '₽' : currency;
  return `${value.toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${symbol}`;
}

/**
 * A card laid out like the reference scanner:
 * sport/market + countdown, event, profit + ROI, two priced legs with venue
 * badges, then the confirmation strip and row actions.
 */
export function ArbRow({
  opp,
  venueLabel,
  layout = 'grid',
  venueUrl,
  onOpen,
  isFavorite = false,
  onFavorite,
  onHide,
  onPin,
  isPinned = false,
  noFeed = false,
  stale = false,
  checkedAt = null,
  displayCurrency = 'USD',
  usdRub = null,
  bankroll = 100,
  dataTour,
}: Props) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const displayRoi = opp.netRoiPercent ?? opp.grossRoiPercent;
  const roiClass = displayRoi < 0 ? 'neg' : displayRoi < 1 ? 'low' : '';
  const isLoss = displayRoi < 0;
  const sizeCheck = opp.sizeCheck;
  const bankrollRoi = sizeCheck?.bankrollRoiPercent ?? null;
  const executableRoi = sizeCheck?.executableRoiPercent ?? null;
  const ladderRoi = bankrollRoi ?? executableRoi;
  const ladderBudget = sizeCheck?.budgetUsd ?? bankroll;
  const ladderLabel = bankrollRoi !== null
    ? `банк $${Math.round(ladderBudget)}`
    : `макс. $${Math.round(sizeCheck?.maxExecutableBudget ?? ladderBudget)}`;
  const stakeScale = bankroll / (opp.budgetUsed > 0 ? opp.budgetUsed : 100);
  const engineProfit = opp.netRoiPercent !== null
    ? opp.budgetUsed * (opp.netRoiPercent / 100)
    : opp.theoreticalProfit;
  const convertedProfit = convertMoney(
    engineProfit * stakeScale,
    opp.currency,
    displayCurrency,
    usdRub,
  );
  const profitValue = convertedProfit ?? engineProfit * stakeScale;
  const profitCurrency = convertedProfit === null ? opp.currency : displayCurrency;
  /*
   * This is the scanner's last successful verification of the pair, not the
   * last time a source happened to change a price. A quiet market still gets a
   * fresh "checked N seconds ago" every cycle, so it does not look abandoned.
   */
  const checkedAge = ageSeconds(
    checkedAt
      ?? (stale
        ? opp.lastSeenAt ?? opp.updatedAt
        : getStreamSeenAt() ?? opp.lastSeenAt ?? opp.updatedAt),
    now,
  );
  /*
   * A pinned row can outlive the current feed. In that state its prices are
   * last-known values, not executable quotes: mute them and state that the
   * scanner is recalculating instead of letting them look current.
   */
  const notCurrent = stale || noFeed;
  /*
   * An ordinary feed row can outlive its event: the start time moves into the
   * past before the next collection cycle drops it. Dim such a card so a stale
   * prematch opportunity is not mistaken for a tradeable one. Live rows,
   * starred rows and pinned rows stay fully readable, because the operator
   * deliberately keeps them in view.
   */
  const startMs = opp.startTime ? Date.parse(opp.startTime) : Number.NaN;
  const startedAgo = !opp.isLive
    && Number.isFinite(startMs)
    && now - startMs > OUTDATED_START_GRACE_MS;
  const outdated = !isPinned && !isFavorite && (notCurrent || startedAgo);
  const game = gameLabel(opp);
  // `sport` is the broad category ("esports"); the list glyph should show the
  // actual discipline when the payload carries one (CS2, Dota 2, LoL, Valorant).
  const gameKey = esportsGameOf(opp);
  const artSport = opp.sport === 'esports' && gameKey !== 'all' ? gameKey : opp.sport;

  return (
    <article
      className={`arb-card ${layout === 'list' ? 'is-list' : 'is-grid'} ${isLoss ? 'is-loss' : ''} ${notCurrent ? 'is-not-current' : ''} ${outdated ? 'is-outdated' : ''}`}
      data-layout={layout}
      data-tour={dataTour}
      onClick={(event) => {
        const target = event.target as HTMLElement;
        if (target.closest('a, button')) return;
        onOpen();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      }}
      role="button"
      tabIndex={0}
      title={outdated && startedAgo
        ? 'Событие уже началось — вилка неактуальна. Открыть детали'
        : 'Открыть детали вилки'}
    >
      <div className="arb-center">
        <div className="arb-head">
          <div className="arb-kicker">
            <span className="arb-sport">{sportLabel(opp.sport).toUpperCase()}</span>
            {layout === 'list' && game && (
              <>
                <span className="arb-dot">·</span>
                <span className="arb-game">{game}</span>
              </>
            )}
            <span className={`arb-stage ${opp.isLive ? 'live' : ''}`}>
              {opp.isLive ? 'LIVE' : 'PREMATCH'}
            </span>
            <span className="arb-dot">·</span>
            <span className="arb-market">{marketLabel(opp)}</span>
          </div>
          <span className={`arb-countdown ${opp.isLive ? 'live' : ''}`}>
            {opp.isLive ? 'LIVE' : `До начала ${formatCountdown(opp, now)}`}
          </span>
          {noFeed && !stale && <span className="arb-no-feed">НЕТ В ФИДЕ</span>}
          {layout === 'list' && onPin && (
            <button
              type="button"
              className={`arb-pin ${isPinned ? 'on' : ''}`}
              onClick={onPin}
              aria-pressed={isPinned}
              title={isPinned ? 'Убрать закрепление' : 'Закрепить вилку'}
            >
              {isPinned ? 'Убрать ×' : 'Закрепить +'}
            </button>
          )}
        </div>

        <h3 className="arb-title">{opp.eventTitle}</h3>
        {stale && (
          <div
            className="arb-recalc"
            role="status"
            title="Нет текущей строки: показаны последние известные коэффициенты, по ним нельзя ставить"
          >
            <span className="arb-recalc-dot" aria-hidden />
            Идёт пересчёт коэффициентов
          </div>
        )}
      </div>

      <div className="arb-summary">
        {layout === 'list' && (
          <span
            className="arb-sport-glyph"
            style={sportCardStyle(artSport)}
            aria-hidden="true"
          >
            {ESPORTS_ICON_ASSETS[artSport]
              ? (
                <img
                  className={`arb-sport-icon ${artSport === 'cs2' || artSport === 'valorant' ? 'on-dark' : ''}`}
                  src={ESPORTS_ICON_ASSETS[artSport]}
                  alt=""
                />
              )
              : <SportArt sport={artSport} />}
          </span>
        )}
        <span className="arb-profit">{displayMoney(profitValue, profitCurrency)}</span>
        <span
          className={`arb-roi ${roiClass}`}
          title={opp.sticky && isLoss
            ? 'ROI стал отрицательным; строка остаётся и обновляется, пока есть котировки'
            : 'ROI по лучшей цене (top of book)'}
        >
          {displayRoi > 0 ? '+' : ''}{displayRoi.toFixed(2)}%
        </span>
        {sizeCheck && ladderRoi !== null && (
          <span
            className={`arb-roi arb-roi-bankroll ${ladderRoi < 0 ? 'neg' : ladderRoi < 1 ? 'low' : ''}`}
            title={
              bankrollRoi !== null
                ? `ROI после прохода стакана на весь банк $${Math.round(ladderBudget)} с комиссией`
                : `Глубины не хватило на весь банк: ROI на максимальном исполнимом размере $${Math.round(sizeCheck.maxExecutableBudget ?? 0)}`
            }
          >
            {ladderLabel}: {ladderRoi > 0 ? '+' : ''}{ladderRoi.toFixed(2)}%
          </span>
        )}
        <span className="arb-held">
          <span className="arb-clock" aria-hidden>◷</span> живёт {formatHeld(opp.detectedAt, now)}
        </span>
      </div>

      <div className="arb-legs">
        {opp.legs.map((leg, index) => {
          const href = venueEventUrl(
            leg.sourceId,
            leg.eventUrl ?? venueUrl?.(leg.sourceId),
          );
          const nativeStake = (leg.stakeNative ?? leg.stake) * stakeScale;
          const nativeCurrency =
            leg.stakeNative !== null && leg.stakeNative !== undefined
              ? (leg.currency ?? opp.currency)
              : opp.currency;
          const price = leg.oddsType === 'contract_price'
            ? `цена ${(leg.quote * 100).toFixed(2)}¢`
            : `кэф ${leg.quote.toFixed(3)}`;
          const fee = leg.oddsType === 'contract_price' &&
            leg.effectivePrice !== null &&
            Math.abs(leg.effectivePrice - leg.quote) > 0.000001
            ? ` · ${(leg.effectivePrice * 100).toFixed(2)}¢ с комиссией`
            : '';
          return (
            <Fragment key={`${leg.outcomeId}-${index}`}>
              {index > 0 && <span className="arb-plus" aria-hidden>+</span>}
              <div className="arb-leg">
                <div className="arb-leg-head">
                  <VenueMark
                    sourceId={leg.sourceId}
                    label={venueLabel(leg.sourceId) || leg.sourceId}
                    href={href}
                  />
                </div>
                <button
                  type="button"
                  className="arb-amount"
                  title="Скопировать сумму ставки в валюте площадки"
                  onClick={() => void copyText(nativeStake.toFixed(2))}
                >
                  {displayAmount(nativeStake, nativeCurrency)}
                </button>
                <div
                  className={`arb-price ${notCurrent ? 'is-stale' : ''}`}
                  title={notCurrent
                    ? `${price}${fee} · последняя известная цена, не из текущего фида`
                    : `${price}${fee}`}
                >
                  {price}
                  {fee && <span className="arb-price-fee">{fee}</span>}
                </div>
                <div className="arb-confirm" data-tour={index === 0 ? 'arb-age' : undefined}>
                  {notCurrent
                    ? `последняя проверка ${checkedAge} с назад`
                    : `Котировка ${ageSeconds(leg.observedAt, now)} с · проверено ${checkedAge} с`}
                </div>
              </div>
            </Fragment>
          );
        })}
      </div>

      <div className="arb-foot">
        <span title={notCurrent
          ? 'Последняя успешная проверка; сейчас идёт пересчёт коэффициентов'
          : 'Последняя успешная проверка этой пары сканером'}
        >
          {notCurrent ? `Пересчёт · проверено ${checkedAge} с назад` : `Проверено ${checkedAge} с назад`}
        </span>
        <div className="arb-actions">
          {onFavorite && (
            <button
              type="button"
              className={`arb-action ${isFavorite ? 'on' : ''}`}
              onClick={onFavorite}
              aria-pressed={isFavorite}
              title={isFavorite ? 'Убрать из избранного' : 'Добавить в избранное'}
            >
              {isFavorite ? '★ В избранном' : '☆ В избранное'}
            </button>
          )}
          {onHide && (
            <button
              type="button"
              className="arb-action"
              onClick={onHide}
              title="Скрыть до перезагрузки"
            >
              Скрыть ×
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

function sameRow(previous: Props, next: Props): boolean {
  return previous.opp === next.opp
    && previous.layout === next.layout
    && previous.displayCurrency === next.displayCurrency
    && previous.usdRub === next.usdRub
    && previous.bankroll === next.bankroll
    && previous.isFavorite === next.isFavorite
    && previous.isPinned === next.isPinned
    && previous.noFeed === next.noFeed
    && previous.stale === next.stale
    && previous.checkedAt === next.checkedAt
    && previous.dataTour === next.dataTour
    && previous.venueLabel === next.venueLabel
    && previous.venueUrl === next.venueUrl;
}

export default memo(ArbRow, sameRow);
