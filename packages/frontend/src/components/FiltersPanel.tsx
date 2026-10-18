import type { ArbitrageOpportunity } from '../api';
import CollapsePanel from './CollapsePanel';

export interface Filters {
  sports: string[];
  sources: string[];
  minRoi: number;
  sessionOnly: boolean;
}

interface Props {
  filters: Filters;
  onChange: (f: Filters) => void;
  sports: string[];
  sources: string[];
  sourceLabels: (id: string) => string;
  onReset: () => void;
}

export default function FiltersPanel({
  filters,
  onChange,
  sports,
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
    (filters.sessionOnly ? 1 : 0);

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
          <label>Минимальный ROI, %</label>
          <div className="range-row">
            <input
              type="range"
              aria-label="Минимальный ROI в процентах"
              min={-10}
              max={10}
              step={0.25}
              value={filters.minRoi}
              onChange={(e) => onChange({ ...filters, minRoi: Number(e.target.value) })}
            />
            <span className={`range-val ${filters.minRoi < 0 ? 'neg' : ''}`}>
              {filters.minRoi.toFixed(2)}
            </span>
          </div>
          <div className="chips roi-presets">
            {(
              [
                ['Все (от -10%)', -10],
                ['Околонулевые (от -2%)', -2],
                ['Только вилки (> 0%)', 0],
              ] as Array<[string, number]>
            ).map(([label, value]) => (
              <button
                type="button"
                key={label}
                className={`chip ${filters.minRoi === value ? 'on' : ''}`}
                onClick={() => onChange({ ...filters, minRoi: value })}
                aria-pressed={filters.minRoi === value}
              >
                {label}
              </button>
            ))}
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
          </div>
        </div>

        <div className="field">
          <label>Вид спорта</label>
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
