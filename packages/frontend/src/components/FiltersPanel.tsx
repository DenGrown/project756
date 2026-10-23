import type { ArbitrageOpportunity } from '../api';
import CollapsePanel from './CollapsePanel';

export type StageFilter = 'all' | 'live' | 'prematch';
export type PairType = 'all' | 'book-book' | 'book-polymarket' | 'book-kalshi' | 'pm-kalshi';
/** Market family: the match winner and each map winner are different bets. */
export type MarketFilter = 'all' | 'match' | 'map';

export interface Filters {
  sports: string[];
  sources: string[];
  minRoi: number;
  sessionOnly: boolean;
  /** all / live / prematch. */
  stage: StageFilter;
  /** Which two kinds of venue the pair must join. */
  pairType: PairType;
  /** Match winner vs per-map winner; «all» mixes them, which can look like a duplicate. */
  market: MarketFilter;
  /**
   * How long the combination must have held before it is shown, in seconds.
   * 0 = show immediately. A signal that disappeared is not tradeable, so this
   * deliberately filters on the stable first-seen time, not on price age.
   */
  confirmSeconds: number;
  /** Only rows the operator starred. */
  favoritesOnly: boolean;
}

export const DEFAULT_FILTERS: Filters = {
  sports: [],
  sources: [],
  minRoi: 0,
  sessionOnly: false,
  stage: 'all',
  pairType: 'all',
  market: 'all',
  confirmSeconds: 0,
  favoritesOnly: false,
};

interface Props {
  filters: Filters;
  onChange: (f: Filters) => void;
  sports: string[];
  /** How many current rows each sport has, for the chip counters. */
  sportCounts: Record<string, number>;
  sources: string[];
  sourceLabels: (id: string) => string;
  onReset: () => void;
}

const STAGES: Array<[string, StageFilter]> = [
  ['Все', 'all'],
  ['LIVE', 'live'],
  ['Прематч', 'prematch'],
];

const PAIR_TYPES: Array<[string, PairType]> = [
  ['Все вилки', 'all'],
  ['БК + БК', 'book-book'],
  ['БК + Polymarket', 'book-polymarket'],
  ['БК + Kalshi', 'book-kalshi'],
  ['Polymarket + Kalshi', 'pm-kalshi'],
];

const CONFIRM: Array<[string, number]> = [
  ['Без ожидания', 0],
  ['от 10 с', 10],
  ['от 30 с', 30],
  ['от 1 мин', 60],
  ['от 2 мин', 120],
];

const MARKETS: Array<[string, MarketFilter]> = [
  ['Все рынки', 'all'],
  ['Победитель матча', 'match'],
  ['Победитель карты', 'map'],
];

const ROI_PRESETS: Array<[string, number]> = [
  ['от 0.5%', 0.5],
  ['от 2%', 2],
  ['от 5%', 5],
  ['от 10%', 10],
  ['🔥 от 20%', 20],
];

