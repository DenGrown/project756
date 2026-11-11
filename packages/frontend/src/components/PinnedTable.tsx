import { useEffect, useMemo, useRef, useState } from 'react';
import type { ArbitrageLeg, ArbitrageOpportunity } from '../api';
import { venueLabel, venueEventUrl } from '../venueMeta';
import { formatLocalClock, formatLocalDateTime } from '../time';
import { outcomeDisplayLabel } from './outcomeLabels';

const SOURCE_COLORS: Record<string, string> = {
  polymarket: '#2d6cff',
  kalshi: '#111827',
  betboom: '#e9b50b',
  fonbet: '#2563eb',
  winline: '#f59e0b',
  bcgame: '#45c57c',
  duel: '#22c55e',
  melbet: '#b45309',
  olimpbet: '#ef4444',
  riobet: '#a855f7',
  '500casino': '#ef4444',
};

type ValueRow = { calc: string; amount: string };

function markOf(sourceId: string): string {
  return venueLabel(sourceId).replace(/[^A-Za-zА-Яа-я0-9]/g, '').slice(0, 2).toUpperCase() || '?';
}

function priceOf(leg: ArbitrageLeg): string {
  return leg.oddsType === 'contract_price'
    ? `${(leg.quote * 100).toFixed(2)}¢`
    : `кэф ${leg.quote.toFixed(3)}`;
}

function calcOf(leg: ArbitrageLeg): string {
  return leg.quote.toFixed(2).replace('.', ',');
}

function amountOf(leg: ArbitrageLeg): string {
  return (leg.stakeNative ?? leg.stake).toFixed(2);
}

