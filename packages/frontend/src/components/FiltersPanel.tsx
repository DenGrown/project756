import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ArbitrageOpportunity } from '../api';
import { ESPORTS_TILES, type EsportsGameFilter } from './EsportsTiles';

export type PairType = 'all' | 'book-book' | 'book-polymarket' | 'book-kalshi' | 'pm-kalshi';
/** Market family: the match winner and each map winner are different bets. */
export type MarketFilter = 'all' | 'match' | 'map';

export interface Filters {
  sources: string[];
  minRoi: number;
  /** Esports discipline selected by the game tiles. */
  esportsGame: EsportsGameFilter;
  /** Which two kinds of venue the pair must join. */
  pairType: PairType;
  /** Match winner vs per-map winner; «all» mixes them, which can look like a duplicate. */
  market: MarketFilter;
}

export const DEFAULT_FILTERS: Filters = {
  sources: [],
  minRoi: 0,
  esportsGame: 'all',
  pairType: 'all',
  market: 'all',
};

const MIN_BANKROLL_USD = 100;

interface Props {
  filters: Filters;
  onChange: (f: Filters) => void;
  sources: string[];
  sourceLabels: (id: string) => string;
  /** Rows that the draft would leave after applying, before paging. */
  resultCount?: (filters: Filters) => number;
  bankroll: number;
  onBankroll: (value: number) => void;
  /** The tour owns keyboard focus while this drawer is shown as a target. */
  focusTrapDisabled?: boolean;
}

