import { useEffect, useMemo, useState } from 'react';
import type {
  ArbitrageLeg,
  ArbitrageOpportunity,
  DisplayCurrency,
  FiftyFiftyScenario,
} from '../api';
import { convertMoney, money } from '../money';
import {
  cumulativeBookEconomics,
  DETAIL_TARGET_ROI_PERCENT,
  DETAIL_TAKER_FEE_RATE,
  lastBookRow,
  planExecution,
  type BookLevelEconomics,
  type BookLevelInput,
  type ExecutionLegInput,
} from '../detailMath';
import { sportLabel } from './sportLabels';
import { venueEventUrl } from '../venueMeta';
import { outcomeDisplayLabel } from './outcomeLabels';
import ArbHistory from './ArbHistory';

interface Props {
  opp: ArbitrageOpportunity;
  venueLabel: (id: string) => string;
  /** Fallback venue home page when a leg has no direct event link. */
  venueUrl?: (id: string) => string | null;
  onClose: () => void;
  /** Starred by the operator (persisted by App). */
  isFavorite?: boolean;
  onFavorite?: () => void;
  /** Hide this combination; App also closes the detail. */
  onHide?: () => void;
  /** Optional reset action supplied by App; the panel never changes limits itself. */
  onResetToLimits?: (limitUsd: number) => void;
  displayCurrency?: DisplayCurrency;
  usdRub?: number | null;
  /** Total bankroll; engine stakes are scaled to this amount. */
  bankroll?: number;
  /** True when the pinned source disappeared: last snapshot is shown. */
  stale?: boolean;
  /** When the last successful snapshot was produced. */
  staleSince?: string | null;
  /** Server-side cancellation outcome for a supported two-leg pair: the bookmaker returns the stake and Polymarket resolves 50/50. */
  fiftyFifty?: FiftyFiftyScenario | null;
  /** Non-fatal detail refresh error. */
  error?: string | null;
}

type StakeMode = 'auto' | 'manual';

interface StakeDraft {
  mode: StakeMode;
  raw: string;
}

interface ExecutionLegSpec {
  key: string;
  leg: ArbitrageLeg;
  input: ExecutionLegInput;
}