function parseNumber(raw: string): number | null {
  if (raw.trim() === '') return null;
  const parsed = Number(raw.replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : null;
}

function toUsd(amount: number, currency: string | undefined, usdRub: number | null): number | null {
  if ((currency ?? 'USD').toUpperCase() === 'RUB') {
    return usdRub !== null && usdRub > 0 ? amount / usdRub : null;
  }
  return amount;
}

function fromUsd(amountUsd: number, currency: string | undefined, usdRub: number | null): number | null {
  if ((currency ?? 'USD').toUpperCase() === 'RUB') {
    return usdRub !== null && usdRub > 0 ? amountUsd * usdRub : null;
  }
  return amountUsd;
}

function inputPrice(leg: ArbitrageLeg, raw: string): number | null {
  let price = parseNumber(raw);
  if (price === null) return null;
  if (leg.oddsType === 'contract_price') {
    if (price > 1 && price <= 100) price /= 100;
    return price > 0 && price < 1 ? price : null;
  }
  return price > 1 ? price : null;
}

/**
 * Polymarket's taker fee is quadratic in the contract price. Recover the rate
 * from the all-in price the engine already calculated; fall back to the venue
 * default only when the quote does not carry that information.
 */
function contractFeeRate(leg: ArbitrageLeg): number {
  const price = leg.quote;
  const effective = leg.effectivePrice;
  if (price > 0 && price < 1 && effective !== null && effective > price) {
    const fee = effective - price;
    return Math.max(0, Math.min(1, fee / (price * (1 - price))));
  }
  if (leg.sourceId === 'polymarket') return 0.05;
  if (leg.sourceId === 'kalshi') return 0.07;
  return 0;
}

function payoutFor(leg: ArbitrageLeg, price: number, amountUsd: number): number | null {
  if (leg.oddsType === 'contract_price') {
    return price > 0 ? amountUsd / price : null;
  }
  return price > 1 ? amountUsd * price : null;
}

function amountForPayout(
  leg: ArbitrageLeg,
  payout: number,
  price: number,
  usdRub: number | null,
): number | null {
  if (!(payout > 0) || !(price > 0)) return null;
  const amountUsd = leg.oddsType === 'contract_price'
    ? payout * price
    : payout / price;
  return fromUsd(amountUsd, leg.currency, usdRub);
}

function valuesOf(opp: ArbitrageOpportunity): Record<string, ValueRow> {
  const values: Record<string, ValueRow> = {};
  for (const leg of opp.legs) {
    values[leg.outcomeId] = { calc: calcOf(leg), amount: amountOf(leg) };
  }
  return values;
}

function mergeValues(
  base: Record<string, ValueRow>,
  drafts: Record<string, Partial<ValueRow>>,
): Record<string, ValueRow> {
  const values: Record<string, ValueRow> = {};
  for (const [key, row] of Object.entries(base)) {
    values[key] = { ...row, ...drafts[key] };
  }
  return values;
}

export default function PinnedTable({
  opp,
  onOpen,
  usdRub = null,
  venueUrl,
  noFeed = false,
  stale = false,
  checkedAt = null,
}: {
  opp: ArbitrageOpportunity;
  onOpen: (id: string) => void;
  usdRub?: number | null;
  /** Fallback venue page when a leg has no direct event link. */
  venueUrl?: (id: string) => string | null;
  /** The pinned row is absent from the current public feed. */
  noFeed?: boolean;
  /** No current engine row: shown prices are the last known snapshot. */
  stale?: boolean;
  /** Last successful scoped check; keeps the visible clock moving on unchanged quotes. */
  checkedAt?: string | null;
}) {
  const [drafts, setDrafts] = useState<Record<string, Partial<ValueRow>>>({});
  const frozenRef = useRef<Record<string, ValueRow> | null>(null);

  useEffect(() => {
    frozenRef.current = null;
    setDrafts({});
  }, [opp.id]);

  const values = useMemo(
    () => mergeValues(frozenRef.current ?? valuesOf(opp), drafts),
    [drafts, opp],
  );

  const rows = useMemo(() => {
    return opp.legs.map((leg) => {
      const row = values[leg.outcomeId] ?? { calc: calcOf(leg), amount: amountOf(leg) };
      const price = inputPrice(leg, row.calc);
      const parsedAmount = parseNumber(row.amount);
      const amountUsd = parsedAmount === null || parsedAmount <= 0
        ? null
        : toUsd(parsedAmount, leg.currency, usdRub);
      let feeUsd = 0;
      let payoutUsd: number | null = null;
      if (amountUsd !== null && price !== null) {
        if (leg.oddsType === 'contract_price') {
          // The amount is the gross contract cost, as in ArbDetail. The fee is
          // separate: shares * rate * price * (1 - price), not a price markup.
          const shares = amountUsd / price;
          feeUsd = shares * contractFeeRate(leg) * price * (1 - price);
          payoutUsd = shares;
        } else if (price > 1) {
          payoutUsd = amountUsd * price;
        }
      }
      return { leg, calcRaw: row.calc, amountRaw: row.amount, amountUsd, feeUsd, payoutUsd };
    });
  }, [opp.legs, usdRub, values]);

  const totalUsd = rows.reduce((sum, row) => sum + (row.amountUsd ?? 0) + row.feeUsd, 0);
  const payouts = rows.map((row) => row.payoutUsd).filter((value): value is number => value !== null);
  const worstProfit = payouts.length > 0 && totalUsd > 0 ? Math.min(...payouts) - totalUsd : null;
  const roi = worstProfit !== null && totalUsd > 0 ? (worstProfit / totalUsd) * 100 : null;
  const netProfit = opp.netRoiPercent !== null
    ? opp.budgetUsed * (opp.netRoiPercent / 100)
    : opp.theoreticalProfit;
  const edited = Object.keys(drafts).length > 0;
  const shownProfit = edited ? (worstProfit ?? netProfit) : netProfit;
  const shownRoi = edited
    ? (roi ?? opp.netRoiPercent ?? opp.grossRoiPercent)
    : (opp.netRoiPercent ?? opp.grossRoiPercent);
  const positive = shownProfit >= 0;
  const notCurrent = stale || noFeed;

  const editField = (leg: ArbitrageLeg, field: 'calc' | 'amount', raw: string) => {
    const base = frozenRef.current ?? valuesOf(opp);
    frozenRef.current = base;
    setDrafts((current) => {
      const next: Record<string, Partial<ValueRow>> = {
        ...current,
        [leg.outcomeId]: { ...current[leg.outcomeId], [field]: raw },
      };
      const valuesNow = mergeValues(base, next);
      const editedRow = valuesNow[leg.outcomeId];
      if (!editedRow) return next;

      const editedPrice = inputPrice(leg, editedRow.calc);
      const editedAmount = parseNumber(editedRow.amount);
      const editedAmountUsd = editedAmount === null || editedAmount <= 0
        ? null
        : toUsd(editedAmount, leg.currency, usdRub);
      if (editedPrice === null || editedAmountUsd === null) return next;
      const payout = payoutFor(leg, editedPrice, editedAmountUsd);
      if (payout === null) return next;

      // A calculator must not freeze at the old worst leg when the operator
      // changes one price: match the other stake to the edited leg's payout.
      for (const other of opp.legs) {
        if (other.outcomeId === leg.outcomeId) continue;
        const otherRow = valuesNow[other.outcomeId];
        if (!otherRow) continue;
        const otherPrice = inputPrice(other, otherRow.calc);
        if (otherPrice === null) continue;
        const nativeAmount = amountForPayout(other, payout, otherPrice, usdRub);
        if (nativeAmount === null) continue;
        next[other.outcomeId] = { ...next[other.outcomeId], amount: nativeAmount.toFixed(2) };
      }
      return next;
    });
  };

  return (
    <div className={`pv-detail pv-pinned-detail ${notCurrent ? 'is-not-current' : ''}`}>
      {(stale || noFeed) && (
        <div
          className={`pv-recalc ${stale ? 'is-waiting' : 'is-out-of-feed'}`}
          role="status"
          aria-live="polite"
        >
          <span className="pv-recalc-dot" aria-hidden />
          <span className="pv-recalc-text">
            <b>{stale ? 'Идёт пересчёт коэффициентов' : 'Вилка не в текущем фиде'}</b>
            <small>
              {stale
                ? 'Показаны последние известные цены — по ним нельзя ставить.'
                : 'Строка вне положительной ленты; проверьте котировку на площадке.'}
            </small>
          </span>
        </div>
      )}
      <div className="pv-table-head">
        <span>Исход</span>
        <span>Букмекер</span>
        <span>Live-кэф</span>
        <span>Для расчета</span>
        <span>Сумма</span>
      </div>
      {rows.map(({ leg, calcRaw, amountRaw }) => {
        const href = venueEventUrl(
          leg.sourceId,
          leg.eventUrl || venueUrl?.(leg.sourceId),
        );
        const bookmaker = (
          <>
            <span className="pv-bookmaker-pill">
              <span
                className="pv-source-mark"
                style={{ background: SOURCE_COLORS[leg.sourceId] ?? '#334155' }}
              >
                {markOf(leg.sourceId)}
              </span>
              <b>{venueLabel(leg.sourceId)}</b>
            </span>
            <span className="pv-external" aria-hidden>↗</span>
          </>
        );
        return (
        <div className="pv-table-row" key={leg.outcomeId}>
          <div className="pv-outcome">
            {outcomeDisplayLabel(leg.outcomeLabel)} · {opp.marketType === 'map_winner' ? `Карта ${opp.line ?? '—'}` : 'Матч'}
            <span className="pv-copy">⧉</span>
          </div>
          <div className="pv-bookmaker">
            <span className="pv-copy">⧉ ⇄</span>
            {href ? (
              <a
                className="pv-bookmaker-link"
                href={href}
                target="_blank"
                rel="noreferrer"
                title={`Открыть событие на ${venueLabel(leg.sourceId)}`}
                aria-label={`Открыть событие на ${venueLabel(leg.sourceId)}`}
              >
                {bookmaker}
              </a>
            ) : bookmaker}
            <span className="pv-plus">+</span>
          </div>
          <div>
            <div className={`pv-live-value ${notCurrent ? 'is-stale' : ''}`}>
              <span className="pv-dot" />{priceOf(leg)}<span className="pv-lock">⌑</span>
            </div>
            <div
              className="pv-sub"
              title={stale
                ? `Последняя успешная проверка: ${formatLocalDateTime(checkedAt ?? leg.observedAt)}; сейчас идёт пересчёт`
                : `Проверено: ${formatLocalDateTime(checkedAt ?? leg.observedAt)}; котировка: ${formatLocalDateTime(leg.observedAt)}`}
            >
              {stale
                ? `последняя проверка ${formatLocalClock(checkedAt ?? leg.observedAt)}`
                : `проверено ${formatLocalClock(checkedAt ?? leg.observedAt)}`}
            </div>
          </div>
          <div className="pv-calc-field">
            <input
              value={calcRaw}
              inputMode="decimal"
              aria-label={`Для расчета ${outcomeDisplayLabel(leg.outcomeLabel)}`}
              onChange={(event) => editField(leg, 'calc', event.target.value)}
            />
          </div>
          <div>
            <div className="pv-calc-field pv-sum-field">
              <input
                value={amountRaw}
                inputMode="decimal"
                aria-label={`Сумма ${outcomeDisplayLabel(leg.outcomeLabel)}`}
                onChange={(event) => editField(leg, 'amount', event.target.value)}
              />
              <span>{leg.currency ?? 'USD'}</span>
            </div>
            <div className="pv-sub">сумма в валюте площадки</div>
          </div>
        </div>
        );
      })}
      <div className="pv-foot">
        <div className={`pv-result ${positive ? 'pos' : 'neg'}`}>
          <b>{shownProfit < 0 ? '−' : '+'}{Math.abs(shownProfit).toFixed(2)} USD</b>
          <span>{shownRoi > 0 ? '+' : ''}{shownRoi.toFixed(2)}%</span>
        </div>
        <button type="button" className="pv-details-button" onClick={() => onOpen(opp.id)}>
          Подробнее
        </button>
      </div>
    </div>
  );
}