export default function FiltersPanel({
  filters,
  onChange,
  sports,
  sportCounts,
  sources,
  sourceLabels,
  onReset,
}: Props) {
  const toggle = (key: 'sports' | 'sources', value: string) => {
    const list = filters[key];
    onChange({
      ...filters,
      [key]: list.includes(value) ? list.filter((v) => v !== value) : [...list, value],
    });
  };

  const active =
    filters.sports.length +
    filters.sources.length +
    (filters.minRoi !== 0 ? 1 : 0) +
    (filters.sessionOnly ? 1 : 0) +
    (filters.stage !== 'all' ? 1 : 0) +
    (filters.pairType !== 'all' ? 1 : 0) +
    (filters.market !== 'all' ? 1 : 0) +
    (filters.confirmSeconds > 0 ? 1 : 0) +
    (filters.favoritesOnly ? 1 : 0);

  return (
    <CollapsePanel
      title="Фильтры"
      className="compact-panel"
      hint={active ? `${active} активно` : 'не заданы'}
      defaultOpen
      right={
        <button className="btn" onClick={onReset} disabled={active === 0}>
          Сбросить
        </button>
      }
    >
      <div className="field-grid">
        <div className="field">
          <label htmlFor="filter-pair-type">Тип вилок</label>
          <select
            id="filter-pair-type"
            className="select"
            value={filters.pairType}
            onChange={(e) => onChange({ ...filters, pairType: e.target.value as PairType })}
          >
            {PAIR_TYPES.map(([label, value]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="filter-market">Рынок</label>
          <select
            id="filter-market"
            className="select"
            value={filters.market}
            onChange={(e) => onChange({ ...filters, market: e.target.value as MarketFilter })}
          >
            {MARKETS.map(([label, value]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </div>

        <div className="field">
          <label>Матчи</label>
          <div className="chips">
            {STAGES.map(([label, value]) => (
              <button
                type="button"
                key={value}
                className={`chip ${filters.stage === value ? 'on' : ''}`}
                onClick={() => onChange({ ...filters, stage: value })}
                aria-pressed={filters.stage === value}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <label>Подтверждается</label>
          <div className="chips">
            {CONFIRM.map(([label, value]) => (
              <button
                type="button"
                key={value}
                className={`chip ${filters.confirmSeconds === value ? 'on' : ''}`}
                onClick={() => onChange({ ...filters, confirmSeconds: value })}
                aria-pressed={filters.confirmSeconds === value}
                title="Сколько секунд вилка должна держаться, чтобы попасть в список"
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <label>Профит, %</label>
          <div className="chips roi-presets">
            {ROI_PRESETS.map(([label, value]) => (
              <button
                type="button"
                key={value}
                className={`chip ${filters.minRoi === value ? 'on' : ''}`}
                onClick={() => onChange({ ...filters, minRoi: value })}
                aria-pressed={filters.minRoi === value}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="range-row">
            <input
              type="range"
              aria-label="Минимальный ROI в процентах"
              min={-10}
              max={30}
              step={0.25}
              value={filters.minRoi}
              onChange={(e) => onChange({ ...filters, minRoi: Number(e.target.value) })}
            />
            <span className={`range-val ${filters.minRoi < 0 ? 'neg' : ''}`}>
              {filters.minRoi.toFixed(2)}
            </span>
          </div>
          <div className="panel-hint">
            {filters.minRoi < 0
              ? 'Показаны и убыточные комбинации (диагностика покрытия)'
              : 'Показывать комбинации с ROI не ниже этого значения'}
          </div>
        </div>

        <div className="field">
          <label>Данные</label>
          <div className="chips">
            <button type="button"
              className={`chip ${filters.sessionOnly ? 'on' : ''}`}
              onClick={() => onChange({ ...filters, sessionOnly: !filters.sessionOnly })}
              aria-pressed={filters.sessionOnly}
            >
              Только браузерные
            </button>
            <button type="button"
              className={`chip ${filters.favoritesOnly ? 'on' : ''}`}
              onClick={() => onChange({ ...filters, favoritesOnly: !filters.favoritesOnly })}
              aria-pressed={filters.favoritesOnly}
            >
              ★ Только избранное
            </button>
          </div>
        </div>

        <div className="field">
          <label>Спорт</label>
          <div className="chips">
            {sports.length === 0 && <span className="panel-hint">нет данных</span>}
            {sports.map((s) => (
              <button type="button"
                key={s}
                className={`chip ${filters.sports.includes(s) ? 'on' : ''}`}
                onClick={() => toggle('sports', s)}
                aria-pressed={filters.sports.includes(s)}
              >
                {s}
                {sportCounts[s] !== undefined && <span className="chip-count">{sportCounts[s]}</span>}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <label>Площадка в комбинации</label>
          <div className="chips">
            {sources.length === 0 && <span className="panel-hint">нет данных</span>}
            {sources.map((s) => (
              <button type="button"
                key={s}
                className={`chip ${filters.sources.includes(s) ? 'on' : ''}`}
                onClick={() => toggle('sources', s)}
                aria-pressed={filters.sources.includes(s)}
              >
                {sourceLabels(s)}
              </button>
            ))}
          </div>
        </div>
      </div>
    </CollapsePanel>
  );
}

/** Markets a user can filter by, derived from the live rows. */
export function marketsOf(rows: ArbitrageOpportunity[]): string[] {
  return [...new Set(rows.map((r) => r.marketType))].sort();
}
