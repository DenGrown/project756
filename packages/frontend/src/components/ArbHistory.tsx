import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  api,
  type ArbitrageLeg,
  type ArbitrageOpportunity,
  type OpportunityHistoryPoint,
} from '../api';
import { DETAIL_TARGET_ROI_PERCENT } from '../detailMath';

type HistoryWindow = '5m' | '15m' | '1h' | 'all';
type Measure = 'venues' | 'roi';

interface Props {
  opp: ArbitrageOpportunity;
  venueLabel: (id: string) => string;
  /** Green threshold used by the ROI view. */
  targetRoiPercent?: number;
}

const RANGES: Array<{ key: HistoryWindow; label: string }> = [
  { key: '5m', label: '5м' },
  { key: '15m', label: '15м' },
  { key: '1h', label: '1ч' },
  { key: 'all', label: 'Всё' },
];

const DEFAULT_WIDTH = 860;
const DESKTOP_HEIGHT = 230;
const MOBILE_HEIGHT = 170;
const DESKTOP_PAD = { left: 54, right: 18, top: 18, bottom: 32 };
const MOBILE_PAD = { left: 40, right: 12, top: 14, bottom: 26 };

/** Decimal odds shown for a leg: contract uses the all-in effective price. */
function legOdds(leg: ArbitrageLeg, check: ArbitrageOpportunity['sizeCheck']): number | null {
  if (leg.oddsType === 'contract_price') {
    if (
      check
      && check.sourceId === leg.sourceId
      && typeof check.allInAveragePrice === 'number'
      && check.allInAveragePrice > 0
    ) {
      return 1 / check.allInAveragePrice;
    }
    const effective = leg.effectivePrice;
    if (typeof effective === 'number' && effective > 0) return 1 / effective;
    const price = leg.contractPrice ?? leg.quote;
    return price > 0 ? 1 / price : null;
  }
  return leg.decimalOdds ?? (leg.quote > 1 ? leg.quote : null);
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '—';
  return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function currentPoint(opp: ArbitrageOpportunity): OpportunityHistoryPoint {
  return {
    at: opp.lastSeenAt ?? opp.updatedAt,
    roiPercent: opp.netRoiPercent ?? opp.grossRoiPercent,
    grossRoiPercent: opp.grossRoiPercent,
    netRoiPercent: opp.netRoiPercent,
    legs: opp.legs.map((leg) => ({
      sourceId: leg.sourceId,
      odds: legOdds(leg, opp.sizeCheck),
      price: leg.oddsType === 'contract_price'
        ? (leg.effectivePrice ?? leg.contractPrice ?? leg.quote)
        : null,
    })),
    sourceInitiator: null,
    bankroll: opp.budgetUsed,
  };
}

interface ChartValue {
  at: string;
  time: number;
  value: number;
  roi: number;
  price: number | null;
}

interface ChartSeries {
  key: string;
  label: string;
  values: ChartValue[];
}

export default function ArbHistory({
  opp,
  venueLabel,
  targetRoiPercent = DETAIL_TARGET_ROI_PERCENT,
}: Props) {
  const gradientPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [range, setRange] = useState<HistoryWindow>('15m');
  const [measure, setMeasure] = useState<Measure>('venues');
  const [points, setPoints] = useState<OpportunityHistoryPoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** The section starts expanded but the header collapses it like the old layout. */
  const [open, setOpen] = useState(true);
  const chartRef = useRef<HTMLDivElement | null>(null);
  const [chartSize, setChartSize] = useState({
    width: DEFAULT_WIDTH,
    height: DESKTOP_HEIGHT,
  });

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    const load = async () => {
      try {
        const response = await api.arbitrageHistory(opp.id, range);
        if (cancelled) return;
        setPoints(response.points);
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'История недоступна');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    setLoading(true);
    setPoints([]);
    setError(null);
    void load();
    timer = setInterval(() => void load(), 5_000);
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [opp.id, range]);

  /**
   * The engine row itself is a real current observation. When the history table
   * has no point yet, plot exactly this one and say the history is still being
   * collected - never synthesise a demo series.
   */
  const current = useMemo(() => currentPoint(opp), [opp]);
  const displayPoints = useMemo(() => {
    if (points.length === 0) return [current];
    const last = points[points.length - 1]!;
    const lastTime = Date.parse(last.at);
    const currentTime = Date.parse(current.at);
    if (Number.isFinite(currentTime) && (!Number.isFinite(lastTime) || currentTime > lastTime)) {
      return [...points, current];
    }
    return points;
  }, [points, current]);
  const historyPending = points.length === 0;
  /** Fewer than two stored points is a collecting state, not a chart yet. */
  const historyCollecting = points.length < 2;

  const currentBySource = useMemo(() => {
    const map = new Map<string, number | null>();
    for (const leg of opp.legs) map.set(leg.sourceId, legOdds(leg, opp.sizeCheck));
    return map;
  }, [opp.legs, opp.sizeCheck]);

  const sources = useMemo(() => {
    const ordered = opp.legs.map((leg) => leg.sourceId);
    for (const point of displayPoints) {
      for (const leg of point.legs) {
        if (!ordered.includes(leg.sourceId)) ordered.push(leg.sourceId);
      }
    }
    return ordered;
  }, [opp.legs, displayPoints]);

  const series = useMemo<ChartSeries[]>(() => {
    if (measure === 'roi') {
      return [{
        key: 'roi',
        label: 'ROI',
        values: displayPoints.map((point) => ({
          at: point.at,
          time: Date.parse(point.at),
          value: point.roiPercent,
          roi: point.roiPercent,
          price: null,
        })).filter((value) => Number.isFinite(value.time)),
      }];
    }
    return sources.map((sourceId) => ({
      key: sourceId,
      label: venueLabel(sourceId),
      values: displayPoints.flatMap((point) => {
        const leg = point.legs.find((candidate) => candidate.sourceId === sourceId);
        if (!leg || leg.odds === null || !Number.isFinite(leg.odds)) return [];
        const time = Date.parse(point.at);
        if (!Number.isFinite(time)) return [];
        return [{
          at: point.at,
          time,
          value: leg.odds,
          roi: point.roiPercent,
          price: leg.price,
        }];
      }),
    }));
  }, [measure, displayPoints, sources, venueLabel]);

  const allValues = useMemo(() => series.flatMap((entry) => entry.values), [series]);
  const hasChart = allValues.length > 0 && !historyCollecting && !error;

  useEffect(() => {
    const element = chartRef.current;
    if (!element || !hasChart) return undefined;
    const update = () => {
      const width = Math.max(300, Math.round(element.clientWidth || DEFAULT_WIDTH));
      const mobile = window.matchMedia('(max-width: 760px)').matches;
      const height = mobile ? MOBILE_HEIGHT : DESKTOP_HEIGHT;
      setChartSize((current) => (
        current.width === width && current.height === height
          ? current
          : { width, height }
      ));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    window.addEventListener('resize', update);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [hasChart]);
  const lastInitiator = useMemo(() => {
    for (let i = points.length - 1; i >= 0; i -= 1) {
      if (points[i]!.sourceInitiator) return points[i]!.sourceInitiator;
    }
    return null;
  }, [points]);

  const { width, height } = chartSize;
  const pad = height === MOBILE_HEIGHT ? MOBILE_PAD : DESKTOP_PAD;

  const geometry = useMemo(() => {
    if (!hasChart) return null;
    let minValue = Math.min(...allValues.map((value) => value.value));
    let maxValue = Math.max(...allValues.map((value) => value.value));
    if (measure === 'roi') {
      minValue = Math.min(minValue, 0, targetRoiPercent);
      maxValue = Math.max(maxValue, 0, targetRoiPercent);
    }
    if (maxValue - minValue < 1e-6) {
      const padding = Math.max(Math.abs(maxValue) * 0.05, measure === 'roi' ? 0.25 : 0.02);
      minValue -= padding;
      maxValue += padding;
    } else {
      const padding = (maxValue - minValue) * 0.12;
      minValue -= padding;
      maxValue += padding;
    }
    let minTime = Math.min(...allValues.map((value) => value.time));
    let maxTime = Math.max(...allValues.map((value) => value.time));
    if (maxTime - minTime < 60_000) {
      const middle = (minTime + maxTime) / 2;
      minTime = middle - 30_000;
      maxTime = middle + 30_000;
    }
    const innerW = width - pad.left - pad.right;
    const innerH = height - pad.top - pad.bottom;
    return {
      minValue,
      maxValue,
      minTime,
      maxTime,
      x: (time: number) => pad.left + ((time - minTime) / (maxTime - minTime)) * innerW,
      y: (value: number) => pad.top + ((maxValue - value) / (maxValue - minValue)) * innerH,
    };
  }, [allValues, hasChart, measure, targetRoiPercent, width, height, pad]);

  const formatValue = (value: number): string => measure === 'roi'
    ? `${value.toFixed(2)}%`
    : value.toFixed(2);

  return (
    <details
      className="arb-history"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span>Спред вилки</span>
        <span className="arb-history-count">
          {historyCollecting
            ? 'История собирается · текущая точка'
            : `${points.length} точек · текущая ${formatTime(current.at)}`}
        </span>
      </summary>

      <div className="arb-history-toolbar">
        <div className="arb-history-tabs" role="tablist" aria-label="Окно истории">
          {RANGES.map((entry) => (
            <button
              key={entry.key}
              type="button"
              role="tab"
              aria-selected={range === entry.key}
              className={`arb-history-tab ${range === entry.key ? 'on' : ''}`}
              onClick={() => setRange(entry.key)}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <div className="arb-history-tabs" role="tablist" aria-label="Что рисуем">
          <button
            type="button"
            role="tab"
            aria-selected={measure === 'venues'}
            className={`arb-history-tab ${measure === 'venues' ? 'on' : ''}`}
            onClick={() => setMeasure('venues')}
          >
            Площадки
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={measure === 'roi'}
            className={`arb-history-tab ${measure === 'roi' ? 'on' : ''}`}
            onClick={() => setMeasure('roi')}
          >
            ROI
          </button>
        </div>
      </div>

      <div className="arb-history-legend">
        {sources.map((sourceId, index) => (
          <span key={sourceId} className={`arb-history-legend-item venue-${index}`}>
            <i className="arb-history-swatch" aria-hidden />
            {venueLabel(sourceId)}
            <b>{currentBySource.get(sourceId)?.toFixed(2) ?? '—'}</b>
          </span>
        ))}
        <span className="arb-history-initiator">
          Последнее изменение: <b>{lastInitiator ? venueLabel(lastInitiator) : historyPending ? 'текущая котировка' : '—'}</b>
        </span>
      </div>

      {error && <div className="arb-history-error">История недоступна: {error}</div>}

      {loading && points.length === 0 && !error && (
        <div className="arb-history-empty compact">История загружается…</div>
      )}

      {historyCollecting && !loading && !error && (
        <div className="arb-history-empty compact">
          <b>История собирается</b>
          <span>
            Показана текущая котировка {formatTime(current.at)}. Демо-точки не подставляются.
          </span>
        </div>
      )}

      {hasChart && geometry && (
        <div className="arb-history-chart" ref={chartRef}>
          <svg
            viewBox={`0 0 ${width} ${height}`}
            style={{ height: `${height}px` }}
            role="img"
            aria-label={measure === 'roi' ? 'ROI вилки во времени' : 'Котировки площадок во времени'}
          >
            <defs>
              {series.map((entry, index) => {
                const colorIndex = measure === 'roi' ? 'roi' : `venue-${index}`;
                return (
                  <linearGradient
                    key={`grad-${entry.key}`}
                    id={`${gradientPrefix}-${colorIndex}`}
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="1"
                  >
                    <stop offset="0%" className={`arb-history-stop ${colorIndex}`} stopOpacity="0.2" />
                    <stop offset="100%" className={`arb-history-stop ${colorIndex}`} stopOpacity="0.02" />
                  </linearGradient>
                );
              })}
            </defs>

            {[0, 1, 2, 3, 4].map((tick) => {
              const value = geometry.maxValue
                - ((geometry.maxValue - geometry.minValue) * tick) / 4;
              const y = geometry.y(value);
              return (
                <g key={`grid-${tick}`}>
                  <line
                    className="arb-history-grid"
                    x1={pad.left}
                    y1={y}
                    x2={width - pad.right}
                    y2={y}
                  />
                  <text
                    className="arb-history-axis"
                    x={pad.left - 8}
                    y={y + 3}
                    textAnchor="end"
                  >
                    {formatValue(value)}
                  </text>
                </g>
              );
            })}
            {[0, 1, 2, 3].map((tick) => {
              const time = geometry.minTime
                + ((geometry.maxTime - geometry.minTime) * tick) / 3;
              const x = geometry.x(time);
              return (
                <line
                  key={`vgrid-${tick}`}
                  className="arb-history-grid vertical"
                  x1={x}
                  y1={pad.top}
                  x2={x}
                  y2={height - pad.bottom}
                />
              );
            })}

            {measure === 'roi' && (
              <>
                <line
                  className="arb-history-ref zero"
                  x1={pad.left}
                  y1={geometry.y(0)}
                  x2={width - pad.right}
                  y2={geometry.y(0)}
                />
                <line
                  className="arb-history-ref target"
                  x1={pad.left}
                  y1={geometry.y(targetRoiPercent)}
                  x2={width - pad.right}
                  y2={geometry.y(targetRoiPercent)}
                />
                <text
                  className="arb-history-ref-label"
                  x={width - pad.right}
                  y={geometry.y(targetRoiPercent) - 4}
                  textAnchor="end"
                >
                  цель {targetRoiPercent.toFixed(2)}%
                </text>
              </>
            )}

            <text
              className="arb-history-axis"
              x={pad.left}
              y={height - 8}
              textAnchor="start"
            >
              {formatTime(new Date(geometry.minTime).toISOString())}
            </text>
            <text
              className="arb-history-axis"
              x={width - pad.right}
              y={height - 8}
              textAnchor="end"
            >
              {formatTime(new Date(geometry.maxTime).toISOString())}
            </text>

            {series.map((entry, index) => {
              if (entry.values.length === 0) return null;
              const colorIndex = measure === 'roi' ? 'roi' : `venue-${index}`;
              const linePath = entry.values
                .map((value, valueIndex) =>
                  `${valueIndex === 0 ? 'M' : 'L'} ${geometry.x(value.time)} ${geometry.y(value.value)}`)
                .join(' ');
              const first = entry.values[0]!;
              const last = entry.values[entry.values.length - 1]!;
              const baseY = height - pad.bottom;
              const areaPath = `${linePath} L ${geometry.x(last.time)} ${baseY} L ${geometry.x(first.time)} ${baseY} Z`;
              return (
                <g key={entry.key}>
                  <path
                    className="arb-history-area"
                    d={areaPath}
                    fill={`url(#${gradientPrefix}-${colorIndex})`}
                  />
                  <path
                    className={`arb-history-line ${colorIndex}`}
                    d={linePath}
                    fill="none"
                  />
                  {entry.values.map((value, valueIndex) => {
                    const isCurrent = valueIndex === entry.values.length - 1;
                    const label = measure === 'roi'
                      ? `ROI ${value.roi.toFixed(2)}%`
                      : `${entry.label} ${value.value.toFixed(3)}`;
                    const price = value.price === null
                      ? ''
                      : ` · цена ${(value.price * 100).toFixed(2)}¢`;
                    return (
                      <circle
                        key={`${entry.key}-${valueIndex}`}
                        className={`arb-history-point ${colorIndex} ${isCurrent ? 'current' : ''}`}
                        cx={geometry.x(value.time)}
                        cy={geometry.y(value.value)}
                        r={isCurrent ? 4 : 2.5}
                      >
                        <title>
                          {`${isCurrent ? 'Текущая точка · ' : ''}${formatTime(value.at)} · ${label}${price} · ROI ${value.roi.toFixed(2)}%`}
                        </title>
                      </circle>
                    );
                  })}
                  <circle
                    className={`arb-history-current-ring ${colorIndex}`}
                    cx={geometry.x(last.time)}
                    cy={geometry.y(last.value)}
                    r={7}
                  />
                </g>
              );
            })}
          </svg>
        </div>
      )}

      <div className="arb-history-foot">
        <span>{historyCollecting ? 'История собирается' : `Точек: ${points.length}`}</span>
        <span>Текущая: {formatTime(current.at)}</span>
        <span className="muted-line">Наведите на точку: время, цена, ROI.</span>
      </div>
    </details>
  );
}
