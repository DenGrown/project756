import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  subscribeToStream,
  DEFAULT_THRESHOLDS,
  type ArbitrageOpportunity,
  type CanonicalEvent,
  type EngineThresholds,
  type OddsQuote,
  type ProcessingRunStats,
  type SourceHealth,
} from './api';
import type { Tab } from './components/Sidebar';
import SiteHeader, { type Mode } from './components/SiteHeader';
import SportTiles from './components/SportTiles';
import CollapsePanel from './components/CollapsePanel';
import DataPanel from './components/DataPanel';
import FiltersPanel, { DEFAULT_FILTERS } from './components/FiltersPanel';
import ArbRow from './components/ArbRow';
import ArbDetail from './components/ArbDetail';
import HistoryTable from './components/HistoryTable';
import type { Filters, PairType } from './components/FiltersPanel';

type SortKey = 'roi' | 'freshness' | 'confidence';

/** Venues whose odds come from a browser session rather than an official API. */
const SESSION_SOURCES = new Set(['riobet', 'duel', 'bcgame', 'roobet']);
const PAGE_SIZE = 12;

/** localStorage-backed sets for the star and the hide action. */
function loadIdSet(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

function saveIdSet(key: string, ids: Set<string>): void {
  try {
    localStorage.setItem(key, JSON.stringify([...ids]));
  } catch {
    // Private mode or a full quota: the star is a convenience, never a failure.
  }
}

/**
 * Which two kinds of venue a row joins. Mirrors the reference scanner's
 * "Тип вилок": БК+БК, БК+Polymarket, БК+Kalshi, Polymarket+Kalshi.
 */
function pairTypeOf(row: { legs: Array<{ sourceId: string; oddsType: string }> }): PairType {
  const kinds = new Set<'book' | 'pm' | 'kalshi'>();
  for (const leg of row.legs) {
    if (leg.oddsType === 'contract_price') {
      kinds.add(leg.sourceId === 'kalshi' ? 'kalshi' : 'pm');
    } else {
      kinds.add('book');
    }
  }
  if (kinds.size !== 2) return 'all';
  if (kinds.has('book') && kinds.has('pm')) return 'book-polymarket';
  if (kinds.has('book') && kinds.has('kalshi')) return 'book-kalshi';
  if (kinds.has('pm') && kinds.has('kalshi')) return 'pm-kalshi';
  return 'book-book';
}

/** Short badge label for a venue id. */
function venueLabel(id: string): string {
  const map: Record<string, string> = {
    polymarket: 'Polymarket',
    kalshi: 'Kalshi',
    pinnacle: 'Pinnacle',
    bcgame: 'BC.Game',
    gamdom: 'Gamdom',
    riobet: 'Riobet',
    duel: 'Duel.com',
    roobet: 'Roobet',
    olimpbet: 'Olimpbet',
    pari: 'PARI',
    fonbet: 'Fonbet',
    shuffle: 'Shuffle',
    winline: 'Winline',
    csgopositive: 'CSGOPositive',
    vbet: 'VBet',
  };
  return map[id] ?? id;
}

function formatStart(iso: string | null): string {
  if (!iso || !Number.isFinite(Date.parse(iso))) return 'время н/д';
  return new Date(iso).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export default function App() {
  const [opportunities, setOpportunities] = useState<ArbitrageOpportunity[]>([]);
  const [sources, setSources] = useState<SourceHealth[]>([]);
  const [polyQuotes, setPolyQuotes] = useState<OddsQuote[]>([]);
  const [polyTotal, setPolyTotal] = useState(0);
  const [polyVisible, setPolyVisible] = useState(24);
  const [polyLoading, setPolyLoading] = useState(false);
  const [polyHasMore, setPolyHasMore] = useState(false);
  const [lastRun, setLastRun] = useState<ProcessingRunStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);

  const [tab, setTab] = useState<Tab>('prematch');
  const [sort, setSort] = useState<SortKey>('roi');
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [mode, setMode] = useState<Mode>('novice');
  /**
   * «Новичок» shows only profitable combinations; «Pro» opens the diagnostic
   * range so near-misses and losing coverage are visible, exactly like the
   * reference scanner's mode switch.
   */
  const changeMode = useCallback((next: Mode) => {
    setMode(next);
    setFilters((current) => ({ ...current, minRoi: next === 'pro' ? -10 : 0 }));
  }, []);
  const [favorites, setFavorites] = useState<Set<string>>(() => loadIdSet('p756:favorites'));
  const [hidden, setHidden] = useState<Set<string>>(() => loadIdSet('p756:hidden'));

  useEffect(() => saveIdSet('p756:favorites', favorites), [favorites]);
  useEffect(() => saveIdSet('p756:hidden', hidden), [hidden]);

  const toggleFavorite = useCallback((id: string) => {
    setFavorites((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const hideRow = useCallback((id: string) => {
    setHidden((current) => new Set(current).add(id));
  }, []);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  /** Combination whose detail sheet (order book, volumes, sizing) is open. */
  const [detailId, setDetailId] = useState<string | null>(null);
  /** Floors reported by the API; the UI re-applies them when it sorts/filters. */
  const [thresholds, setThresholds] = useState<EngineThresholds>(DEFAULT_THRESHOLDS);

  // Deduplicated events and the pairs that need an operator decision.
  const [events, setEvents] = useState<CanonicalEvent[]>([]);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [eventsQuery, setEventsQuery] = useState('');
  const [eventsSport, setEventsSport] = useState('all');

  const [matches, setMatches] = useState<CanonicalEvent[]>([]);
  const [matchesLoading, setMatchesLoading] = useState(false);
  const [matchesError, setMatchesError] = useState<string | null>(null);
  const [matchesFallback, setMatchesFallback] = useState(false);
  const [reviewing, setReviewing] = useState<string | null>(null);

  // Tracks the previous ROI so the history strip can show deltas.
  const previousRoi = useRef<Map<string, number>>(new Map());
  const polyRun = useRef<string | null>(null);
  const [deltas, setDeltas] = useState<Map<string, number>>(new Map());

  const [runningCycle, setRunningCycle] = useState(false);

  const load = useCallback(async () => {
    try {
      const [arb, src, poly, oddsStats] = await Promise.all([
        // Max the API allows: the ROI slider can reach -10%, so rows below the
        // default threshold must still be present for client-side filtering.
        api.arbitrageWithThresholds({ limit: '2000', sort: 'roi' }),
        api.sources(),
        api.odds('polymarket').catch(() => []),
        api.oddsCount('polymarket').catch(() => null),
      ]);
      setOpportunities(arb.rows);
      setThresholds(arb.thresholds);
      setSources(src);
      setPolyQuotes(poly);
      setPolyTotal(oddsStats ?? poly.length);
      setPolyHasMore((oddsStats ?? poly.length) > poly.length);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reach the API');
    } finally {
      setLoading(false);
    }
  }, []);

  /**
   * Ask the backend to run a cycle immediately, bypassing per-source rate
   * limits, then re-read the results.
   */
  const onRunNow = useCallback(async () => {
    setRunningCycle(true);
    try {
      await api.runCycle();
      await load();
    } catch {
      /* the banner already reports API failures */
    } finally {
      setRunningCycle(false);
    }
  }, [load]);

  const showMorePoly = useCallback(async () => {
    if (polyVisible < polyQuotes.length) {
      setPolyVisible((count) => count + 24);
      return;
    }
    setPolyLoading(true);
    try {
      const next = await api.odds('polymarket', 500, polyQuotes.length);
      setPolyQuotes((current) => [...current, ...next]);
      setPolyVisible((count) => count + 24);
      setPolyHasMore(polyQuotes.length + next.length < polyTotal);
    } catch {
      setError('Не удалось загрузить следующую страницу котировок Polymarket');
    } finally {
      setPolyLoading(false);
    }
  }, [polyQuotes.length, polyTotal, polyVisible]);

  const loadEvents = useCallback(async () => {
    setEventsLoading(true);
    try {
      setEvents(await api.events());
      setEventsError(null);
    } catch (err) {
      setEventsError(err instanceof Error ? err.message : 'Не удалось загрузить события');
    } finally {
      setEventsLoading(false);
    }
  }, []);

  const loadMatches = useCallback(async () => {
    setMatchesLoading(true);
    try {
      setMatches(await api.matches());
      setMatchesFallback(false);
      setMatchesError(null);
    } catch {
      // /api/matches may not be deployed yet: fall back to the raw event list
      // and let the operator review what the matcher produced.
      try {
        setMatches(await api.events());
        setMatchesFallback(true);
        setMatchesError(null);
      } catch (err) {
        setMatchesError(err instanceof Error ? err.message : 'Не удалось загрузить сопоставления');
      }
    } finally {
      setMatchesLoading(false);
    }
  }, []);

  const restartCollector = useCallback(async (id: string) => {
    await api.restartCollector(id);
  }, []);

  const onReview = useCallback(async (id: string, decision: 'confirmed' | 'rejected') => {
    setReviewing(id);
    try {
      const updated = await api.reviewMatch(id, decision);
      setMatches((list) => list.map((ev) => (ev.id === id ? updated : ev)));
      setMatchesError(null);
    } catch (err) {
      setMatchesError(err instanceof Error ? err.message : 'Не удалось сохранить решение');
    } finally {
      setReviewing(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (tab === 'events') void loadEvents();
    if (tab === 'matching') void loadMatches();
  }, [tab, loadEvents, loadMatches]);

  useEffect(() => {
    setStreaming(true);
    const unsubscribe = subscribeToStream((payload) => {
      setOpportunities(payload.opportunities);
      setSources(payload.sources);
      setLastRun(payload.lastRun);
      setStreaming(false);
      const runId = payload.lastRun?.finishedAt ?? null;
      if (runId && runId !== polyRun.current) {
        polyRun.current = runId;
        setPolyVisible(24);
        void Promise.all([api.odds('polymarket'), api.oddsCount('polymarket')]).then(([quotes, total]) => {
          setPolyQuotes(quotes);
          setPolyTotal(total);
          setPolyHasMore(total > quotes.length);
        }).catch(() => undefined);
      }
    });
    return () => {
      unsubscribe();
      setStreaming(false);
    };
  }, []);

  // Compute ROI deltas whenever the dataset changes.
  useEffect(() => {
    const next = new Map<string, number>();
    for (const opp of opportunities) {
      const before = previousRoi.current.get(opp.id);
      if (before !== undefined && before !== opp.grossRoiPercent) {
        next.set(opp.id, opp.grossRoiPercent - before);
      }
      previousRoi.current.set(opp.id, opp.grossRoiPercent);
    }
    setDeltas(next);
  }, [opportunities]);

  // Live (in-play) and prematch rows are separate groups: prematch omits
  // `isLive` or sets it false, so anything not explicitly live stays prematch.
  const liveOpportunities = useMemo(
    () => opportunities.filter((o) => o.isLive === true),
    [opportunities],
  );
  const prematchOpportunities = useMemo(
    () => opportunities.filter((o) => !o.isLive),
    [opportunities],
  );
  /** The dataset the filters/search/sort + history operate on for the active tab. */
  const baseOpportunities = tab === 'live' ? liveOpportunities : prematchOpportunities;

  /** Combination whose detail sheet is open; kept by id so live updates flow in. */
  const detailOpp = useMemo(
    () => (detailId ? opportunities.find((o) => o.id === detailId) ?? null : null),
    [opportunities, detailId],
  );

  useEffect(() => {
    if (!detailId) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDetailId(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [detailId]);

  /** Newest live price: the smallest price age across live rows, when known. */
  const liveFreshness = useMemo(() => {
    const ages = liveOpportunities
      .map((o) => o.oldestLegAgeSeconds)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    return ages.length > 0 ? Math.min(...ages) : null;
  }, [liveOpportunities]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();

    let rows = baseOpportunities.filter((o) => {
      // A trade that is profitable before taker fees but negative after them is
      // not an opportunity, so the slider compares the fee-adjusted figure.
      const roi = o.netRoiPercent ?? o.grossRoiPercent;
      if (hidden.has(o.id)) return false;
      if (filters.favoritesOnly && !favorites.has(o.id)) return false;
      if (q && !o.eventTitle.toLowerCase().includes(q) && !o.sport.toLowerCase().includes(q)) {
        return false;
      }
      if (roi < filters.minRoi) return false;
      if (filters.stage === 'live' && !o.isLive) return false;
      if (filters.stage === 'prematch' && o.isLive) return false;
      if (filters.pairType !== 'all' && pairTypeOf(o) !== filters.pairType) return false;
      if (filters.market === 'match' && !o.marketType.startsWith('match_winner')) return false;
      if (filters.market === 'map' && o.marketType !== 'map_winner') return false;
      /*
       * "Confirmed for N seconds" reads the stable first-seen time, not the
       * price age: an arb that just appeared has fresh prices but no proof that
       * it lasts long enough to act on.
       */
      if (filters.confirmSeconds > 0) {
        const heldFor = (Date.now() - Date.parse(o.detectedAt)) / 1000;
        if (!Number.isFinite(heldFor) || heldFor < filters.confirmSeconds) return false;
      }
      if (filters.sports.length && !filters.sports.includes(o.sport)) return false;
      if (
        filters.sources.length &&
        !o.legs.some((l) => filters.sources.includes(l.sourceId))
      ) {
        return false;
      }
      if (filters.sessionOnly && !o.legs.some((l) => SESSION_SOURCES.has(l.sourceId))) return false;
      return true;
    });

    rows = [...rows].sort((a, b) => {
      if (sort === 'freshness') {
        return (a.oldestLegAgeSeconds ?? 0) - (b.oldestLegAgeSeconds ?? 0);
      }
      if (sort === 'confidence') return b.confidence - a.confidence;
      const roi = (o: ArbitrageOpportunity) => o.netRoiPercent ?? o.grossRoiPercent;
      // Mirror the engine: a mixed bookmaker/contract pair above the plausibility
      // ceiling is usually two different markets, so it is kept but ranked after
      // everything credible instead of heading the list.
      const implausible = (o: ArbitrageOpportunity): number => {
        const mixed = o.legs.some((l) => l.oddsType === 'contract_price')
          && o.legs.some((l) => l.oddsType !== 'contract_price');
        return mixed && roi(o) > thresholds.mixedMaxPlausibleRoiPercent ? 1 : 0;
      };
      const rank = implausible(a) - implausible(b);
      if (rank !== 0) return rank;
      return roi(b) - roi(a);
    });

    return rows;
  }, [baseOpportunities, query, filters, sort, thresholds, favorites, hidden]);

  const totals = useMemo(() => ({ total: filtered.length }), [filtered]);
  const actualArbs = useMemo(
    () => prematchOpportunities.filter((o) =>
      (o.netRoiPercent ?? o.grossRoiPercent) > 0 && !o.isPreliminary).length,
    [prematchOpportunities],
  );
  const arbCount = useMemo(
    () => prematchOpportunities.filter((o) => o.grossRoiPercent > 0).length,
    [prematchOpportunities],
  );
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [query, filters, sort, tab]);

  const toggleFilterList = (key: 'sports' | 'sources', value: string) => {
    setFilters((f) => {
      const list = f[key];
      return {
        ...f,
        [key]: list.includes(value) ? list.filter((v) => v !== value) : [...list, value],
      };
    });
  };

  const sportsPresent = useMemo(
    () => [...new Set(baseOpportunities.map((o) => o.sport))].sort(),
    [baseOpportunities],
  );
  /** How many current rows each sport has, for the chip counters. */
  const sportCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const row of baseOpportunities) counts[row.sport] = (counts[row.sport] ?? 0) + 1;
    return counts;
  }, [baseOpportunities]);
  const sourcesPresent = useMemo(
    () => [...new Set(baseOpportunities.flatMap((o) => o.legs.map((l) => l.sourceId)))].sort(),
    [baseOpportunities],
  );

  /** Fallback link for a leg with no direct event URL: the venue home page. */
  const venueUrl = useCallback(
    (id: string) => sources.find((s) => s.sourceId === id)?.baseUrl ?? null,
    [sources],
  );

  const eventSports = useMemo(
    () => [...new Set(events.map((e) => e.sport))].sort(),
    [events],
  );
  const filteredEvents = useMemo(() => {
    const q = eventsQuery.trim().toLowerCase();
    return events.filter((ev) => {
      if (eventsSport !== 'all' && ev.sport !== eventsSport) return false;
      if (!q) return true;
      return (
        ev.participants.some((p) => p.toLowerCase().includes(q)) ||
        ev.titles.some((t) => t.toLowerCase().includes(q)) ||
        (ev.league ?? '').toLowerCase().includes(q)
      );
    });
  }, [events, eventsQuery, eventsSport]);

  /** Only pairs that are either cross-venue or flagged for a human. */
  const reviewableMatches = useMemo(
    () => matches.filter((ev) => ev.externalRefs.length > 1 || ev.reviewStatus === 'needs_review'),
    [matches],
  );

  const connectedCount = sources.filter((s) => s.status === 'connected').length;

  const pageMeta = useMemo(() => {
    switch (tab) {
      case 'events':
        return {
          kicker: 'Единая база событий',
          title: 'События',
          sub: `${events.length} нормализованных · ${eventSports.length} видов спорта`,
        };
      case 'matching':
        return {
          kicker: 'Ручная проверка пар',
          title: 'Сопоставления',
          sub: `${reviewableMatches.length} требуют решения`,
        };
      case 'sources':
        return {
          kicker: 'Состояние сбора',
          title: 'Источники',
          sub: `${connectedCount} из ${sources.length} на связи`,
        };
      case 'history':
        return {
          kicker: 'Журнал обнаружений',
          title: 'История',
          sub: 'последние обновления ROI',
        };
      case 'live':
        return {
          kicker: 'Лайв-котировки / в игре',
          title: 'Лайв',
          sub: `${liveOpportunities.length} комбинаций · свежесть ${liveFreshness !== null ? `${Math.round(liveFreshness)} с` : 'н/д'}`,
        };
      default:
        return {
          kicker: 'Прематч / аналитика',
          title: 'Спортивные вилки',
          sub: `${actualArbs} подтверждённых · ${prematchOpportunities.length - actualArbs} предварительных и диагностических`,
        };
    }
  }, [tab, events.length, eventSports.length, reviewableMatches.length, connectedCount, sources.length, actualArbs, prematchOpportunities.length, liveOpportunities.length, liveFreshness]);

  return (
    <div className="app">
      <SiteHeader
        tab={tab}
        onNavigate={setTab}
        mode={mode}
        onMode={changeMode}
        streaming={streaming}
        running={loading || runningCycle}
        onRefresh={onRunNow}
        lastRun={lastRun}
        arbCount={arbCount}
        liveCount={liveOpportunities.length}
        sourceCount={sources.length}
      />

      <main className="main">
        <div className="scroll">
          {error && (
            <div className="banner">
              <span>⚠</span>
              <span>API unreachable — {error}. Is the backend running on port 4000?</span>
              <button className="btn" onClick={() => void load()}>
                Retry
              </button>
            </div>
          )}

          <div className="page-head">
            <div>
              <div className="page-kicker">{pageMeta.kicker}</div>
              <div className="page-title">{pageMeta.title}</div>
              <div className="page-sub">{pageMeta.sub}</div>
            </div>
          </div>

          <DataPanel sources={sources} lastRun={lastRun} onRunNow={onRunNow} running={runningCycle} />

          {(tab === 'prematch' || tab === 'live' || tab === 'history') && (
            <SportTiles
              rows={baseOpportunities}
              selected={filters.sports}
              onToggle={(sport) => toggleFilterList('sports', sport)}
            />
          )}

          {(tab === 'prematch' || tab === 'live' || tab === 'history') && (
            <FiltersPanel
              filters={filters}
              onChange={setFilters}
              sports={sportsPresent}
              sportCounts={sportCounts}
              sources={sourcesPresent}
              sourceLabels={venueLabel}
              onReset={() => setFilters(DEFAULT_FILTERS)}
            />
          )}

          {(tab === 'prematch' || tab === 'live' || tab === 'history') && <CollapsePanel
            key={`combinations-${tab}`}
            className="opportunities-panel"
            title={tab === 'history' ? 'Комбинации' : tab === 'live' ? 'Лайв' : 'Актуальные вилки'}
            hint={tab === 'live'
              ? `${liveOpportunities.length} комбинаций${liveFreshness !== null ? ` · свежесть ${Math.round(liveFreshness)} с` : ''}`
              : `${totals.total} по фильтрам`}
            defaultOpen={tab !== 'history'}
            right={<button className="btn" onClick={() => setTab('history')}>История за 10 минут</button>}
          >
            {tab === 'live' && (
              <div className="live-notice">
                <b>Лайв-цены живут секунды.</b> Это отдельная группа от прематча: котировки в игре обновляются
                на порядок быстрее, могут исчезнуть между циклами и не попадают в список «Актуальные вилки».
              </div>
            )}

            <div className="results-bar">
              <span className="results-count">
                По фильтрам <b>{totals.total}</b> из <b>{baseOpportunities.length}</b>
              </span>

              <div className="search">
                <input
                  className="input"
                  placeholder="Поиск события..."
                  aria-label="Поиск события или вида спорта"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>

              <div className="sort-group">
                {(
                  [
                    ['roi', 'ROI'],
                    ['freshness', 'Свежесть'],
                    ['confidence', 'Уверенность'],
                  ] as Array<[SortKey, string]>
                ).map(([key, label]) => (
                  <button
                    key={key}
                    className={`sort-btn ${sort === key ? 'on' : ''}`}
                    onClick={() => setSort(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="rows">
              {loading && filtered.length === 0 && <div className="empty">Загрузка данных…</div>}

              {!loading && filtered.length === 0 && (
                <div className="empty">
                  <strong>Совпадений нет</strong>
                  <span>
                    {baseOpportunities.length > 0
                      ? 'Попробуйте снизить минимальный ROI или изменить фильтры.'
                      : 'Дождитесь первого цикла сбора данных или проверьте источники.'}
                  </span>
                </div>
              )}

              <div className="cards-grid">
              {filtered.slice(0, visibleCount).map((opp) => (
                <ArbRow
                  key={opp.id}
                  opp={opp}
                  delta={deltas.get(opp.id)}
                  venueLabel={venueLabel}
                  venueUrl={venueUrl}
                  minVolumeUsd={thresholds.minPredictionMarketVolumeUsd}
                  onOpen={() => setDetailId(opp.id)}
                  isFavorite={favorites.has(opp.id)}
                  onFavorite={() => toggleFavorite(opp.id)}
                  onHide={() => hideRow(opp.id)}
                />
              ))}
              {filtered.length > PAGE_SIZE && (
                <div className="results-footer">
                  <span>Показано {Math.min(visibleCount, filtered.length)} из {filtered.length}</span>
                  {visibleCount < filtered.length && (
                    <button className="btn" onClick={() => setVisibleCount((n) => n + PAGE_SIZE)}>
                      Показать ещё {Math.min(PAGE_SIZE, filtered.length - visibleCount)}
                    </button>
                  )}
                </div>
              )}
              </div>
            </div>
          </CollapsePanel>}

          {tab === 'prematch' && <CollapsePanel title="Котировки Polymarket" hint={`${polyTotal} прематч-котировок`} defaultOpen={false}>
            <div className="poly-note">Контрактные цены показаны отдельно от ставок букмекеров; эквивалент = выплата / цена доли. Для смешанных комбинаций используется стоимость единицы выплаты. Комиссии и правила расчёта требуют проверки.</div>
            <div className="poly-quotes">
              {polyQuotes.length === 0 && <div className="empty">Спортивных котировок Polymarket пока нет в текущем цикле.</div>}
              {polyQuotes.slice(0, polyVisible).map((quote) => {
                const slug = typeof quote.raw.metadata?.slug === 'string' ? quote.raw.metadata.slug : null;
                const href = quote.eventUrl ?? (slug ? `https://polymarket.com/event/${slug}` : null);
                return (
                  <div className="poly-quote" key={quote.id}>
                    {href ? (
                      <a className="poly-event" href={href} target="_blank" rel="noreferrer" title={quote.raw.rawEventTitle}>
                        {quote.raw.rawEventTitle}
                      </a>
                    ) : (
                      <span className="poly-event" title={quote.raw.rawEventTitle}>{quote.raw.rawEventTitle}</span>
                    )}
                    <span className="poly-outcome">{quote.raw.rawOutcomeLabel}</span>
                    <span className="poly-price">${quote.contractPrice?.toFixed(3) ?? String(quote.raw.rawValue)}</span>
                    <span className="poly-equivalent">{quote.contractPrice && quote.contractPayout
                      ? `экв. ${(quote.contractPayout / quote.contractPrice).toFixed(2)}` : '—'}</span>
                    <span className="poly-start">{formatStart(typeof quote.raw.metadata?.startTime === 'string'
                      ? quote.raw.metadata.startTime
                      : null)}</span>
                  </div>
                );
              })}
              {(polyVisible < polyQuotes.length || polyHasMore) && (
                <div className="results-footer">
                  <span>Показано {Math.min(polyVisible, polyQuotes.length)} из {polyTotal}</span>
                  <button className="btn" disabled={polyLoading} onClick={() => void showMorePoly()}>
                    {polyLoading ? 'Загрузка…' : 'Показать ещё'}
                  </button>
                </div>
              )}
            </div>
          </CollapsePanel>}

          {(tab === 'prematch' || tab === 'live' || tab === 'history') && <CollapsePanel key={`history-${tab}`} title="История изменений" hint="последние обновления ROI" defaultOpen={tab === 'history'}>
            <HistoryTable opportunities={filtered} venueLabel={venueLabel} />
          </CollapsePanel>}

          {tab === 'events' && (
            <EventsPanel
              events={filteredEvents}
              total={events.length}
              loading={eventsLoading}
              error={eventsError}
              query={eventsQuery}
              sport={eventsSport}
              sports={eventSports}
              onQuery={setEventsQuery}
              onSport={setEventsSport}
              onReload={() => void loadEvents()}
            />
          )}

          {tab === 'matching' && (
            <MatchingPanel
              matches={reviewableMatches}
              loading={matchesLoading}
              error={matchesError}
              fallback={matchesFallback}
              reviewing={reviewing}
              onReview={(id, decision) => void onReview(id, decision)}
              onReload={() => void loadMatches()}
            />
          )}

          {tab === 'sources' && <SourceDetail sources={sources} onRestart={restartCollector} />}
        </div>
      </main>

      {detailOpp && (
        <ArbDetail
          opp={detailOpp}
          venueLabel={venueLabel}
          onClose={() => setDetailId(null)}
        />
      )}
    </div>
  );
}

interface EventsPanelProps {
  events: CanonicalEvent[];
  total: number;
  loading: boolean;
  error: string | null;
  query: string;
  sport: string;
  sports: string[];
  onQuery: (value: string) => void;
  onSport: (value: string) => void;
  onReload: () => void;
}

function EventsPanel({
  events,
  total,
  loading,
  error,
  query,
  sport,
  sports,
  onQuery,
  onSport,
  onReload,
}: EventsPanelProps) {
  return (
    <CollapsePanel
      className="opportunities-panel"
      title="События"
      hint={`${events.length} из ${total}`}
      defaultOpen
      right={<button className="btn" onClick={onReload} disabled={loading}>{loading ? 'Загрузка…' : 'Обновить'}</button>}
    >
      <div className="results-bar">
        <div className="search">
          <input
            className="input"
            placeholder="Поиск участника, лиги, заголовка…"
            aria-label="Поиск события"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
          />
        </div>
        <div className="chips">
          <button type="button" className={`chip ${sport === 'all' ? 'on' : ''}`} onClick={() => onSport('all')}>
            Все виды
          </button>
          {sports.map((s) => (
            <button
              type="button"
              key={s}
              className={`chip ${sport === s ? 'on' : ''}`}
              onClick={() => onSport(s)}
              aria-pressed={sport === s}
            >
              {s}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="banner" style={{ margin: 12 }}>
          <span>⚠</span>
          <span>{error}</span>
        </div>
      )}
      {loading && events.length === 0 && <div className="empty">Загрузка событий…</div>}
      {!loading && !error && events.length === 0 && (
        <div className="empty">
          <strong>Событий нет</strong>
          <span>Дождитесь первого цикла сбора или измените фильтр.</span>
        </div>
      )}

      {events.map((ev) => (
        <div className="event-row" key={ev.id}>
          <div className="event-main">
            <div className="ev-name" title={ev.titles.join(' | ') || ev.id}>
              {ev.participants.length > 0 ? ev.participants.join(' — ') : (ev.titles[0] ?? ev.id)}
            </div>
            <div className="event-sources">
              {ev.externalRefs.length > 0
                ? ev.externalRefs.map((r) => venueLabel(r.sourceId)).join(' + ')
                : 'источник н/д'}
            </div>
          </div>
          <div className="event-titles" title={ev.titles.join(' | ')}>
            {ev.titles.join(' · ') || '—'}
          </div>
          <div className="event-meta">
            <span className="mono">{ev.sport}</span>
            <span className="mono">{formatStart(ev.startTime)}</span>
            <span className="mono" title="Уверенность сопоставления">{Math.round(ev.confidence * 100)}%</span>
            <span className={`tag ${ev.reviewStatus === 'needs_review' ? 'warn' : ''}`}>{ev.reviewStatus}</span>
          </div>
        </div>
      ))}
    </CollapsePanel>
  );
}

interface MatchingPanelProps {
  matches: CanonicalEvent[];
  loading: boolean;
  error: string | null;
  fallback: boolean;
  reviewing: string | null;
  onReview: (id: string, decision: 'confirmed' | 'rejected') => void;
  onReload: () => void;
}

function MatchingPanel({
  matches,
  loading,
  error,
  fallback,
  reviewing,
  onReview,
  onReload,
}: MatchingPanelProps) {
  return (
    <CollapsePanel
      className="opportunities-panel"
      title="Сопоставления"
      hint={`${matches.length} к проверке`}
      defaultOpen
      right={<button className="btn" onClick={onReload} disabled={loading}>{loading ? 'Загрузка…' : 'Обновить'}</button>}
    >
      {fallback && (
        <div className="poly-note">
          Эндпоинт <b>/api/matches</b> недоступен — показаны события из <b>/api/events</b>. Решения по паре могут не сохраниться на сервере.
        </div>
      )}
      {error && (
        <div className="banner" style={{ margin: 12 }}>
          <span>⚠</span>
          <span>{error}</span>
        </div>
      )}
      {loading && matches.length === 0 && <div className="empty">Загрузка сопоставлений…</div>}
      {!loading && matches.length === 0 && (
        <div className="empty">
          <strong>Нет пар к проверке</strong>
          <span>Все события сопоставлены автоматически или список ещё не построен.</span>
        </div>
      )}

      {matches.map((ev) => (
        <div className="match-row" key={ev.id}>
          <div className="match-main">
            <div className="ev-name" title={ev.titles.join(' | ') || ev.id}>
              {ev.participants.length > 0 ? ev.participants.join(' — ') : (ev.titles[0] ?? ev.id)}
            </div>
            <div className="match-titles">
              {ev.titles.map((t, i) => <div key={i}>· {t}</div>)}
            </div>
          </div>
          <div className="match-meta">
            <div className="match-sources">
              {ev.externalRefs.map((r) => venueLabel(r.sourceId)).join(' + ') || 'источник н/д'}
            </div>
            <div className="match-reason" title={ev.matchReason}>{ev.matchReason || 'причина н/д'}</div>
            <div className="mono">Уверенность {Math.round(ev.confidence * 100)}%</div>
            <span className={`tag ${ev.reviewStatus === 'needs_review' ? 'warn' : ''}`}>{ev.reviewStatus}</span>
          </div>
          <div className="match-actions">
            <button
              className="btn primary"
              disabled={reviewing === ev.id || ev.reviewStatus === 'confirmed'}
              onClick={() => onReview(ev.id, 'confirmed')}
            >
              Подтвердить пару
            </button>
            <button
              className="btn"
              disabled={reviewing === ev.id || ev.reviewStatus === 'rejected'}
              onClick={() => onReview(ev.id, 'rejected')}
            >
              Разъединить
            </button>
          </div>
        </div>
      ))}
    </CollapsePanel>
  );
}

function SourceDetail({
  sources,
  onRestart,
}: {
  sources: SourceHealth[];
  onRestart: (id: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const restart = async (id: string) => {
    setBusy(id);
    setNotice(null);
    try {
      await onRestart(id);
      setNotice(`Запрос на перезапуск воркера ${venueLabel(id)} отправлен`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Не удалось перезапустить воркер');
    } finally {
      setBusy(null);
    }
  };

  return (
    <CollapsePanel title="Состояние источников" hint={`${sources.length} зарегистрировано`} defaultOpen>
      {notice && <div className="poly-note">{notice}</div>}
      <div className="rows">
        {sources.map((s) => (
          <div key={s.sourceId} className="source-row">
            <div className="source-name">
              <div className="ev-name">{s.displayName}</div>
              <div className="ev-tags">
                <span className="tag">{s.kind}</span>
              </div>
            </div>
            <div className="source-reason">{s.statusReason}</div>
            <div className="source-status">
              <span className={`dot ${s.status}`} />
              <span>{s.status === 'connected' ? 'Работает' : s.status === 'degraded' ? 'Ошибка' : s.status === 'mock' ? 'Демо' : 'Отключён'}</span>
              <span className="source-count">{s.quotesLastRun} котир.</span>
              <span className="source-count" title="Задержка последнего успешного опроса">
                {s.latencyMs !== null ? `${s.latencyMs} мс` : '— мс'}
              </span>
              <button
                className="btn"
                disabled={busy === s.sourceId}
                onClick={() => void restart(s.sourceId)}
              >
                {busy === s.sourceId ? 'Запуск…' : 'Перезапустить воркер'}
              </button>
            </div>
          </div>
        ))}
      </div>
    </CollapsePanel>
  );
}
