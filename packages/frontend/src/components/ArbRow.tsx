import type { ArbitrageOpportunity } from '../api';

interface Props {
  opp: ArbitrageOpportunity;
  delta?: number;
  venueLabel: (id: string) => string;
  /** Fallback venue home page when a leg has no direct event link. */
  venueUrl?: (id: string) => string | null;
  /** Traded-volume floor the engine enforces on prediction markets (USD). */
  minVolumeUsd?: number;
  open: boolean;
  onToggle: () => void;
  /** Starred by the operator (persisted in localStorage). */
  isFavorite?: boolean;
  onFavorite?: () => void;
  /** Hide this combination until the page is reloaded. */
  onHide?: () => void;
}

function money(value: number, currency: string): string {
  return `${value.toFixed(2)} ${currency}`;
}

/** Copy a number to the clipboard, so "ставить 275.86" is one click. */
async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Older browsers / insecure origins: fall back to a hidden textarea.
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

/** "через 57 мин 43 с" until kickoff, or "LIVE" when it is in play. */
function formatCountdown(opp: ArbitrageOpportunity): string | null {
  if (opp.isLive) return null;
  if (!opp.startTime) return null;
  const left = Date.parse(opp.startTime) - Date.now();
  if (!Number.isFinite(left) || left <= 0) return null;
  const totalSeconds = Math.floor(left / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days} д ${hours} ч`;
  if (hours > 0) return `${hours} ч ${minutes} мин`;
  return `${minutes} мин ${seconds} с`;
}

/**
 * Traded volume of a prediction market, formatted like the venues show it:
 * cents under $100, whole dollars above.
 */
function usdVolume(value: number): string {
  const digits = value < 100 ? 2 : 0;
  return `$${value.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

/** Elapsed time since an ISO stamp, as «X мин Y с» (or «Y с» under a minute). */
function formatLifetime(iso: string): string {
  const elapsed = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  const minutes = Math.floor(elapsed / 60);
  const seconds = elapsed % 60;
  return minutes > 0 ? `${minutes} мин ${seconds} с` : `${seconds} с`;
}

export default function ArbRow({
  opp,
  delta,
  venueLabel,
  venueUrl,
  minVolumeUsd,
  open,
  onToggle,
  isFavorite = false,
  onFavorite,
  onHide,
}: Props) {
  // A basket (1X2 / 12) is a contract product too, even though its market type
  // is match_winner / match_winner_no_draw. Decide from the legs, not the type.
  const isContract = opp.legs.some((leg) => leg.oddsType === 'contract_price');
  // A basket (1X2 / 12 / per-map winner) is a contract product even though its
  // market type says which covering set it is.
  const isBasket = opp.marketType === 'match_winner'
    || opp.marketType === 'match_winner_no_draw'
    || opp.marketType === 'map_winner';
  const roiClass = opp.grossRoiPercent < 0 ? 'neg' : opp.grossRoiPercent < 1 ? 'low' : '';
  const isLoss = opp.grossRoiPercent < 0;
  const rulesConfirmed = opp.validationStatus === 'confirmed';
  /** How long this combination has already held (stable across cycles). */
  const heldFor = formatLifetime(opp.detectedAt);
  const countdown = formatCountdown(opp);
  const formula = !isContract
    ? 'ROI = (1 / Σ(1/K) − 1) × 100%'
    : isBasket
      ? 'ROI = (выплата / Σ цен исходов − 1) × 100%'
      : 'ROI = (payout / (YES ask + NO ask) − 1) × 100%';

  return (
    <div className={`row ${opp.isDemo ? 'is-demo' : ''} ${isLoss ? 'is-loss' : ''}`}>
      {/* ---- event ---- */}
      <div className="r-event">
        <div className="ev-tags">
          <span className={`tag ${opp.isLive ? 'live' : 'market'}`}>{opp.isLive ? 'LIVE' : 'ПРЕМАТЧ'}</span>
          <span className="ev-league">
            {opp.sport.toUpperCase()} · {opp.marketType === 'map_winner' && opp.line !== null ? `Карта ${opp.line}` : 'Победитель'}
          </span>
        </div>
        <div className="ev-name" title={opp.eventTitle}>
          {opp.eventTitle}
        </div>
        <div className="ev-lifetime">
          Живёт <b>{heldFor}</b>
          {countdown && <> · до начала <b>{countdown}</b></>}
        </div>
      </div>

      {/* ---- legs ---- */}
      <div className="r-legs">
        {opp.legs.map((leg, i) => {
          const href = leg.eventUrl ?? venueUrl?.(leg.sourceId) ?? null;
          return (
            <div className="leg" key={`${leg.outcomeId}-${i}`}>
              <div className="leg-main">
                <div className="leg-head">
                  {leg.eventUrl ? (
                    <a
                      className="leg-src"
                      href={leg.eventUrl}
                      target="_blank"
                      rel="noreferrer"
                      title="Открыть матч на площадке"
                    >
                      {venueLabel(leg.sourceId)} ↗
                    </a>
                  ) : href ? (
                    <a
                      className="leg-src"
                      href={href}
                      target="_blank"
                      rel="noreferrer"
                      title="Открыть площадку"
                    >
                      {venueLabel(leg.sourceId)} ↗
                    </a>
                  ) : (
                    <span className="leg-src" title={leg.sourceId}>{venueLabel(leg.sourceId)} ↗</span>
                  )}
                  <span className={`leg-rules ${rulesConfirmed ? 'ok' : 'warn'}`}>
                    {rulesConfirmed ? 'Правила подтверждены' : 'Правила не подтверждены'}
                  </span>
                </div>
                <span className="leg-outcome">
                  {leg.outcomeLabel}
                  {isContract && <span className="side"> · {leg.side.toUpperCase()}</span>}
                </span>
                {leg.oddsType === 'contract_price' && (
                  <span className="leg-sub">
                    {(leg.quote * 100).toFixed(2)}¢ за контракт
                    {leg.effectivePrice !== null && Math.abs(leg.effectivePrice - leg.quote) > 0.000001 && (
                      <> · {(leg.effectivePrice * 100).toFixed(2)}¢ с комиссией</>
                    )}
                    {' '}· экв. коэффициент {(1 / leg.quote).toFixed(3)}
                  </span>
                )}
                {leg.oddsType === 'contract_price' && (
                  <span
                    className={`leg-vol ${
                      leg.volumeUsd === null
                        ? 'unknown'
                        : minVolumeUsd !== undefined && leg.volumeUsd < minVolumeUsd
                          ? 'low'
                          : ''
                    }`}
                    title={
                      minVolumeUsd === undefined
                        ? 'Оборот этого рынка (объём торгов), не всего события'
                        : `Оборот этого рынка (объём торгов), не всего события. Порог ${usdVolume(minVolumeUsd)}`
                    }
                  >
                    {leg.volumeUsd === null ? 'Vol. н/д' : `${usdVolume(leg.volumeUsd)} Vol.`}
                  </span>
                )}
              </div>
              <div className="leg-odds">
                {leg.oddsType === 'contract_price' ? (1 / leg.quote).toFixed(3) : leg.quote.toFixed(3)}
                <span className="unit">{leg.oddsType === 'contract_price'
                  ? 'экв. коэффициент' : 'десятичный коэффициент'}</span>
                <button
                  type="button"
                  className="leg-stake"
                  title="Сколько поставить на это плечо. Нажмите, чтобы скопировать число."
                  onClick={() => void copyText(leg.stake.toFixed(2))}
                >
                  ставить <b>{leg.stake.toFixed(2)}</b> {opp.currency}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* ---- ROI ---- */}
      <div className="r-roi">
        <div className={`pct ${roiClass}`}>
          {opp.grossRoiPercent > 0 ? '+' : ''}
          {opp.grossRoiPercent.toFixed(2)}%
          {delta !== undefined && delta !== 0 && (
            <span className={delta > 0 ? 'delta up' : 'delta down'}>
              {delta > 0 ? '▲' : '▼'}
            </span>
          )}
        </div>
        <div className="roi-money">
          {opp.theoreticalProfit > 0 ? '+' : ''}
          {money(opp.theoreticalProfit, opp.currency)}
        </div>
        <div className="roi-fresh">Свежие цены</div>
        {(opp.isPreliminary || !rulesConfirmed) && <div className="roi-warn">⚠ проверь</div>}
      </div>

      {/* ---- meta strip, full width along the bottom of the row ---- */}
      <div className="r-meta">
        <div className="meta-line">
          Возраст цен: {opp.oldestLegAgeSeconds !== null ? `${opp.oldestLegAgeSeconds.toFixed(1)} с` : '—'}
        </div>
        <span className="meta-sep">|</span>
        <div className="meta-line">
          {opp.isPreliminary ? 'До проверки комиссий' : `Net ${opp.netRoiPercent?.toFixed(2) ?? '—'}%`}
        </div>
        {opp.hasTimeSkew && <span className="meta-line warn">рассинхрон времени</span>}
        <span className="spacer" />
        {onFavorite && (
          <button
            type="button"
            className={`btn ghost star ${isFavorite ? 'on' : ''}`}
            onClick={onFavorite}
            aria-pressed={isFavorite}
            title={isFavorite ? 'Убрать из избранного' : 'Добавить в избранное'}
          >
            {isFavorite ? '★ В избранном' : '☆ В избранное'}
          </button>
        )}
        {onHide && (
          <button type="button" className="btn ghost" onClick={onHide} title="Скрыть это совпадение">
            Скрыть ×
          </button>
        )}
        <button className="btn calc" onClick={onToggle}>
          {open ? 'Скрыть расчёт' : 'Расчёт'}
        </button>
      </div>

      {/* ---- calculation ---- */}
      {open && (
        <div className="calc-drawer">
          <div className="calc-row">
            <span>Формула</span>
            <span>{formula}</span>
          </div>
          <div className="calc-row">
            <span>{isContract ? 'Сумма затрат (S)' : 'Сумма вероятностей (S)'}</span>
            <span>{opp.impliedProbabilitySum.toFixed(6)}</span>
          </div>
          {opp.legs.map((leg) => (
            <div className="calc-row" key={`calc-${leg.outcomeId}`}>
              <span>
                {isContract
                  ? `${leg.outcomeLabel} @ ${leg.quote.toFixed(4)} · ${venueLabel(leg.sourceId)}`
                  : `1/${leg.quote.toFixed(2)} · ${venueLabel(leg.sourceId)}`}
              </span>
              <span>
                {isContract
                  ? `ставка ${leg.stake.toFixed(2)}`
                  : leg.decimalOdds
                    ? (1 / leg.decimalOdds).toFixed(6)
                    : '—'}
              </span>
            </div>
          ))}
          <div className="calc-row">
            <span>Теоретический ROI</span>
            <span>{opp.grossRoiPercent.toFixed(3)}%</span>
          </div>
          {opp.legs.some((leg) => leg.oddsType === 'contract_price') && (
            <div className="calc-row">
              <span>Оборот рынка предкшенов</span>
              <span>
                {opp.legs
                  .filter((leg) => leg.oddsType === 'contract_price')
                  .map((leg) => `${venueLabel(leg.sourceId)}: ${
                    leg.volumeUsd === null ? 'не публикуется' : usdVolume(leg.volumeUsd)
                  }`)
                  .join(' · ')}
                {minVolumeUsd !== undefined && ` · порог ${usdVolume(minVolumeUsd)}`}
              </span>
            </div>
          )}
          <div className="calc-row">
            <span>Net ROI после комиссий</span>
            <span>{opp.netRoiPercent === null ? 'неизвестно' : `${opp.netRoiPercent.toFixed(3)}%`}</span>
          </div>
          <div className="calc-row">
            <span>Бюджет</span>
            <span>{money(opp.budgetUsed, opp.currency)}</span>
          </div>
          <div className="calc-row">
            <span>Выплата при покрытии</span>
            <span>{money(opp.theoreticalPayout, opp.currency)}</span>
          </div>
          <div className="calc-row">
            <span>Теоретическая прибыль</span>
            <span>{money(opp.theoreticalProfit, opp.currency)}</span>
          </div>
          <div className="calc-row">
            <span>После округления ставок</span>
            <span>
              {opp.roundedProfit === null ? '—' : money(opp.roundedProfit, opp.currency)}
            </span>
          </div>
          <div className="calc-row">
            <span>Статус проверки правил</span>
            <span>{rulesConfirmed ? 'подтверждены' : 'не подтверждены'}</span>
          </div>
          <div className="calc-row">
            <span>Свежесть</span>
            <span>{opp.freshnessStatus}</span>
          </div>
          {opp.hasTimeSkew && (
            <div className="calc-row">
              <span>Рассинхрон времени котировок</span>
              <span>превышен</span>
            </div>
          )}
          {opp.sizeCheck && (
            <>
              <div className="calc-row">
                <span>Средняя цена на {money(opp.sizeCheck.probeUsd, opp.currency)} ({opp.sizeCheck.sourceId})</span>
                <span>
                  {opp.sizeCheck.probeAveragePrice === null
                    ? 'стакан тоньше'
                    : opp.sizeCheck.probeAveragePrice.toFixed(4)}
                </span>
              </div>
              <div className="calc-row">
                <span>ROI на {money(opp.sizeCheck.probeUsd, opp.currency)}</span>
                <span>
                  {opp.sizeCheck.probeRoiPercent === null
                    ? 'не набирается'
                    : `${opp.sizeCheck.probeRoiPercent.toFixed(2)}%`}
                </span>
              </div>
              <div className="calc-row">
                <span>Максимальный размер (средняя ≤ {opp.sizeCheck.priceLimit.toFixed(4)})</span>
                <span>
                  {opp.sizeCheck.maxBudgetUsd === null
                    ? '—'
                    : money(opp.sizeCheck.maxBudgetUsd, opp.currency)}
                </span>
              </div>
            </>
          )}

          <div className={`calc-note ${opp.isPreliminary ? 'warn' : ''}`}>
            {opp.notes.map((note, i) => (
              <div key={i}>— {note}</div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