const PAIR_TYPES: Array<[string, PairType]> = [
  ['Все вилки', 'all'],
  ['БК + БК', 'book-book'],
  ['БК + Polymarket', 'book-polymarket'],
  ['БК + Kalshi', 'book-kalshi'],
  ['Polymarket + Kalshi', 'pm-kalshi'],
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

function activeFilterCount(filters: Filters): number {
  return (
    filters.sources.length +
    (filters.minRoi !== 0 ? 1 : 0) +
    (filters.esportsGame !== 'all' ? 1 : 0) +
    (filters.pairType !== 'all' ? 1 : 0) +
    (filters.market !== 'all' ? 1 : 0)
  );
}

function sameFilters(a: Filters, b: Filters): boolean {
  return (
    a.minRoi === b.minRoi &&
    a.esportsGame === b.esportsGame &&
    a.pairType === b.pairType &&
    a.market === b.market &&
    a.sources.length === b.sources.length &&
    a.sources.every((source) => b.sources.includes(source))
  );
}

function summaryText(filters: Filters): string {
  const parts: string[] = [];
  if (filters.sources.length > 0) parts.push(`${filters.sources.length} площ.`);
  if (filters.minRoi !== 0) parts.push(`ROI ≥ ${filters.minRoi}%`);
  if (filters.esportsGame !== 'all') {
    parts.push(ESPORTS_TILES.find((tile) => tile.key === filters.esportsGame)?.label ?? filters.esportsGame);
  }
  if (filters.pairType !== 'all') {
    parts.push(PAIR_TYPES.find(([, value]) => value === filters.pairType)?.[0] ?? filters.pairType);
  }
  if (filters.market !== 'all') {
    parts.push(MARKETS.find(([, value]) => value === filters.market)?.[0] ?? filters.market);
  }
  return parts.length > 0 ? parts.join(' · ') : 'Все вилки и площадки';
}

function initials(label: string): string {
  return label
    .split(/[\s.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
}

function VenueLogo({ id, label }: { id: string; label: string }) {
  const [failed, setFailed] = useState(false);

  return (
    <span className="filters-venue-logo" aria-hidden>
      {failed ? (
        <b>{initials(label)}</b>
      ) : (
        <img
          src={`/venues/${id}.png`}
          alt=""
          loading="lazy"
          onError={() => setFailed(true)}
        />
      )}
    </span>
  );
}

export default function FiltersPanel({
  filters,
  onChange,
  sources,
  sourceLabels,
  resultCount,
  bankroll,
  onBankroll,
  focusTrapDisabled = false,
}: Props) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Filters>(filters);
  const [budgetText, setBudgetText] = useState(String(bankroll));
  const [sourceQuery, setSourceQuery] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);

  const active = activeFilterCount(filters);
  const draftActive = activeFilterCount(draft);

  const closeDrawer = useCallback(() => {
    setOpen(false);
    window.setTimeout(() => triggerRef.current?.focus(), 0);
  }, []);

  const openDrawer = () => {
    setDraft(filters);
    setBudgetText(String(bankroll));
    setSourceQuery('');
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return undefined;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusTimer = focusTrapDisabled
      ? null
      : window.setTimeout(() => closeRef.current?.focus(), 0);

    const onKeyDown = (event: KeyboardEvent) => {
      if (focusTrapDisabled) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        closeDrawer();
        return;
      }
      if (event.key !== 'Tab') return;

      const focusables = drawerRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      );
      if (!focusables || focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      if (focusTimer !== null) window.clearTimeout(focusTimer);
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, closeDrawer, focusTrapDisabled]);

  const toggleSource = (value: string) => {
    setDraft((current) => ({
      ...current,
      sources: current.sources.includes(value)
        ? current.sources.filter((source) => source !== value)
        : [...current.sources, value],
    }));
  };

  const selectGame = (key: EsportsGameFilter) => {
    setDraft((current) => ({
      ...current,
      esportsGame: key === 'all' || current.esportsGame === key ? 'all' : key,
    }));
  };

  const normalizeBudget = () => {
    const parsed = Number(budgetText);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setBudgetText(String(bankroll));
      return;
    }
    setBudgetText(String(Math.max(MIN_BANKROLL_USD, Math.round(parsed))));
  };

  const apply = () => {
    const parsed = Number(budgetText);
    const nextBankroll = Number.isFinite(parsed) && parsed > 0
      ? Math.max(MIN_BANKROLL_USD, Math.round(parsed))
      : bankroll;
    onChange({ ...draft, sources: [...draft.sources] });
    if (nextBankroll !== bankroll) onBankroll(nextBankroll);
    closeDrawer();
  };

  const resetDraft = () => {
    setDraft({ ...DEFAULT_FILTERS, sources: [] });
    setBudgetText(String(bankroll));
    setSourceQuery('');
  };

  const parsedBudget = Number(budgetText);
  const budgetChanged =
    Number.isFinite(parsedBudget) &&
    parsedBudget > 0 &&
    Math.max(MIN_BANKROLL_USD, Math.round(parsedBudget)) !== bankroll;
  const dirty = !sameFilters(draft, filters) || budgetChanged;

  const normalizedQuery = sourceQuery.trim().toLowerCase();
  const visibleSources = normalizedQuery
    ? sources.filter((source) =>
      source.toLowerCase().includes(normalizedQuery) ||
      sourceLabels(source).toLowerCase().includes(normalizedQuery),
    )
    : sources;

  const selectedSources = draft.sources.length;
  const preview = resultCount ? resultCount(draft) : null;
  const selectedGames = draft.esportsGame === 'all' ? ESPORTS_TILES.length : 1;

  return (
    <>
      <div className="filters-launch">
        <button
          ref={triggerRef}
          type="button"
          className={`filters-trigger ${active > 0 ? 'has-active' : ''}`}
          onClick={openDrawer}
          aria-haspopup="dialog"
          aria-expanded={open}
          data-tour="filters-trigger"
        >
          <span className="filters-trigger-mark" aria-hidden>⚙</span>
          <span>Фильтры</span>
          <span
            className="filters-trigger-count"
            aria-label={`${active} активных фильтров`}
          >
            {active}
          </span>
        </button>
        <span className="filters-trigger-summary" title="Текущие фильтры">
          {summaryText(filters)}
        </span>
      </div>

      {open && createPortal(
        <div
          className="filters-drawer-layer"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeDrawer();
          }}
        >
          <div
            ref={drawerRef}
            className="filters-drawer"
            role="dialog"
            aria-modal="true"
            aria-labelledby="filters-drawer-title"
          >
            <header className="filters-drawer-head">
              <div className="filters-drawer-title-wrap">
                <div className="filters-eyebrow">Точная настройка</div>
                <h2 id="filters-drawer-title" className="filters-drawer-title">Расширенные фильтры</h2>
                <p className="filters-drawer-sub">
                  {draftActive > 0 ? `${draftActive} активно` : 'Без активных ограничений'}
                  <span aria-hidden> · </span>
                  изменения применятся к ленте только по кнопке
                </p>
              </div>
              <button
                ref={closeRef}
                type="button"
                className="filters-close"
                onClick={closeDrawer}
                aria-label="Закрыть фильтры"
              >
                ×
              </button>
            </header>

            <div className="filters-drawer-body">
              <section className="filters-budget" aria-labelledby="filters-budget-title" data-tour="filters-budget">
                <div className="filters-budget-copy">
                  <h3 id="filters-budget-title" className="filters-budget-title">Бюджет на одну вилку</h3>
                  <p className="filters-budget-text">
                    Общий банк для распределения ставок на все исходы одной вилки.
                    Максимум, а не сумма на каждую площадку.
                  </p>
                </div>
                <div className="filters-budget-control">
                  <label className="filters-budget-field">
                    <span className="filters-currency" aria-hidden>$</span>
                    <input
                      className="filters-budget-input"
                      type="number"
                      min={MIN_BANKROLL_USD}
                      step={100}
                      inputMode="numeric"
                      value={budgetText}
                      onChange={(event) => setBudgetText(event.target.value)}
                      onBlur={normalizeBudget}
                      aria-label="Бюджет на одну вилку в долларах"
                    />
                  </label>
                  <span className="filters-budget-hint">мин. ${MIN_BANKROLL_USD}</span>
                </div>
              </section>

              <section className="filters-section" aria-labelledby="filters-games-title">
                <div className="filters-section-head">
                  <div className="filters-section-heading">
                    <h3 id="filters-games-title" className="filters-section-title">Игры</h3>
                    <span className="filters-section-count">{selectedGames} из {ESPORTS_TILES.length}</span>
                  </div>
                  <button
                    type="button"
                    className="filters-link"
                    onClick={() => setDraft((current) => ({ ...current, esportsGame: 'all' }))}
                    disabled={draft.esportsGame === 'all'}
                  >
                    Выбрать все
                  </button>
                </div>
                <p className="filters-section-help">
                  Одна дисциплина за раз. «Весь киберспорт» или повторное нажатие на выбранную игру снимает ограничение.
                </p>

                <div className="filters-games-grid" role="group" aria-label="Дисциплина киберспорта">
                  {ESPORTS_TILES.map((tile) => {
                    const selected = draft.esportsGame === tile.key;
                    return (
                      <label
                        key={tile.key}
                        className={`filters-game-card ${selected ? 'on' : ''}`}
                        data-game={tile.key}
                        style={{
                          ['--game-from' as string]: tile.from,
                          ['--game-to' as string]: tile.to,
                          ['--game-pastel' as string]: tile.pastel,
                          ['--game-accent' as string]: tile.accent,
                        }}
                      >
                        <input
                          type="checkbox"
                          className="filters-choice-input"
                          checked={selected}
                          onChange={() => selectGame(tile.key)}
                        />
                        <span className="filters-game-glyph" aria-hidden>{tile.glyph}</span>
                        <span className="filters-game-body">
                          <span className="filters-game-name">{tile.label}</span>
                          <span className="filters-game-note">
                            {tile.key === 'all' ? 'Без ограничения' : 'Дисциплина'}
                          </span>
                        </span>
                        <span className="filters-check-ui" aria-hidden>{selected ? '✓' : ''}</span>
                      </label>
                    );
                  })}
                </div>
              </section>

              <section className="filters-section" aria-labelledby="filters-sources-title" data-tour="filters-sources">
                <div className="filters-section-head">
                  <div className="filters-section-heading">
                    <h3 id="filters-sources-title" className="filters-section-title">Поиск только среди выбранных</h3>
                    <span className="filters-section-count">
                      {selectedSources > 0 ? `${selectedSources} из ${sources.length}` : 'все площадки'}
                    </span>
                  </div>
                  {selectedSources > 0 && (
                    <button
                      type="button"
                      className="filters-link"
                      onClick={() => setDraft((current) => ({ ...current, sources: [] }))}
                    >
                      Снять все
                    </button>
                  )}
                </div>
                <p className="filters-section-help">
                  Без выбора показываем все площадки. Отметьте нужные, чтобы оставить связки,
                  где участвует хотя бы одна из них.
                </p>

                <div className="filters-search">
                  <input
                    className="input"
                    type="text"
                    placeholder="Найти площадку"
                    aria-label="Поиск площадки"
                    value={sourceQuery}
                    onChange={(event) => setSourceQuery(event.target.value)}
                  />
                  {sourceQuery && (
                    <button
                      type="button"
                      className="filters-search-clear"
                      onClick={() => setSourceQuery('')}
                      aria-label="Очистить поиск площадок"
                    >
                      ×
                    </button>
                  )}
                </div>

                {sources.length === 0 ? (
                  <p className="filters-empty">нет данных о площадках в текущем цикле</p>
                ) : (
                  <div className="filters-sources-grid">
                    {visibleSources.map((source) => {
                      const label = sourceLabels(source);
                      const selected = draft.sources.includes(source);
                      return (
                        <label
                          key={source}
                          className={`filters-source-card ${selected ? 'on' : ''}`}
                          title={label}
                        >
                          <input
                            type="checkbox"
                            className="filters-choice-input"
                            checked={selected}
                            onChange={() => toggleSource(source)}
                          />
                          <VenueLogo id={source} label={label} />
                          <span className="filters-source-name">{label}</span>
                          <span className="filters-check-ui" aria-hidden>{selected ? '✓' : ''}</span>
                        </label>
                      );
                    })}
                  </div>
                )}
                {sources.length > 0 && visibleSources.length === 0 && (
                  <p className="filters-empty">Площадка не найдена</p>
                )}
              </section>

              <section className="filters-section" aria-labelledby="filters-params-title">
                <div className="filters-section-head">
                  <div className="filters-section-heading">
                    <h3 id="filters-params-title" className="filters-section-title">Параметры вилки</h3>
                  </div>
                </div>

                <div className="filters-params-grid">
                  <div className="field">
                    <label htmlFor="filter-pair-type">Тип вилок</label>
                    <select
                      id="filter-pair-type"
                      className="select"
                      value={draft.pairType}
                      onChange={(event) => setDraft((current) => ({
                        ...current,
                        pairType: event.target.value as PairType,
                      }))}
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
                      value={draft.market}
                      onChange={(event) => setDraft((current) => ({
                        ...current,
                        market: event.target.value as MarketFilter,
                      }))}
                    >
                      {MARKETS.map(([label, value]) => (
                        <option key={value} value={value}>{label}</option>
                      ))}
                    </select>
                  </div>

                  <div className="field filters-roi-field">
                    <span className="filters-field-label">Минимальный ROI</span>
                    <div className="chips roi-presets">
                      {ROI_PRESETS.map(([label, value]) => (
                        <button
                          type="button"
                          key={value}
                          className={`chip ${draft.minRoi === value ? 'on' : ''}`}
                          onClick={() => setDraft((current) => ({ ...current, minRoi: value }))}
                          aria-pressed={draft.minRoi === value}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </section>
            </div>

            <footer className="filters-drawer-footer">
              <button
                type="button"
                className="btn filters-reset"
                onClick={resetDraft}
                disabled={!dirty}
              >
                Сбросить
              </button>
              <button type="button" className="btn primary filters-apply" onClick={apply}>
                Показать результаты <span className="filters-apply-count">· {preview ?? '—'}</span>
              </button>
            </footer>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

/** Markets a user can filter by, derived from the live rows. */
export function marketsOf(rows: ArbitrageOpportunity[]): string[] {
  return [...new Set(rows.map((r) => r.marketType))].sort();
}