/** Dollars with cents under $100, whole dollars above - the venue's own format. */
function usd(value: number): string {
  const digits = Math.abs(value) < 100 ? 2 : 0;
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function compactUsd(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (Math.abs(value) >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;
  return usd(value);
}

function cents(price: number): string {
  return `${(price * 100).toFixed(2)}¢`;
}

function signedUsd(value: number): string {
  if (value < 0) return `−${usd(Math.abs(value))}`;
  return value > 0 ? `+${usd(value)}` : usd(0);
}

function signedPercent(value: number): string {
  if (value < 0) return `−${Math.abs(value).toFixed(2)}%`;
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
}

function ageSeconds(iso: string): number {
  const time = Date.parse(iso);
  return Number.isFinite(time) ? Math.max(0, Math.round((Date.now() - time) / 1000)) : 0;
}

function formatCountdown(iso: string | null): string {
  if (!iso) return '—';
  const start = Date.parse(iso);
  if (!Number.isFinite(start)) return '—';
  const left = start - Date.now();
  if (left <= 0) return 'началось';
  const minutes = Math.floor(left / 60_000);
  if (minutes < 60) return `${minutes}м`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}ч ${minutes % 60}м`;
  return `${Math.floor(hours / 24)}д ${hours % 24}ч`;
}

function legKey(leg: ArbitrageLeg, index: number): string {
  return `${index}:${leg.sourceId}:${leg.outcomeId}`;
}

function parseAmount(raw: string): number | null {
  const normalized = raw.replace(',', '.').trim();
  if (!normalized) return null;
  const value = Number(normalized);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function inputAmount(value: number | null | undefined): string {
  return value !== null && value !== undefined && Number.isFinite(value)
    ? value.toFixed(2)
    : '';
}

/**
 * Cost of one unit of payout for a leg. Contracts use the all-in price (quoted
 * plus modelled taker fee); a bookmaker leg costs 1/decimal.
 */
function unitCost(leg: ArbitrageLeg): number | null {
  if (leg.oddsType === 'contract_price') {
    const price = leg.effectivePrice ?? leg.contractPrice ?? leg.quote;
    return price > 0 ? price : null;
  }
  const odds = leg.decimalOdds ?? leg.quote;
  return odds > 1 ? 1 / odds : null;
}

/** Human outcome name without assuming a fixed two-way market. */
function outcomeName(leg: ArbitrageLeg): string {
  return leg.outcomeLabel.trim() ? outcomeDisplayLabel(leg.outcomeLabel) : leg.outcomeId;
}

function marketName(opp: ArbitrageOpportunity): string {
  if (opp.marketType === 'map_winner' && opp.line !== null) return `Карта ${opp.line}`;
  if (opp.marketType === 'match_winner_no_draw') return 'Победитель 12';
  return 'Победитель 1X2';
}

function priceLabel(leg: ArbitrageLeg): string {
  return leg.oddsType === 'contract_price'
    ? `цена ${cents(leg.quote)}`
    : `кэф ${leg.quote.toFixed(3)}`;
}

function zoneClass(zone: BookLevelEconomics['zone']): string {
  return `roi-${zone}`;
}

/**
 * Detail sheet for one combination.
 *
 * The top is a compact decision surface (header, metrics, chart, venues, order
 * book, execution summary). Manual stakes are recalculated from the same
 * cumulative ladder/bookmaker odds as the automatic size; an unavailable depth
 * is reported, never filled with a made-up price.
 */
export default function ArbDetail({
  opp,
  venueLabel,
  venueUrl,
  onClose,
  isFavorite = false,
  onFavorite,
  onHide,
  onResetToLimits,
  displayCurrency = 'USD',
  usdRub = null,
  bankroll = 1000,
  stale = false,
  staleSince = null,
  fiftyFifty = null,
  error = null,
}: Props) {
  const bookLeg = useMemo(
    () => opp.legs.find((leg) => leg.askLevels && leg.askLevels.length > 0) ?? null,
    [opp.legs],
  );

  const contractLeg = useMemo(
    () => opp.legs.find(
      (leg) => leg.oddsType === 'contract_price' && leg.sourceId === 'polymarket',
    ) ?? opp.legs.find((leg) => leg.oddsType === 'contract_price') ?? null,
    [opp.legs],
  );

  const bookmakerLeg = useMemo(
    () => opp.legs.find((leg) => leg.oddsType === 'decimal') ?? null,
    [opp.legs],
  );

  const otherLegs = useMemo(
    () => opp.legs.filter((leg) => leg !== bookLeg),
    [opp.legs, bookLeg],
  );

  /** Polymarket's taker fee is quadratic in price; derive it from the all-in quote. */
  const feeRate = useMemo(() => {
    if (!bookLeg || bookLeg.effectivePrice === null) return DETAIL_TAKER_FEE_RATE;
    const price = bookLeg.quote;
    const fee = bookLeg.effectivePrice - price;
    if (!(price > 0) || price >= 1 || fee <= 0) return 0;
    return fee / (price * (1 - price));
  }, [bookLeg]);

  const bookRows = useMemo(() => {
    if (!bookLeg?.askLevels?.length) return [];
    const onlyOther = otherLegs.length === 1 ? otherLegs[0]! : null;
    const soleBookmakerOdds = onlyOther?.oddsType === 'decimal'
      ? (onlyOther.decimalOdds ?? onlyOther.quote)
      : null;
    const otherContract = otherLegs.some((leg) => leg.oddsType === 'contract_price');
    const otherCost = otherLegs.reduce<number | null>((total, leg) => {
      if (total === null) return null;
      const cost = unitCost(leg);
      return cost === null ? null : total + cost;
    }, 0);
    const fallbackOtherCost = opp.sizeCheck?.otherCostPerPayout ?? otherCost;
    return cumulativeBookEconomics(bookLeg.askLevels, {
      feeRate,
      bookmakerDecimalOdds: soleBookmakerOdds,
      otherCostPerPayout: otherContract || soleBookmakerOdds === null
        ? fallbackOtherCost
        : null,
      targetRoiPercent: DETAIL_TARGET_ROI_PERCENT,
    });
  }, [bookLeg, otherLegs, feeRate, opp.sizeCheck?.otherCostPerPayout]);

  const topBookRow = bookRows[0] ?? null;
  const bottomBookRow = lastBookRow(bookRows);
  const totalBookNotional = bookRows.reduce((sum, row) => sum + row.notional, 0);
  const maxBookShares = bookRows.reduce((max, row) => Math.max(max, row.size), 0);

  const stakeScale = bankroll / (opp.budgetUsed > 0 ? opp.budgetUsed : 1000);
  const profit = (opp.netRoiPercent !== null
    ? opp.budgetUsed * (opp.netRoiPercent / 100)
    : opp.theoreticalProfit) * stakeScale;
  const showMoney = (value: number, sourceCurrency: string): string => {
    const converted = convertMoney(value, sourceCurrency, displayCurrency, usdRub);
    return money(converted ?? value, converted === null ? sourceCurrency : displayCurrency);
  };
  const roi = opp.netRoiPercent ?? opp.grossRoiPercent;
  const sizeCheck = opp.sizeCheck;
  const bankrollRoi = sizeCheck?.bankrollRoiPercent ?? null;
  const executableRoi = sizeCheck?.executableRoiPercent ?? null;
  const ladderRoi = bankrollRoi ?? executableRoi;
  const ladderBudget = sizeCheck?.budgetUsd ?? bankroll;
  /** Engine-reported executable ceiling, not a value invented by the panel. */
  const resetLimit = sizeCheck?.maxExecutableBudget ?? opp.budgetUsed;
  const staleAt = staleSince ? new Date(staleSince) : null;
  const staleLabel = staleAt && !Number.isNaN(staleAt.getTime())
    ? `последние данные на ${staleAt.toLocaleTimeString('ru-RU', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })}`
    : 'последние данные';
  const currentNegative = !stale && roi < 0;

  const [stakeDrafts, setStakeDrafts] = useState<Record<string, StakeDraft>>({});

  useEffect(() => {
    setStakeDrafts({});
  }, [opp.id]);

  /*
   * The detail is a modal surface: the page behind it must not scroll, and the
   * panel itself owns the only scrollbar. Restoring the previous value keeps
   * the filter drawer and other overlays unaffected.
   */
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  const executionSpecs = useMemo<ExecutionLegSpec[]>(() => {
    const check = opp.sizeCheck;
    const contractCheck = check && contractLeg && check.sourceId === contractLeg.sourceId
      ? check
      : null;
    const autoOtherStake = contractCheck
      && Number.isFinite(contractCheck.filledShares)
      && Number.isFinite(contractCheck.otherStakePerShare)
      && (contractCheck.otherStakePerShare ?? 0) > 0
      && (contractCheck.filledShares ?? 0) > 0
      && opp.legs.length === 2
      ? (contractCheck.filledShares ?? 0) * (contractCheck.otherStakePerShare ?? 0)
      : null;

    return opp.legs.map((leg, index) => {
      const key = legKey(leg, index);
      const isContract = leg.oddsType === 'contract_price';
      const draft = stakeDrafts[key];
      const manualValue = draft?.mode === 'manual'
        ? (parseAmount(draft.raw) ?? 0)
        : null;
      const matchingCheck = check && check.sourceId === leg.sourceId ? check : null;
      const decimalOdds = leg.oddsType === 'decimal'
        ? (leg.decimalOdds ?? (leg.quote > 1 ? leg.quote : null))
        : null;
      const contractPayout = matchingCheck?.contractPayout ?? 1;
      const contractPrice = isContract
        ? (leg.contractPrice ?? (leg.quote > 0 && leg.quote < 1 ? leg.quote : null))
        : null;

      let ladder: BookLevelInput[] = [];
      if (isContract) {
        if (leg.askLevels && leg.askLevels.length > 0) {
          ladder = leg.askLevels;
        } else if (
          matchingCheck
          && typeof matchingCheck.topAskPrice === 'number'
          && matchingCheck.topAskPrice > 0
          && typeof matchingCheck.topAskSize === 'number'
          && matchingCheck.topAskSize > 0
        ) {
          ladder = [{ price: matchingCheck.topAskPrice, size: matchingCheck.topAskSize }];
        }
      }

      const legFeeRate = matchingCheck?.takerFeeRate !== undefined
        ? (matchingCheck.takerFeeRate ?? 0)
        : leg.sourceId === 'polymarket'
          ? feeRate
          : leg.sourceId === 'kalshi'
            ? 0.07
            : 0;

      let autoStake = leg.stake * stakeScale;
      let autoShares: number | null = null;
      let autoCost: number | null = null;
      let autoFee: number | null = null;
      if (matchingCheck) {
        autoShares = typeof matchingCheck.filledShares === 'number'
          ? matchingCheck.filledShares
          : null;
        autoCost = typeof matchingCheck.contractCostUsd === 'number'
          ? matchingCheck.contractCostUsd
          : null;
        autoFee = typeof matchingCheck.feeUsd === 'number' ? matchingCheck.feeUsd : null;
        if (autoCost !== null) autoStake = autoCost;
      } else if (autoOtherStake !== null) {
        autoStake = autoOtherStake;
      }

      return {
        key,
        leg,
        input: {
          key,
          kind: isContract ? 'contract' : 'decimal',
          decimalOdds,
          contractPayout: isContract ? contractPayout : null,
          contractPrice,
          ladder,
          feeRate: legFeeRate,
          autoStake,
          autoShares,
          autoCost,
          autoFee,
          manualValue,
        },
      };
    });
  }, [opp.legs, opp.sizeCheck, contractLeg, stakeDrafts, stakeScale, feeRate]);

  const execution = useMemo(
    () => planExecution(executionSpecs.map((spec) => spec.input)),
    [executionSpecs],
  );
  const planByKey = useMemo(
    () => new Map(execution.legs.map((leg) => [leg.key, leg])),
    [execution.legs],
  );
  const contractSpec = executionSpecs.find((spec) => spec.leg === contractLeg) ?? null;
  const bookmakerSpec = executionSpecs.find((spec) => spec.leg === bookmakerLeg) ?? null;
  const contractPlan = contractSpec ? planByKey.get(contractSpec.key) ?? null : null;
  const bookmakerPlan = bookmakerSpec ? planByKey.get(bookmakerSpec.key) ?? null : null;
  const planErrors = [...new Set(
    execution.legs.map((leg) => leg.error).filter((value): value is string => Boolean(value)),
  )];

  const manualCount = Object.values(stakeDrafts).filter((draft) => draft.mode === 'manual').length;
  const modeLabel = manualCount === 0
    ? 'авто'
    : manualCount === opp.legs.length
      ? 'обе ноги вручную'
      : 'смешанный режим';

  const setManualStake = (key: string, raw: string) => {
    setStakeDrafts((current) => ({
      ...current,
      [key]: { mode: 'manual', raw },
    }));
  };
  const resetManualStakes = () => setStakeDrafts({});

  const viewValue = (value: number | null | undefined): string => (
    value !== null && value !== undefined && Number.isFinite(value)
      ? showMoney(value, 'USD')
      : '—'
  );
  const viewPercent = (value: number | null | undefined): string => (
    value !== null && value !== undefined && Number.isFinite(value)
      ? `${value > 0 ? '+' : ''}${value.toFixed(2)}%`
      : '—'
  );

  const summaryProfit = execution.hasError ? profit : execution.profit;
  const summaryRoi = execution.hasError ? roi : execution.roiPercent;
  const summaryClass = summaryProfit < 0 ? 'neg' : 'pos';
  const payoutImbalance = bookmakerPlan && contractPlan
    ? bookmakerPlan.payout - contractPlan.payout
    : 0;
  const hasImbalance = !execution.hasError && Math.abs(payoutImbalance) >= 0.005;

  const maxCommission = opp.legs.reduce((max, leg) => Math.max(max, leg.commissionRate), 0);
  const volumeLegs = opp.legs.filter((leg) => leg.volumeUsd !== null);
  const liquidityUsd = volumeLegs.length > 0
    ? volumeLegs.reduce((sum, leg) => sum + (leg.volumeUsd ?? 0), 0)
    : null;
  const updatedAge = ageSeconds(opp.lastSeenAt ?? opp.updatedAt);

  const fiftyFiftyConfirmed = fiftyFifty !== null
    && fiftyFifty.eventConfirmed
    && !fiftyFifty.estimate;
  const fiftyFiftyWarningLabel = fiftyFifty
    ? [
      fiftyFifty.warnings.includes('event_not_confirmed')
        ? 'правила события не подтверждены'
        : null,
      fiftyFifty.warnings.includes('preliminary')
        ? 'есть непроверенные комиссии или курс'
        : null,
    ].filter(Boolean).join(' · ')
    : '';

  /**
   * Keep the server's 50/50 scenario in Auto mode, including the estimate for
   * an unconfirmed fixture. A manual leg rebuilds the same cancellation formula
   * from the actual cumulative shares/cost/fee and bookmaker stake. An estimate
   * is always labelled as such; it is never presented as a confirmed rule.
   */
  const fiftyFiftyView = useMemo(() => {
    if (!fiftyFifty) return null;
    const canUseActual = execution.hasManual
      && !execution.hasError
      && contractPlan !== null
      && bookmakerPlan !== null
      && contractPlan.shares !== null
      && contractPlan.shares > 0
      && bookmakerPlan.stake > 0;
    if (!canUseActual || !contractPlan || !bookmakerPlan) {
      if (execution.hasManual) return null;
      return {
        mode: 'server' as const,
        filledShares: fiftyFifty.filledShares,
        polyStakeUsd: fiftyFifty.polyStakeUsd,
        polyFeesUsd: fiftyFifty.polyFeesUsd,
        bookmakerStakeUsd: fiftyFifty.bookmakerStakeUsd,
        totalOutlayUsd: fiftyFifty.totalOutlayUsd,
        executableOnly: fiftyFifty.executableOnly,
        maxShares: fiftyFifty.maxExecutableShares,
        maxBudget: fiftyFifty.maxExecutableBudgetUsd,
        cancellation: fiftyFifty.cancellation,
      };
    }
    const shares = contractPlan.shares;
    if (shares === null || shares <= 0) return null;
    const polyStakeUsd = contractPlan.stake;
    const polyFeesUsd = contractPlan.fee;
    const bookmakerStakeUsd = bookmakerPlan.stake;
    const totalOutlayUsd = polyStakeUsd + polyFeesUsd + bookmakerStakeUsd;
    const polyPayoutUsd = shares * 0.5;
    const polyNetUsd = polyPayoutUsd - polyStakeUsd - polyFeesUsd;
    const roiPercent = totalOutlayUsd > 0 ? (polyNetUsd / totalOutlayUsd) * 100 : 0;
    return {
      mode: 'manual' as const,
      filledShares: shares,
      polyStakeUsd,
      polyFeesUsd,
      bookmakerStakeUsd,
      totalOutlayUsd,
      executableOnly: execution.depthLimited,
      maxShares: execution.maxShares,
      maxBudget: execution.maxBudget,
      cancellation: {
        bookmakerStakeReturnedUsd: bookmakerStakeUsd,
        bookmakerPnlUsd: 0,
        polyPayoutUsd,
        polyNetUsd,
        netPnlUsd: polyNetUsd,
        roiPercent,
      },
    };
  }, [
    fiftyFifty,
    execution.hasManual,
    execution.hasError,
    execution.depthLimited,
    execution.maxShares,
    execution.maxBudget,
    contractPlan,
    bookmakerPlan,
  ]);

  const cancellationReturn = fiftyFiftyView
    ? fiftyFiftyView.cancellation.bookmakerStakeReturnedUsd
      + fiftyFiftyView.cancellation.polyPayoutUsd
    : null;

  const ctaLeg = contractLeg ?? opp.legs[0] ?? null;
  const ctaHref = ctaLeg
    ? venueEventUrl(ctaLeg.sourceId, ctaLeg.eventUrl ?? venueUrl?.(ctaLeg.sourceId))
    : null;

  return (
    <div className="arb-modal" role="dialog" aria-modal="true" aria-label={opp.eventTitle}>
      <div className="arb-modal-backdrop" onClick={onClose} />
      <div className="arb-modal-panel">
        <div className="arb-detail-scroll">
        <header className="arb-detail-head">
          <div className="arb-detail-kicker">
            <span className="arb-detail-sport">{sportLabel(opp.sport).toUpperCase()}</span>
            <span className={`arb-stage ${opp.isLive ? 'live' : ''}`}>
              {opp.isLive ? 'LIVE' : 'PREMATCH'}
            </span>
            <span className="arb-detail-dot">·</span>
            <span className="arb-detail-market">{marketName(opp)}</span>
            {stale && <span className="tag warn">ИДЁТ ПЕРЕСЧЁТ</span>}
            {currentNegative && <span className="tag neg">ROI ОТРИЦАТЕЛЬНЫЙ</span>}
          </div>
          <div className="arb-detail-title-row">
            <h2>{opp.eventTitle}</h2>
            <div className="arb-detail-head-actions">
              {onFavorite && (
                <button
                  type="button"
                  className={`arb-detail-icon ${isFavorite ? 'on' : ''}`}
                  onClick={onFavorite}
                  aria-pressed={isFavorite}
                  title={isFavorite ? 'Убрать из избранного' : 'Добавить в избранное'}
                >
                  {isFavorite ? '★' : '☆'}
                </button>
              )}
              {onHide && (
                <button
                  type="button"
                  className="arb-detail-icon text"
                  onClick={onHide}
                  title="Скрыть до перезагрузки"
                >
                  Скрыть
                </button>
              )}
              <button type="button" className="arb-modal-close" onClick={onClose} aria-label="Закрыть">×</button>
            </div>
          </div>
        </header>

        {stale ? (
          <div className="arb-depth-warning">
            Идёт пересчёт коэффициентов: нет свежей строки. Показаны {staleLabel}.
            Это последние известные цены, а не текущий ROI. Деталь продолжит
            обновляться, если источник вернётся.
          </div>
        ) : currentNegative ? (
          <div className="arb-negative-banner">
            Текущий ROI отрицательный ({roi.toFixed(2)}%). Строка больше не входит в
            положительную ленту, но деталь показывает текущий расчёт двигателя.
          </div>
        ) : null}

        {error && <div className="arb-history-error">{error}</div>}

        <section className="arb-metric-strip" aria-label="Ключевые метрики">
          <div className={`arb-metric ${roi < 0 ? 'neg' : 'pos'}`}>
            <span>Входной ROI</span>
            <b>{roi > 0 ? '+' : ''}{roi.toFixed(2)}%</b>
          </div>
          <div className={`arb-metric ${opp.isLive ? 'live' : ''}`}>
            <span>{opp.isLive ? 'Статус' : 'До начала'}</span>
            <b>{opp.isLive ? 'LIVE' : formatCountdown(opp.startTime)}</b>
          </div>
          <div className="arb-metric">
            <span title="Максимальная комиссия среди ног">Комиссия</span>
            <b>{(maxCommission * 100).toFixed(2)}%</b>
          </div>
          <div className="arb-metric">
            <span title="Оборот рынков, там где площадка его публикует">Ликвидность</span>
            <b>{liquidityUsd === null ? '—' : compactUsd(liquidityUsd)}</b>
          </div>
          <div className="arb-metric">
            <span>Обновлено</span>
            <b>{updatedAge} с</b>
          </div>
        </section>

        <div className="arb-detail-main">
          <section className="arb-detail-book">
            <ArbHistory opp={opp} venueLabel={venueLabel} targetRoiPercent={DETAIL_TARGET_ROI_PERCENT} />

            <section className="arb-venue-strip" aria-label="Площадки">
              {opp.legs.map((leg, index) => {
                const href = venueEventUrl(leg.sourceId, leg.eventUrl ?? venueUrl?.(leg.sourceId));
                return (
                  <article className={`arb-venue-card venue-${index}`} key={`${leg.outcomeId}-${index}`}>
                    <div className="arb-venue-card-head">
                      <i className="arb-venue-card-dot" aria-hidden />
                      <b>{venueLabel(leg.sourceId)}</b>
                      <span>{outcomeName(leg)}</span>
                    </div>
                    <div className="arb-venue-card-body">
                      <strong>{priceLabel(leg)}</strong>
                      <span>{ageSeconds(leg.observedAt)} с назад</span>
                    </div>
                    {href ? (
                      <a href={href} target="_blank" rel="noreferrer">
                        Открыть площадку ↗
                      </a>
                    ) : (
                      <span className="arb-venue-card-nolink">ссылка недоступна</span>
                    )}
                  </article>
                );
              })}
            </section>

            <div className="arb-book" data-tour="arb-book">
              <div className="arb-section-head">
                <div>
                  <h3>Стакан {bookLeg ? venueLabel(bookLeg.sourceId) : 'площадки'}</h3>
                  <span>
                    {bookLeg
                      ? `${outcomeDisplayLabel(bookLeg.outcomeLabel)} · ${levelsLabel(bookRows.length)}`
                      : 'публичный стакан не получен'}
                  </span>
                </div>
                {bookLeg && <span className="arb-book-updated">обновлён {ageSeconds(bookLeg.observedAt)} с назад</span>}
              </div>

              {bookRows.length === 0 ? (
                <div className="arb-book-empty">
                  <b>Стакан не получен</b>
                  <span>
                    {bookLeg
                      ? 'Площадка не опубликовала уровни; цена и доли не подставляются.'
                      : 'Для этой пары нет контрактного стакана.'}
                  </span>
                </div>
              ) : (
                <>
                  <div className="arb-book-table">
                    <table>
                      <thead>
                        <tr>
                          <th>Цена</th>
                          <th>Доли</th>
                          <th>USD</th>
                        </tr>
                      </thead>
                      <tbody>
                        {bookRows.map((row, index) => {
                          const average = row.averagePrice === null ? '—' : cents(row.averagePrice);
                          const rowRoi = row.roiPercent === null ? '—' : signedPercent(row.roiPercent);
                          return (
                            <tr
                              key={`${row.price}-${index}`}
                              className={`depth-level ${zoneClass(row.zone)} ${index === 0 ? 'top' : ''}`}
                              style={{ ['--book-share' as string]: `${maxBookShares > 0 ? (row.size / maxBookShares) * 100 : 0}%` }}
                              title={`До этого уровня: средняя цена ${average}, ROI ${rowRoi}`}
                            >
                              <td>{cents(row.price)}</td>
                              <td>{row.size.toFixed(2)}</td>
                              <td>{usd(row.notional)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  <div className="arb-book-metrics">
                    <div>
                      <span>Top ask</span>
                      <b>{topBookRow ? `${cents(topBookRow.price)} · ${topBookRow.size.toFixed(2)} долей` : '—'}</b>
                    </div>
                    <div>
                      <span>Средняя исполнимая</span>
                      <b>{bottomBookRow?.averagePrice != null ? `${cents(bottomBookRow.averagePrice)} · ${bottomBookRow.cumulativeShares.toFixed(2)} долей` : '—'}</b>
                    </div>
                    <div>
                      <span>Всего в стакане</span>
                      <b>{usd(totalBookNotional)}</b>
                    </div>
                  </div>
                  <p className="arb-book-hint">
                    Цвет — ROI до этого уровня: зелёный ≥ {DETAIL_TARGET_ROI_PERCENT.toFixed(1)}%,
                    янтарный 0–{DETAIL_TARGET_ROI_PERCENT.toFixed(1)}%, красный &lt; 0.
                    Комиссия {(feeRate * 100).toFixed(2)}% начисляется на каждый уровень;
                    бесконечная глубина не подставляется.
                  </p>
                </>
              )}
            </div>
          </section>

          <aside className="arb-summary" data-tour="arb-calc">
            <div className="arb-summary-head">
              <div>
                <h3>Исполнение</h3>
                <span>банк {showMoney(bankroll, 'USD')} · {modeLabel}</span>
              </div>
              <div className={`arb-summary-profit ${summaryClass}`}>
                <b>{summaryProfit > 0 ? '+' : ''}{viewValue(summaryProfit)}</b>
                <span>{hasImbalance ? 'прибыль · худший' : 'прибыль'}</span>
              </div>
            </div>

            <div className="arb-summary-stakes">
              {executionSpecs.map((spec) => {
                const draft = stakeDrafts[spec.key];
                const manual = draft?.mode === 'manual';
                const result = planByKey.get(spec.key) ?? null;
                const inputValue = manual
                  ? draft?.raw ?? ''
                  : result && !result.error
                    ? inputAmount(result.stake)
                    : '';
                const canManual = spec.input.kind === 'decimal'
                  || (spec.input.ladder?.length ?? 0) > 0;
                return (
                  <div className="arb-summary-stake" key={spec.key}>
                    <div className="arb-summary-stake-label">
                      <b>{venueLabel(spec.leg.sourceId)}</b>
                      <span>{outcomeName(spec.leg)} · {priceLabel(spec.leg)}</span>
                      {result && !result.error && (
                        <small>выплата {viewValue(result.payout)}</small>
                      )}
                    </div>
                    <label className={`arb-stake-field ${manual ? 'manual' : 'auto'}`}>
                      <span className="arb-stake-mode">{manual ? 'вручную' : 'авто'}</span>
                      <span className="arb-stake-input-wrap">
                        <input
                          type="number"
                          inputMode="decimal"
                          min="0"
                          step="0.01"
                          value={inputValue}
                          placeholder="—"
                          disabled={!canManual}
                          aria-label={`Ставка ${venueLabel(spec.leg.sourceId)}`}
                          title={canManual ? 'Введите сумму, чтобы пересчитать вторую ногу' : 'Нет стакана для ручного пересчёта'}
                          onChange={(event) => setManualStake(spec.key, event.target.value)}
                          onFocus={(event) => event.currentTarget.select()}
                        />
                        <em>USD</em>
                      </span>
                      {result?.error && <small className="warn">{result.error}</small>}
                    </label>
                  </div>
                );
              })}
            </div>

            {planErrors.length > 0 && (
              <div className="arb-depth-warning">
                Ручной пересчёт недоступен: {planErrors.join('; ')}. Суммы не подставляются.
              </div>
            )}

            {execution.depthLimited && (
              <div className="arb-depth-warning">
                Недостаточно глубины: исполнено {execution.maxShares?.toFixed(2) ?? '—'} долей
                на {usd(execution.maxBudget ?? 0)} (контракт + комиссия). Суммы сверх
                опубликованного стакана не подставляются.
              </div>
            )}

            {execution.bothManual && !execution.hasError && (
              <div className="arb-manual-note">
                Обе ноги заданы вручную: выплаты не выравниваются автоматически.
                {hasImbalance && ` Дисбаланс ${signedUsd(payoutImbalance)}.`}
              </div>
            )}

            <div className="arb-summary-grid">
              <div>
                <span>{contractLeg && contractLeg.sourceId !== 'polymarket' ? `${venueLabel(contractLeg.sourceId)} доля` : 'Polymarket доля'}</span>
                <b>{contractPlan?.shares !== null && contractPlan?.shares !== undefined
                  ? `${contractPlan.shares.toFixed(2)} шт`
                  : '—'}</b>
              </div>
              <div><span>Средняя цена</span><b>{contractPlan?.averagePrice != null ? cents(contractPlan.averagePrice) : '—'}</b></div>
              <div><span>All-in цена</span><b>{contractPlan?.allInAveragePrice != null ? cents(contractPlan.allInAveragePrice) : '—'}</b></div>
              <div><span>Комиссия</span><b>{execution.hasError ? '—' : usd(execution.totalFees)}</b></div>
              <div><span>Всего в игре</span><b>{execution.hasError ? '—' : viewValue(execution.totalOutlay)}</b></div>
              {hasImbalance ? (
                <>
                  <div><span>Выплата Polymarket</span><b>{viewValue(contractPlan?.payout)}</b></div>
                  <div><span>Выплата БК</span><b>{viewValue(bookmakerPlan?.payout)}</b></div>
                  <div className="arb-summary-imbalance">
                    <span>Дисбаланс</span><b>{signedUsd(payoutImbalance)}</b>
                  </div>
                  <div><span>Прибыль по исходам</span><b>{signedUsd(execution.profitMin)} / {signedUsd(execution.profitMax)}</b></div>
                  <div><span>ROI по исходам</span><b>{viewPercent(execution.roiMinPercent)} / {viewPercent(execution.roiMaxPercent)}</b></div>
                </>
              ) : (
                <>
                  <div><span>Возврат при любом исходе</span><b>{execution.hasError ? '—' : viewValue(execution.payoutMin)}</b></div>
                  <div><span>ROI</span><b className={summaryRoi < 0 ? 'neg' : 'pos'}>{viewPercent(summaryRoi)}</b></div>
                </>
              )}
              {!execution.hasManual && sizeCheck && ladderRoi !== null && (
                <div>
                  <span>
                    {bankrollRoi !== null
                      ? `ROI на банк ${usd(ladderBudget)}`
                      : `ROI на макс. ${usd(sizeCheck.maxExecutableBudget ?? 0)}`}
                  </span>
                  <b className={ladderRoi < 0 ? 'neg' : 'pos'}>{ladderRoi > 0 ? '+' : ''}{ladderRoi.toFixed(2)}%</b>
                </div>
              )}
              {execution.depthLimited && (
                <>
                  <div><span>maxExecutableShares</span><b>{execution.maxShares?.toFixed(2) ?? '—'}</b></div>
                  <div><span>maxExecutableBudget</span><b>{execution.maxBudget !== null ? usd(execution.maxBudget) : '—'}</b></div>
                </>
              )}
              {cancellationReturn !== null && fiftyFiftyView && (
                <div className={`arb-summary-cancel ${fiftyFiftyConfirmed ? '' : 'estimate'}`}>
                  <span>
                    {fiftyFiftyConfirmed
                      ? 'При отмене матча: БК возвращает ставку + Polymarket $0.50/доля'
                      : 'Вернётся при отмене/несостоявшемся матче · оценка 50/50'}
                  </span>
                  <b className={fiftyFiftyView.cancellation.netPnlUsd < 0 ? 'neg' : 'pos'}>
                    {usd(cancellationReturn)}
                  </b>
                  <small>
                    {fiftyFiftyConfirmed ? '' : 'оценка · '}
                    {signedUsd(fiftyFiftyView.cancellation.netPnlUsd)} · {signedPercent(fiftyFiftyView.cancellation.roiPercent)} ROI
                    {fiftyFiftyView.mode === 'manual' ? ' · по введённым суммам' : ''}
                  </small>
                </div>
              )}
            </div>

            {fiftyFiftyView && (
              <section
                className={`arb-5050-card ${fiftyFiftyConfirmed ? '' : 'estimate'}`}
                aria-labelledby="arb-5050-card-title"
              >
                <div className="arb-5050-card-head">
                  <b id="arb-5050-card-title">
                    {fiftyFiftyConfirmed
                      ? 'ОТМЕНА МАТЧА · БК ВОЗВРАЩАЕТ СТАВКУ + POLYMARKET $0.50/ДОЛЯ'
                      : 'ОТМЕНА / НЕСОСТОЯВШИЙСЯ МАТЧ · ОЦЕНКА 50/50'}
                  </b>
                  {fiftyFiftyConfirmed ? (
                    <span
                      className="arb-rules-help"
                      title="Букмекер возвращает ставку, Polymarket рассчитывает контракт по 50¢. Сценарий зависит от правил отмены/переноса."
                    >
                      ⓘ
                    </span>
                  ) : (
                    <span className="arb-5050-badge">ОЦЕНКА</span>
                  )}
                </div>
                {!fiftyFiftyConfirmed && (
                  <p className="arb-5050-estimate-note">
                    <b>Оценка.</b> {fiftyFiftyWarningLabel || 'правила события не подтверждены'}.
                    Показан сценарий, если БК вернёт ставку, а Polymarket рассчитает контракт 50/50:
                    $0.50 за долю. При переносе в пределах 14 дней рынок ждёт результата;
                    50/50 — если матч отменён/не сыгран или перенесён позже.
                  </p>
                )}
                <div className={`arb-5050-result ${fiftyFiftyView.cancellation.netPnlUsd < 0 ? 'neg' : 'pos'}`}>
                  <b>{usd(cancellationReturn ?? 0)}</b>
                  <span>вернётся</span>
                </div>
                <div className="arb-5050-pnl">
                  <span>Чистый P&L</span>
                  <b className={fiftyFiftyView.cancellation.netPnlUsd < 0 ? 'neg' : 'pos'}>
                    {signedUsd(fiftyFiftyView.cancellation.netPnlUsd)}
                  </b>
                  <span>·</span>
                  <b className={fiftyFiftyView.cancellation.netPnlUsd < 0 ? 'neg' : 'pos'}>
                    {signedPercent(fiftyFiftyView.cancellation.roiPercent)} ROI
                  </b>
                </div>
                <div className="arb-5050-card-formula">
                  {(fiftyFiftyView.filledShares ?? 0).toFixed(2)} долей × $0.50 = {usd(fiftyFiftyView.cancellation.polyPayoutUsd)}
                  {' · '}возврат БК {usd(fiftyFiftyView.cancellation.bookmakerStakeReturnedUsd)}
                  {' · '}вложено {usd(fiftyFiftyView.totalOutlayUsd)}
                </div>
                <p className="arb-5050-rule">
                  Polymarket: отмена/несостоявшийся матч — 50/50; перенос — результат,
                  если новый старт не позже 14 дней, иначе 50/50. Сверяйте правила рынка.
                </p>
                {fiftyFiftyView.executableOnly && (
                  <p className="arb-5050-warning">
                    Глубины не хватило на весь размер: сценарий рассчитан на максимум{' '}
                    {(fiftyFiftyView.maxShares ?? fiftyFiftyView.filledShares ?? 0).toFixed(2)} долей
                    ({usd(fiftyFiftyView.maxBudget ?? fiftyFiftyView.totalOutlayUsd)}).
                    Недостающие доли не подставляются.
                  </p>
                )}
                <div className="arb-5050-card-grid">
                  <div><span>Polymarket payout</span><b>{usd(fiftyFiftyView.cancellation.polyPayoutUsd)}</b></div>
                  <div><span>P&L Polymarket</span><b>{signedUsd(fiftyFiftyView.cancellation.polyNetUsd)}</b></div>
                  <div><span>Возврат БК</span><b>{usd(fiftyFiftyView.cancellation.bookmakerStakeReturnedUsd)}</b></div>
                  <div><span>Всего возврат</span><b>{usd(cancellationReturn ?? 0)}</b></div>
                </div>
              </section>
            )}

            {!fiftyFifty && (
              <div className="arb-5050-unavailable">
                50/50 недоступен: нет сценария и фактического стакана.
              </div>
            )}

            {fiftyFifty && !fiftyFiftyView && (
              <div className="arb-5050-unavailable">
                {fiftyFiftyConfirmed
                  ? '50/50 не пересчитан: исправьте ручные суммы или дождитесь стакана.'
                  : 'Оценка отмены не пересчитана: исправьте ручные суммы или дождитесь стакана.'}
              </div>
            )}

            <div className="arb-summary-links">
              {opp.legs.map((leg, index) => {
                const href = venueEventUrl(leg.sourceId, leg.eventUrl ?? venueUrl?.(leg.sourceId));
                return href ? (
                  <a key={`open-${leg.outcomeId}-${index}`} href={href} target="_blank" rel="noreferrer">
                    Открыть {venueLabel(leg.sourceId)} ↗
                  </a>
                ) : null;
              })}
            </div>

            <div className="arb-summary-actions">
              <button
                type="button"
                className="arb-summary-action"
                onClick={resetManualStakes}
                disabled={manualCount === 0}
                title="Вернуть обе ноги в автоматический расчёт"
              >
                Авторасчёт
              </button>
              {onResetToLimits && (
                <button
                  type="button"
                  className="arb-summary-action"
                  onClick={() => onResetToLimits(resetLimit)}
                  title={`Поставить банк на исполнимый лимит ${usd(resetLimit)}`}
                >
                  Сбросить к лимиту
                </button>
              )}
              {onFavorite && (
                <button
                  type="button"
                  className={`arb-summary-action ${isFavorite ? 'on' : ''}`}
                  onClick={onFavorite}
                  aria-pressed={isFavorite}
                >
                  {isFavorite ? '★ В избранном' : '☆ В избранное'}
                </button>
              )}
            </div>
          </aside>
        </div>
        </div>
        <footer className="arb-detail-footer">
          {ctaHref && ctaLeg ? (
            <a className="arb-summary-action cta" href={ctaHref} target="_blank" rel="noreferrer">
              Открыть {venueLabel(ctaLeg.sourceId)} ↗
            </a>
          ) : (
            <span
              className="arb-summary-action cta is-disabled"
              aria-disabled="true"
              title="Площадка не передала ссылку на событие"
            >
              Ссылка площадки недоступна
            </span>
          )}
        </footer>
      </div>
    </div>
  );
}

function levelsLabel(count: number): string {
  if (count === 0) return 'нет уровней';
  return `${count} ${count === 1 ? 'уровень' : count < 5 ? 'уровня' : 'уровней'}`;
}
