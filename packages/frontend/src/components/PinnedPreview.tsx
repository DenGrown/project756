import { useState } from 'react';
import type { ArbitrageLeg, ArbitrageOpportunity } from '../api';
import { venueLabel, venueEventUrl } from '../venueMeta';
import { formatLocalClock, formatLocalDateTime } from '../time';
import { outcomeDisplayLabel } from './outcomeLabels';
import ArbRow from './ArbRow';

interface Props {
  opp: ArbitrageOpportunity | null;
  onOpen: (id: string) => void;
}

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

function markOf(sourceId: string): string {
  return venueLabel(sourceId).replace(/[^A-Za-zА-Яа-я0-9]/g, '').slice(0, 2).toUpperCase() || '?';
}

function priceOf(leg: ArbitrageLeg): string {
  return leg.oddsType === 'contract_price'
    ? `${(leg.quote * 100).toFixed(2)}¢`
    : `кэф ${leg.quote.toFixed(3)}`;
}

function amountOf(leg: ArbitrageLeg): string {
  const amount = leg.stakeNative ?? leg.stake;
  const currency = leg.currency ?? 'USD';
  return `${amount.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ${currency}`;
}

function calcOf(leg: ArbitrageLeg): string {
  return leg.oddsType === 'contract_price'
    ? leg.quote.toFixed(2).replace('.', ',')
    : leg.quote.toFixed(2).replace('.', ',');
}

/** Compact integration preview; static only, enabled by ?pinnedPreview=1. */
export default function PinnedPreview({ opp, onOpen }: Props) {
  const [pinned, setPinned] = useState(true);
  if (!opp) return null;
  const roi = opp.netRoiPercent ?? opp.grossRoiPercent;
  const profit = opp.theoreticalProfit;

  return (
    <section className="pinned-preview" aria-label="Предпросмотр закреплённой вилки">
      <div className="pv-caption">
        <span>Предпросмотр закреплённой вилки</span>
        <span className="pv-caption-hint">кнопка «＋» справа — закрепить</span>
      </div>

      <div className="cards-grid is-list">
        <ArbRow
          opp={opp}
          venueLabel={venueLabel}
          layout="list"
          onOpen={() => onOpen(opp.id)}
          onPin={() => setPinned((value) => !value)}
          isPinned={pinned}
        />
      </div>

      <div className="pv-detail">
        <div className="pv-table-head">
          <span>Исход</span>
          <span>Букмекер</span>
          <span>Live-кэф</span>
          <span>Для расчета</span>
          <span>Сумма</span>
        </div>
        {opp.legs.map((leg) => {
          const href = venueEventUrl(leg.sourceId, leg.eventUrl);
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
              <div className="pv-live-value"><span className="pv-dot" />{priceOf(leg)}<span className="pv-lock">⌑</span></div>
              <div className="pv-sub" title={`обновлено ${formatLocalDateTime(leg.observedAt)}`}>
                обновлено {formatLocalClock(leg.observedAt)}
              </div>
            </div>
            <div className="pv-calc-field">
              <input value={calcOf(leg)} readOnly aria-label={`Для расчета ${outcomeDisplayLabel(leg.outcomeLabel)}`} />
            </div>
            <div>
              <div className="pv-calc-field pv-sum-field">
                <span>{amountOf(leg)}</span>
              </div>
              <div className="pv-sub">фактическая сумма ноги</div>
            </div>
          </div>
          );
        })}
        <div className="pv-foot">
          <div className="pv-result">
            <b>{profit < 0 ? '−' : '+'}{Math.abs(profit).toFixed(0)} {opp.currency}</b>
            <span>{roi > 0 ? '+' : ''}{roi.toFixed(2)}%</span>
          </div>
          <button type="button" className="pv-details-button" onClick={() => onOpen(opp.id)}>
            Подробнее
          </button>
        </div>
      </div>
    </section>
  );
}
