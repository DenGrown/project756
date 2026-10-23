import { useMemo } from 'react';
import type { ArbitrageLeg, ArbitrageOpportunity } from '../api';

interface Props {
  opp: ArbitrageOpportunity;
  venueLabel: (id: string) => string;
  onClose: () => void;
}

/** Dollars with cents under $100, whole dollars above - the venue's own format. */
function usd(value: number): string {
  const digits = Math.abs(value) < 100 ? 2 : 0;
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function cents(price: number): string {
  return `${(price * 100).toFixed(2)}¢`;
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

/**
 * Detail sheet for one combination, modelled on the reference scanner: the
 * Polymarket order book (price / size / cumulative dollars / entry ROI), the
 * size the book actually supports, volumes and the stakes to place.
 *
 * The book is the part that makes an arbitrage real: the quoted ROI is a
 * top-of-book number, and a level that holds 39 shares cannot absorb $400.
 */
export default function ArbDetail({ opp, venueLabel, onClose }: Props) {
  const bookLeg = useMemo(
    () => opp.legs.find((leg) => leg.askLevels && leg.askLevels.length > 0) ?? null,
    [opp.legs],
  );

  /** Cost per unit payout of everything except the book leg. */
  const otherCost = useMemo(() => {
    let total = 0;
    for (const leg of opp.legs) {
      if (leg === bookLeg) continue;
      const cost = unitCost(leg);
      if (cost === null) return null;
      total += cost;
    }
    return total;
  }, [opp.legs, bookLeg]);

  /**
   * Polymarket's taker fee is quadratic in the price: fee = rate·p·(1−p). The
   * engine already published the all-in price for the quoted level, so the rate
   * can be derived from it and applied to every level - otherwise the book would
   * show a better ROI than the row, which is exactly the confusion the fee is
   * meant to remove.
   */
  const feeRate = useMemo(() => {
    if (!bookLeg || bookLeg.effectivePrice === null) return 0;
    const price = bookLeg.quote;
    const fee = bookLeg.effectivePrice - price;
    if (!(price > 0) || price >= 1 || fee <= 0) return 0;
    return fee / (price * (1 - price));
  }, [bookLeg]);

  const levels = useMemo(() => {
    if (!bookLeg?.askLevels) return [];
    return bookLeg.askLevels.map((level) => {
      const notional = level.price * level.size;
      const allIn = level.price + feeRate * level.price * (1 - level.price);
      const roi = otherCost === null ? null : (1 / (otherCost + allIn) - 1) * 100;
      return { ...level, notional, roi, allIn };
    });
  }, [bookLeg, otherCost, feeRate]);

  const totalNotional = levels.reduce((sum, level) => sum + level.notional, 0);
  const bestLevel = levels[0] ?? null;
  /** Largest size on the ladder; every row's fill is its share of this. */
  const maxShares = levels.reduce((max, level) => Math.max(max, level.size), 0);

  /**
   * Size available at the target ROI. The reference quotes it as "при ROI >=
   * 0.5%": walk the ladder until the all-in price stops meeting that ROI and
   * report the notional and the taker fee inside it.
   */
  const TARGET_ROI = 0.005;
  const atTarget = useMemo(() => {
    if (otherCost === null) return null;
    const limit = 1 / (1 + TARGET_ROI) - otherCost;
    let notional = 0;
    let fee = 0;
    for (const level of levels) {
      if (level.allIn > limit) break;
      notional += level.notional;
      fee += (level.allIn - level.price) * level.size;
    }
    return { notional, fee };
  }, [levels, otherCost]);

  const legsAgeSeconds = (leg: ArbitrageLeg): number =>
    Math.max(0, Math.round((Date.now() - Date.parse(leg.observedAt)) / 1000));

  const profit = opp.theoreticalProfit;
  const roi = opp.netRoiPercent ?? opp.grossRoiPercent;

  return (
    <div className="arb-modal" role="dialog" aria-modal="true" aria-label={opp.eventTitle}>
      <div className="arb-modal-backdrop" onClick={onClose} />
      <div className="arb-modal-panel">
        <div className="arb-modal-head">
          <div>
            <div className="ev-tags">
              <span className={`tag ${opp.isLive ? 'live' : 'market'}`}>{opp.isLive ? 'LIVE' : 'ПРЕМАТЧ'}</span>
              <span className="ev-league">
                {opp.sport.toUpperCase()} ·{' '}
                {opp.marketType === 'map_winner' && opp.line !== null
                  ? `Карта ${opp.line}`
                  : opp.marketType === 'match_winner_no_draw' ? 'Победитель 12' : 'Победитель 1X2'}
              </span>
            </div>
            <h2>{opp.eventTitle}</h2>
          </div>
          <div className="arb-modal-roi">
            <b className={profit < 0 ? 'neg' : ''}>{roi > 0 ? '+' : ''}{roi.toFixed(2)}%</b>
            <span className={profit < 0 ? 'neg' : ''}>{profit > 0 ? '+' : ''}{usd(profit)}</span>
          </div>
          <button type="button" className="arb-modal-close" onClick={onClose} aria-label="Закрыть">×</button>
        </div>

        <section className="arb-legs-chips">
          {opp.legs.map((leg) => (
            <div className="arb-leg-chip" key={`chip-${leg.outcomeId}`}>
              <span className="chip-mark" aria-hidden>{venueLabel(leg.sourceId).slice(0, 1)}</span>
              <div>
                <b>{venueLabel(leg.sourceId)} · {leg.outcomeLabel}</b>
                <small>
                  {leg.oddsType === 'contract_price'
                    ? `цена ${cents(leg.quote)}`
                    : `кэф ${leg.quote.toFixed(3)}`}
                  {' · '}{legsAgeSeconds(leg)} с назад
                </small>
              </div>
            </div>
          ))}
        </section>

        {bookLeg && (
          <section className="arb-book">
            <h3>
              Стакан {venueLabel(bookLeg.sourceId)} · {bookLeg.outcomeLabel.toUpperCase()}
            </h3>
            <table>
              <thead>
                <tr>
                  <th>Цена</th>
                  <th>Доли</th>
                  <th>USD</th>
                </tr>
              </thead>
              <tbody>
                {levels.map((level, index) => {
                  const bad = level.roi !== null && level.roi < TARGET_ROI * 100;
                  const volume = maxShares > 0 ? (level.size / maxShares) * 100 : 0;
                  return (
                    <tr
                      key={`${level.price}-${index}`}
                      className={`depth-level ${index === 0 ? 'depth-used' : bad ? 'depth-bad' : ''}`}
                      style={{ ['--volume' as string]: `${volume.toFixed(1)}%` }}
                    >
                      <td>{cents(level.price)}</td>
                      <td>{level.size.toFixed(2)}</td>
                      <td>{usd(level.notional)}</td>
                    </tr>
                  );
                })}
                {levels.length === 0 && (
                  <tr><td colSpan={3} className="muted">Стакан не опубликован</td></tr>
                )}
              </tbody>
            </table>
            <div className="arb-book-foot">
              {bestLevel && (
                <span>
                  Top ask · {cents(bestLevel.price)}: {bestLevel.size.toFixed(2)} долей · {usd(bestLevel.notional)}
                </span>
              )}
              <span>Всего в полученном стакане: {usd(totalNotional)}</span>
              {atTarget && atTarget.notional > 0 && (
                <span>
                  На {venueLabel(bookLeg.sourceId)} при ROI ≥ 0.5%: {usd(atTarget.notional)}
                  {' '}+ комиссия {usd(atTarget.fee)}
                </span>
              )}
              <span className="muted-line">Обновлён {legsAgeSeconds(bookLeg)} с назад</span>
            </div>
          </section>
        )}

        <section className="arb-legs-detail">
          <h3>Сколько ставить</h3>
          {opp.legs.map((leg, index) => (
            <div className="arb-leg-line" key={`${leg.outcomeId}-${index}`}>
              <div>
                <b>{venueLabel(leg.sourceId)}</b>
                <span className="muted">
                  {' · '}{leg.outcomeLabel}
                  {leg.oddsType === 'contract_price'
                    ? ` · цена ${cents(leg.quote)}`
                    : ` · кэф ${leg.quote.toFixed(3)}`}
                </span>
              </div>
              <code>{leg.stake.toFixed(2)} {opp.currency}</code>
              {leg.eventUrl && (
                <a href={leg.eventUrl} target="_blank" rel="noreferrer">
                  открыть ↗
                </a>
              )}
            </div>
          ))}
        </section>

        <section className="arb-calc">
          <div><span>Выплата при любом исходе</span><b>{usd(opp.theoreticalPayout)}</b></div>
          <div><span>Всего в игре</span><b>{usd(opp.budgetUsed)}</b></div>
          <div><span>Прибыль</span><b className={profit < 0 ? 'neg' : 'pos'}>{profit > 0 ? '+' : ''}{usd(profit)}</b></div>
          <div><span>Сумма вероятностей</span><b>{opp.impliedProbabilitySum.toFixed(6)}</b></div>
          {opp.legs.filter((leg) => leg.oddsType === 'contract_price').map((leg, index) => (
            <div key={`fee-${index}`}>
              <span>Комиссия {venueLabel(leg.sourceId)}</span>
              <b>{leg.effectivePrice === null ? '—' : cents(leg.effectivePrice)} за контракт</b>
            </div>
          ))}
          {opp.legs.some((leg) => leg.volumeUsd !== null) && (
            <div>
              <span>Оборот рынка</span>
              <b>
                {opp.legs
                  .filter((leg) => leg.volumeUsd !== null)
                  .map((leg) => `${venueLabel(leg.sourceId)} ${usd(leg.volumeUsd!)}`)
                  .join(' · ')}
              </b>
            </div>
          )}
        </section>

        <div className="arb-modal-notes">
          {opp.notes.slice(0, 6).map((note, index) => (
            <div key={index}>— {note}</div>
          ))}
          <div className="arb-disclaimer">
            ⚠️ Проверьте правила расчёта, комиссию и размер перед ставкой.
          </div>
        </div>
      </div>
    </div>
  );
}
