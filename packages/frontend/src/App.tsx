import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  ApiError,
  subscribeToStream,
  type ArbitrageOpportunity,
  type CanonicalEvent,
  type DisplayCurrency,
  type OddsQuote,
  type ProcessingRunStats,
  type SourceHealth,
  type UsdRubRate,
  type AuthUser,
  type PinnedDetail,
  type SourceCatalogEntry,
  type LiveStatusResponse,
} from './api';
import type { Tab } from './components/Sidebar';
import SiteHeader from './components/SiteHeader';
import CollapsePanel from './components/CollapsePanel';
import DataPanel from './components/DataPanel';
import FiltersPanel, { DEFAULT_FILTERS } from './components/FiltersPanel';
import EsportsTiles, { esportsGameOf } from './components/EsportsTiles';
import ArbRow from './components/ArbRow';
import ArbDetail from './components/ArbDetail';
import PinnedTable from './components/PinnedTable';
import OnboardingTour, { isTourCompleted } from './components/OnboardingTour';
import type { Filters, PairType } from './components/FiltersPanel';
import { venueLabel } from './venueMeta';
import { getStreamSeenAt, setStreamSeenAt } from './streamClock';
import { parseResultsView, RESULTS_VIEW_STORAGE_KEY, type ResultsView } from './resultsView';

type SortKey = 'roi' | 'freshness' | 'confidence';

const PAGE_SIZE = 12;
/** Live rows older than this are hidden even before the next scheduler cycle. */
const LIVE_MAX_AGE_SECONDS = 45;
const MIN_BANKROLL_USD = 100;
const DEFAULT_BANKROLL_USD = 100;
/** Versioned key so the old $1000 default does not stick for existing users. */
const BANKROLL_STORAGE_KEY = 'p756:bankroll:v2';
type Theme = 'dark' | 'light';

function loadBankroll(): number {
  try {
    const parsed = Number(localStorage.getItem(BANKROLL_STORAGE_KEY));
    return Number.isFinite(parsed) && parsed >= MIN_BANKROLL_USD
      ? Math.round(parsed)
      : DEFAULT_BANKROLL_USD;
  } catch {
    return DEFAULT_BANKROLL_USD;
  }
}

function loadTheme(): Theme {
  try {
    const value = localStorage.getItem('p756:theme') === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = value;
    return value;
  } catch {
    return 'dark';
  }
}

function loadSound(): boolean {
  try {
    return localStorage.getItem('p756:sound') !== '0';
  } catch {
    return true;
  }
}

function loadResultsView(): ResultsView {
  try {
    return parseResultsView(localStorage.getItem(RESULTS_VIEW_STORAGE_KEY));
  } catch {
    return 'grid';
  }
}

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

const PINNED_STORAGE_KEY = 'p756:pinned:v1';

interface PinnedSnapshot {
  opp: ArbitrageOpportunity;
  savedAt: string;
}

/**
 * Identity of the actual bets in a pinned row. Prices and ROI may change, but
 * the bookmaker/outcome/side selection must stay exactly what the operator
 * pinned. The backend uses the same signature.
 */
function legSignatureOf(opp: Pick<ArbitrageOpportunity, 'legs'>): string {
  return JSON.stringify(
    (opp.legs ?? [])
      .map((leg) => [leg.sourceId, leg.outcomeId, leg.side])
      .sort((a, b) => {
        const left = a.join('\0');
        const right = b.join('\0');
        return left < right ? -1 : left > right ? 1 : 0;
      }),
  );
}

function samePinnedLegs(a: Pick<ArbitrageOpportunity, 'legs'>, b: Pick<ArbitrageOpportunity, 'legs'>): boolean {
  return legSignatureOf(a) === legSignatureOf(b);
}

function loadPinnedSnapshots(): Map<string, PinnedSnapshot> {
  try {
    const raw = localStorage.getItem(PINNED_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return new Map();
    const out = new Map<string, PinnedSnapshot>();
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const candidate = item as Partial<PinnedSnapshot>;
      if (!candidate.opp || typeof candidate.opp.id !== 'string') continue;
      const savedAt = typeof candidate.savedAt === 'string' ? candidate.savedAt : new Date().toISOString();
      out.set(candidate.opp.id, {
        opp: candidate.opp,
        savedAt,
      });
    }
    return out;
  } catch {
    return new Map();
  }
}

function savePinnedSnapshots(snapshots: Map<string, PinnedSnapshot>): void {
  try {
    localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify([...snapshots.values()]));
  } catch {
    /* private mode / quota */
  }
}

/**
 * Which two kinds of venue a row joins. Mirrors the reference scanner's
 * "Тип вилок": БК+БК, БК+Polymarket, БК+Kalshi, Polymarket+Kalshi.
 */
function pairTypeOf(row: { legs: Array<{ sourceId: string; oddsType: string }> }): PairType {
  const hasBook = row.legs.some((leg) => leg.oddsType !== 'contract_price');
  const hasPolymarket = row.legs.some(
    (leg) => leg.oddsType === 'contract_price' && leg.sourceId !== 'kalshi',
  );
  const hasKalshi = row.legs.some(
    (leg) => leg.oddsType === 'contract_price' && leg.sourceId === 'kalshi',
  );
  if (hasBook && !hasPolymarket && !hasKalshi) return 'book-book';
  if (hasBook && hasPolymarket && !hasKalshi) return 'book-polymarket';
  if (hasBook && hasKalshi && !hasPolymarket) return 'book-kalshi';
  if (!hasBook && hasPolymarket && hasKalshi) return 'pm-kalshi';
  return 'all';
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

/**
 * One filtering rule used by the feed and by the filter drawer preview, so the
 * count on «Показать результаты» matches the list after applying the draft.
 */
function matchesFilters(
  o: ArbitrageOpportunity,
  filters: Filters,
  query: string,
  hidden: Set<string>,
): boolean {
  const q = query.trim().toLowerCase();
  // A trade that is profitable before taker fees but negative after them is
  // not an opportunity, so the slider compares the fee-adjusted figure.
  const roi = o.netRoiPercent ?? o.grossRoiPercent;
  /*
   * The backend keeps a row that was already visible while its prices are
   * still being rebuilt, even if ROI crosses below zero. With the default
   * "no minimum" filter that row stays on screen and updates in place; an
   * explicit positive ROI preset still hides it as before.
   */
  const stickyBelowFloor = o.sticky === true && filters.minRoi <= 0;
  if (hidden.has(o.id)) return false;
  if (q && !o.eventTitle.toLowerCase().includes(q) && !o.sport.toLowerCase().includes(q)) {
    return false;
  }
  if (roi < filters.minRoi && !stickyBelowFloor) return false;
  if (filters.esportsGame !== 'all' && esportsGameOf(o) !== filters.esportsGame) return false;
  if (filters.pairType !== 'all' && pairTypeOf(o) !== filters.pairType) return false;
  if (filters.market === 'match' && !o.marketType.startsWith('match_winner')) return false;
  if (filters.market === 'map' && o.marketType !== 'map_winner') return false;
  if (
    filters.sources.length &&
    !o.legs.every((l) => filters.sources.includes(l.sourceId))
  ) {
    return false;
  }
  return true;
}

interface AppProps {
  user: AuthUser;
  onLogout: () => void;
}

export default function App({ user, onLogout }: AppProps) {
  const [opportunities, setOpportunities] = useState<ArbitrageOpportunity[]>([]);
  const [sources, setSources] = useState<SourceHealth[]>([]);
  const [sourceCatalog, setSourceCatalog] = useState<SourceCatalogEntry[]>([]);
  const [polyQuotes, setPolyQuotes] = useState<OddsQuote[]>([]);
  const [polyTotal, setPolyTotal] = useState(0);
  const [polyVisible, setPolyVisible] = useState(24);
  const [polyLoading, setPolyLoading] = useState(false);
  const [polyHasMore, setPolyHasMore] = useState(false);
  const [lastRun, setLastRun] = useState<ProcessingRunStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [rate, setRate] = useState<UsdRubRate | null>(null);
  const [bankroll, setBankroll] = useState<number>(loadBankroll);
  const [theme, setTheme] = useState<Theme>(loadTheme);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(loadSound);
  const [tourOpen, setTourOpen] = useState(false);
  /** One automatic start attempt per mount, once the first feed paint is known. */
  const tourAutoTried = useRef(false);
  const [displayCurrency, setDisplayCurrency] = useState<DisplayCurrency>(() => {
    try {
      return localStorage.getItem('p756:currency') === 'RUB' ? 'RUB' : 'USD';
    } catch {
      return 'USD';
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('p756:currency', displayCurrency);
    } catch {
      /* private mode */
    }
  }, [displayCurrency]);

  const [tab, setTab] = useState<Tab>('prematch');
  const notificationAudioRef = useRef<HTMLAudioElement | null>(null);
  const knownOpportunityIds = useRef<Set<string> | null>(null);
  const knownOpportunityTab = useRef<Tab>('prematch');
  const [sort, setSort] = useState<SortKey>('roi');
  const [resultsView, setResultsView] = useState<ResultsView>(loadResultsView);
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<Filters>(() => ({
    ...DEFAULT_FILTERS,
    sources: user.selectedSources ?? [],
  }));
  const [hidden, setHidden] = useState<Set<string>>(() => loadIdSet('p756:hidden'));
  const [pinned, setPinned] = useState<Map<string, PinnedSnapshot>>(loadPinnedSnapshots);
  /** Last successful scoped check per pin. Transient: not persisted, refreshed by polling. */
  const [pinnedCheckedAt, setPinnedCheckedAt] = useState<Map<string, string>>(() => new Map());
  /** True when the scoped detail has no current engine row: prices are last known. */
  const [pinnedStale, setPinnedStale] = useState<Map<string, boolean>>(() => new Map());

  useEffect(() => saveIdSet('p756:hidden', hidden), [hidden]);
  useEffect(() => savePinnedSnapshots(pinned), [pinned]);
  useEffect(() => {
    setPinnedCheckedAt((current) => {
      if (current.size === 0) return current;
      let changed = false;
      const next = new Map(current);
      for (const id of next.keys()) {
        if (!pinned.has(id)) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [pinned]);

  useEffect(() => {
    setPinnedStale((current) => {
      if (current.size === 0) return current;
      let changed = false;
      const next = new Map(current);
      for (const id of next.keys()) {
        if (!pinned.has(id)) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [pinned]);

  // Keep pinned rows live while they remain in the feed. When a row disappears,
  // the saved snapshot stays available with a "НЕТ В ФИДЕ" marker until the
  // operator removes it with the × button.
  useEffect(() => {
    if (opportunities.length === 0) return;
    setPinned((current) => {
      if (current.size === 0) return current;
      let changed = false;
      const next = new Map(current);
      for (const opportunity of opportunities) {
        const saved = next.get(opportunity.id);
        if (!saved) continue;
        // The same opportunity id can be reused for a different venue pair or
        // for the opposite side of a prediction market. Never let that silently
        // replace the tickets the operator pinned.
        if (!samePinnedLegs(saved.opp, opportunity)) continue;
        if (saved.opp.updatedAt === opportunity.updatedAt
          && saved.opp.lastSeenAt === opportunity.lastSeenAt) continue;
        next.set(opportunity.id, {
          opp: opportunity,
          savedAt: saved.savedAt,
        });
        changed = true;
      }
      return changed ? next : current;
    });
  }, [opportunities]);

  const pinnedIdsKey = useMemo(() => [...pinned.keys()].sort().join('|'), [pinned]);

  // Also pin the row on the backend. The public feed is positive-only, but the
  // scoped detail endpoint keeps rebuilding a pinned row even after its ROI
  // turns negative, which is what makes the displayed ROI "current" rather than
  // a frozen snapshot.
  useEffect(() => {
    if (!pinnedIdsKey) return undefined;
    let cancelled = false;

    const load = async () => {
      const ids = [...pinned.keys()];
      await Promise.all(ids.map(async (id) => {
        const saved = pinned.get(id);
        if (!saved) return;
        let detail: PinnedDetail | null = null;
        try {
          detail = await api.pinnedDetail(id, bankroll);
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 404) return;
          try {
            detail = await api.pinArbitrage(
              id,
              bankroll,
              saved.opp.marketKey,
              legSignatureOf(saved.opp),
            );
          } catch {
            return;
          }
        }
        if (!detail || cancelled) return;
        // Never mark a check as successful when the scoped row belongs to a
        // different bookmaker/outcome/side than the pinned tickets.
        if (!samePinnedLegs(saved.opp, detail.opportunity)) return;
        const isStale = detail.stale === true;
        setPinnedStale((current) => {
          if ((current.get(id) ?? false) === isStale) return current;
          const next = new Map(current);
          next.set(id, isStale);
          return next;
        });
        /*
         * A stale detail is the last known snapshot, not a successful current
         * check. Do not advance the "проверено" clock: the UI shows the last
         * successful check and the recalculation state instead.
         */
        if (!isStale) {
          const checkedAt = new Date().toISOString();
          setPinnedCheckedAt((current) => {
            if (current.get(id) === checkedAt) return current;
            const next = new Map(current);
            next.set(id, checkedAt);
            return next;
          });
        }
        setPinned((current) => {
          const currentSaved = current.get(id);
          if (!currentSaved) return current;
          if (!samePinnedLegs(currentSaved.opp, detail!.opportunity)) return current;
          // The check timestamp above moves every poll, but the saved quote
          // snapshot only changes when the scoped detail actually changed.
          if (currentSaved.opp.updatedAt === detail!.opportunity.updatedAt
            && currentSaved.opp.lastSeenAt === detail!.opportunity.lastSeenAt) return current;
          const next = new Map(current);
          next.set(id, { opp: detail!.opportunity, savedAt: currentSaved.savedAt });
          return next;
        });
      }));
    };

    void load();
    const timer = setInterval(() => void load(), 1_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pinnedIdsKey, bankroll]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('p756:theme', theme); } catch { /* private mode */ }
  }, [theme]);

  useEffect(() => {
    try { localStorage.setItem(BANKROLL_STORAGE_KEY, String(bankroll)); } catch { /* private mode */ }
  }, [bankroll]);

  useEffect(() => {
    try { localStorage.setItem('p756:sound', soundEnabled ? '1' : '0'); } catch { /* private mode */ }
  }, [soundEnabled]);

  useEffect(() => {
    try {
      localStorage.setItem(RESULTS_VIEW_STORAGE_KEY, resultsView);
    } catch {
      /* private mode */
    }
  }, [resultsView]);

  const ensureNotificationAudio = useCallback((): HTMLAudioElement | null => {
    if (notificationAudioRef.current) return notificationAudioRef.current;
    try {
      const audio = new Audio();
      const ogg = document.createElement('source');
      ogg.src = '/audio/notification.ogg?v=20261103-2';
      ogg.type = 'audio/ogg';
      const wav = document.createElement('source');
      wav.src = '/audio/notification.wav?v=20261103-2';
      wav.type = 'audio/wav';
      audio.append(ogg, wav);
      audio.preload = 'auto';
      audio.volume = 1;
      audio.load();
      notificationAudioRef.current = audio;
      return audio;
    } catch {
      return null;
    }
  }, []);

  const playNotification = useCallback(() => {
    const audio = ensureNotificationAudio();
    if (!audio) return;
    try {
      audio.currentTime = 0;
      audio.volume = 1;
      void audio.play().catch(() => undefined);
    } catch {
      /* Autoplay policy: the next user gesture will unlock it. */
    }
  }, [ensureNotificationAudio]);

  const unlockNotification = useCallback(() => {
    const audio = ensureNotificationAudio();
    if (!audio) return;
    try {
      audio.muted = true;
      void audio.play()
        .then(() => {
          audio.pause();
          audio.currentTime = 0;
          audio.muted = false;
        })
        .catch(() => { audio.muted = false; });
    } catch {
      audio.muted = false;
    }
  }, [ensureNotificationAudio]);

  useEffect(() => {
    if (!soundEnabled) return undefined;
    const unlock = () => unlockNotification();
    window.addEventListener('pointerdown', unlock, { once: true });
    return () => window.removeEventListener('pointerdown', unlock);
  }, [soundEnabled, unlockNotification]);

  useEffect(() => {
    if (tab !== 'prematch' && tab !== 'live') {
      knownOpportunityTab.current = tab;
      knownOpportunityIds.current = new Set();
      return;
    }
    const relevant = opportunities.filter((opportunity) =>
      tab === 'live' ? opportunity.isLive === true : !opportunity.isLive,
    );
    const ids = new Set(relevant.map((opportunity) => opportunity.id));
    if (knownOpportunityTab.current !== tab) {
      knownOpportunityTab.current = tab;
      knownOpportunityIds.current = ids;
      return;
    }
    if (!knownOpportunityIds.current) {
      if (ids.size === 0) return;
      knownOpportunityIds.current = ids;
      return;
    }
    const appeared = [...ids].filter((id) => !knownOpportunityIds.current!.has(id));
    knownOpportunityIds.current = ids;
    if (appeared.length > 0 && soundEnabled) playNotification();
  }, [opportunities, tab, soundEnabled, playNotification]);

  const changeBankroll = useCallback((value: number) => {
    if (!Number.isFinite(value)) return;
    setBankroll(Math.max(MIN_BANKROLL_USD, Math.round(value)));
  }, []);

  const hideRow = useCallback((id: string) => {
    setHidden((current) => new Set(current).add(id));
  }, []);

  const togglePin = useCallback((opp: ArbitrageOpportunity) => {
    setPinned((current) => {
      const next = new Map(current);
      if (next.has(opp.id)) {
        next.delete(opp.id);
        void api.unpinArbitrage(opp.id).catch(() => undefined);
      } else {
        next.set(opp.id, { opp, savedAt: new Date().toISOString() });
        void api.pinArbitrage(
          opp.id,
          bankroll,
          opp.marketKey,
          legSignatureOf(opp),
        ).catch(() => undefined);
      }
      return next;
    });
  }, [bankroll]);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  /** Combination whose detail sheet (order book, volumes, sizing) is open. */
  const [detailId, setDetailId] = useState<string | null>(null);
  /** Scoped pinned snapshot; survives the row leaving the positive-only feed. */
  const [detailState, setDetailState] = useState<PinnedDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  /** Last known market family, so a re-pin can recover after a backend restart. */
  const detailMarketKeyRef = useRef<string | null>(null);
  /** Exact tickets of the open detail, so a re-pin never swaps bookmakers. */
  const detailLegSignatureRef = useRef<string | null>(null);

  const startTour = useCallback(() => {
    setDetailId(null);
    setTab('prematch');
    setTourOpen(true);
  }, []);
  const closeTour = useCallback(() => setTourOpen(false), []);
  const closeDetail = useCallback(() => setDetailId(null), []);

  // Deduplicated events and the pairs that need an operator decision.
  const [events, setEvents] = useState<CanonicalEvent[]>([]);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [eventsQuery, setEventsQuery] = useState('');

  const [matches, setMatches] = useState<CanonicalEvent[]>([]);
  const [matchesLoading, setMatchesLoading] = useState(false);
  const [matchesError, setMatchesError] = useState<string | null>(null);
  const [matchesFallback, setMatchesFallback] = useState(false);
  const [reviewing, setReviewing] = useState<string | null>(null);

  const polyRun = useRef<string | null>(null);
  const lastRunRef = useRef<ProcessingRunStats | null>(null);
  /** Diagnostics should not refetch half a megabyte of quotes every second. */
  const polyRefreshedAt = useRef(0);
  const tabRef = useRef<Tab>('prematch');
  useEffect(() => {
    tabRef.current = tab;
    // Opening the diagnostics tab should show fresh data immediately, even if
    // the background refresh just ran.
    if (tab === 'sources') polyRefreshedAt.current = 0;
  }, [tab]);

  const load = useCallback(async () => {
    try {
      const arb = await api.arbitrageWithThresholds({
        limit: '2000',
        sort: 'roi',
        bankroll: String(bankroll),
      });
      setOpportunities(arb.rows);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reach the API');
    } finally {
      setLoading(false);
    }
  }, [bankroll]);

  const loadPoly = useCallback(async () => {
    setPolyLoading(true);
    polyRefreshedAt.current = Date.now();
    try {
      const page = await api.oddsPage('polymarket', 500);
      setPolyQuotes(page.rows);
      setPolyTotal(page.total);
      setPolyHasMore(page.total > page.rows.length);
      setPolyVisible(24);
    } catch {
      /* the sources tab still works without the raw Polymarket feed */
    } finally {
      setPolyLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab === 'sources' && polyQuotes.length === 0) void loadPoly();
  }, [tab, polyQuotes.length, loadPoly]);

  const loadRate = useCallback(async () => {
    try {
      setRate(await api.rates());
    } catch {
      /* keep the last known rate; the header shows — when none is available */
    }
  }, []);

  useEffect(() => {
    void loadRate();
    const timer = setInterval(() => void loadRate(), 5 * 60_000);
    return () => clearInterval(timer);
  }, [loadRate]);

  const showMorePoly = useCallback(async () => {
    if (polyVisible < polyQuotes.length) {
      setPolyVisible((count) => count + 24);
      return;
    }
    setPolyLoading(true);
    try {
      const page = await api.oddsPage('polymarket', 500, polyQuotes.length);
      setPolyQuotes((current) => [...current, ...page.rows]);
      setPolyTotal(page.total);
      setPolyVisible((count) => count + 24);
      setPolyHasMore(polyQuotes.length + page.rows.length < page.total);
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
    let cancelled = false;
    const refreshCatalog = () => {
      void api.sourceCatalog()
        .then((catalog) => {
          if (!cancelled) setSourceCatalog(catalog);
        })
        .catch(() => {
          // Older backend or a transient failure: keep the last catalog and
          // the current-row fallback instead of emptying the venue drawer.
        });
    };
    refreshCatalog();
    // The catalog can change after a backend restart / venue enablement while
    // the operator keeps the dashboard open.
    const timer = window.setInterval(refreshCatalog, 15_000);
    window.addEventListener('focus', refreshCatalog);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshCatalog);
    };
  }, []);

  useEffect(() => {
    if (tab === 'events') void loadEvents();
    if (tab === 'matching') void loadMatches();
  }, [tab, loadEvents, loadMatches]);

  useEffect(() => {
    setStreaming(true);
    const unsubscribe = subscribeToStream((payload) => {
      setStreamSeenAt(payload.seenAt);
      if (payload.type === 'snapshot') {
        setOpportunities(payload.opportunities);
        setSources(payload.sources);
        lastRunRef.current = payload.lastRun;
        setLastRun(payload.lastRun);
      } else {
        setOpportunities((current) => {
          if (payload.upserts.length === 0 && payload.removes.length === 0) return current;
          const rows = new Map(current.map((row) => [row.id, row]));
          for (const id of payload.removes) rows.delete(id);
          for (const row of payload.upserts) rows.set(row.id, row);
          return [...rows.values()];
        });
        if (payload.sources !== undefined) setSources(payload.sources);
        if ('lastRun' in payload) {
          lastRunRef.current = payload.lastRun ?? null;
          setLastRun(payload.lastRun ?? null);
        }
      }
      setStreaming(false);
      const runId = lastRunRef.current?.finishedAt ?? null;
      /*
       * The Polymarket diagnostics table is not part of the scanner. Refetching
       * its 500-row page on every one-second engine cycle kept the browser and
       * the backend busy even on other tabs; load it only when that tab is
       * visible, at most once every ten seconds.
       */
      if (
        runId
        && runId !== polyRun.current
        && tabRef.current === 'sources'
        && Date.now() - polyRefreshedAt.current >= 10_000
      ) {
        polyRun.current = runId;
        polyRefreshedAt.current = Date.now();
        void api.oddsPage('polymarket', 500).then((page) => {
          setPolyQuotes(page.rows);
          setPolyTotal(page.total);
          setPolyHasMore(page.total > page.rows.length);
        }).catch(() => undefined);
      }
    }, bankroll);
    return () => {
      unsubscribe();
      setStreaming(false);
    };
  }, [bankroll]);

  // Live (in-play) and prematch rows are separate groups: prematch omits
  // `isLive` or sets it false, so anything not explicitly live stays prematch.
  const [liveTick, setLiveTick] = useState(0);
  const [liveStatus, setLiveStatus] = useState<LiveStatusResponse | null>(null);
  useEffect(() => {
    if (tab !== 'live') return undefined;
    let cancelled = false;
    const loadStatus = async () => {
      try {
        const status = await api.liveStatus();
        if (!cancelled) setLiveStatus(status);
      } catch {
        // The banner is an explanation, never a source of rows. Keep the last
        // honest status if this poll fails.
      }
    };
    void loadStatus();
    const timer = setInterval(() => void loadStatus(), 5_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [tab]);
  useEffect(() => {
    if (tab !== 'live') return undefined;
    const timer = setInterval(() => setLiveTick((value) => value + 1), 1_000);
    return () => clearInterval(timer);
  }, [tab]);

  const liveOpportunities = useMemo(
    () => opportunities.filter((o) => {
      if (o.isLive !== true) return false;
      if (o.freshnessStatus !== 'fresh') return false;
      const observed = Date.parse(getStreamSeenAt() ?? o.lastSeenAt ?? o.updatedAt);
      if (!Number.isFinite(observed)) return true;
      return (Date.now() - observed) / 1000 <= LIVE_MAX_AGE_SECONDS;
    }),
    [opportunities, liveTick],
  );
  const prematchOpportunities = useMemo(
    () => opportunities.filter((o) => !o.isLive),
    [opportunities],
  );
  /** The dataset the filters/search/sort + history operate on for the active tab. */
  const baseOpportunities = tab === 'live' ? liveOpportunities : prematchOpportunities;

  /** Combination whose detail sheet is open; the pinned snapshot wins. */
  const detailOpp = useMemo(
    () => (detailId
      ? detailState?.opportunity
        ?? opportunities.find((o) => o.id === detailId)
        ?? null
      : null),
    [detailState, opportunities, detailId],
  );

  const openDetail = useCallback((id: string) => {
    const row = opportunities.find((opportunity) => opportunity.id === id)
      ?? pinned.get(id)?.opp
      ?? null;
    detailMarketKeyRef.current = row?.marketKey ?? null;
    detailLegSignatureRef.current = row ? legSignatureOf(row) : null;
    setDetailError(null);
    setDetailState(row ? {
      opportunity: row,
      event: null,
      pinned: false,
      stale: false,
      pinnedAt: null,
      updatedAt: row.updatedAt,
      eventFinished: false,
      bankrollUsd: bankroll,
      fiftyFifty: null,
    } : null);
    setDetailId(id);
  }, [opportunities, pinned, bankroll]);

  useEffect(() => {
    if (!detailId) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDetailId(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [detailId]);

  /*
   * While the detail is open, poll the scoped endpoint and keep the pin alive.
   * On close the cleanup removes the pin, which tells the engine to stop
   * rebuilding this exact row. The global SSE feed is never involved.
   */
  useEffect(() => {
    if (!detailId) {
      detailMarketKeyRef.current = null;
      detailLegSignatureRef.current = null;
      setDetailState(null);
      setDetailError(null);
      return undefined;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    const apply = (next: PinnedDetail) => {
      if (cancelled) return;
      const expected = detailLegSignatureRef.current;
      if (expected && legSignatureOf(next.opportunity) !== expected) return;
      if (next.opportunity.marketKey) {
        detailMarketKeyRef.current = next.opportunity.marketKey;
      }
      detailLegSignatureRef.current = legSignatureOf(next.opportunity);
      setDetailState(next);
      setDetailError(null);
      if (next.eventFinished) setDetailId(null);
    };

    const load = async (initial: boolean) => {
      try {
        const next = initial
          ? await api.pinArbitrage(
            detailId,
            bankroll,
            detailMarketKeyRef.current,
            detailLegSignatureRef.current,
          )
          : await api.pinnedDetail(detailId, bankroll);
        apply(next);
      } catch (err) {
        if (cancelled) return;
        /*
         * A 404 means the backend restarted and lost the in-memory pin, or the
         * row genuinely vanished. Re-pin once on both the initial load and a
         * poll: a still-current row resumes live updates; a genuinely gone row
         * keeps retrying and the UI below marks the last snapshot as stale.
         */
        if (err instanceof ApiError && err.status === 404) {
          try {
            apply(await api.pinArbitrage(
              detailId,
              bankroll,
              detailMarketKeyRef.current,
              detailLegSignatureRef.current,
            ));
            return;
          } catch {
            /* fall through to the stale snapshot */
          }
        }
        setDetailError(err instanceof Error ? err.message : 'Не удалось обновить деталь');
        setDetailState((current) => (current ? { ...current, stale: true } : current));
      }
    };

    void load(true);
    timer = setInterval(() => void load(false), 1_000);
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
      void api.unpinArbitrage(detailId).catch(() => undefined);
    };
  }, [detailId, bankroll]);

  /** Newest live price: the smallest price age across live rows, when known. */
  const liveFreshness = useMemo(() => {
    const now = Date.now();
    const ages = liveOpportunities
      .flatMap((o) => o.legs.map((leg) => (now - Date.parse(leg.observedAt)) / 1000))
      .filter((value) => Number.isFinite(value) && value >= 0);
    return ages.length > 0 ? Math.min(...ages) : null;
  }, [liveOpportunities]);

  const filtered = useMemo(() => {
    let rows = baseOpportunities.filter((o) => matchesFilters(o, filters, query, hidden));

    rows = [...rows].sort((a, b) => {
      if (sort === 'freshness') {
        return (a.oldestLegAgeSeconds ?? 0) - (b.oldestLegAgeSeconds ?? 0);
      }
      if (sort === 'confidence') return b.confidence - a.confidence;
      const roi = (o: ArbitrageOpportunity) => o.netRoiPercent ?? o.grossRoiPercent;
      /*
       * The visible order is the displayed ROI, highest first. A mixed basket
       * is still marked "preliminary" on its card, but it is no longer pushed
       * below a 0% row just because its edge looks unusually large.
       */
      return roi(b) - roi(a);
    });

    return rows;
  }, [baseOpportunities, query, filters, sort, hidden]);

  const normalFiltered = useMemo(
    () => filtered.filter((opportunity) => !pinned.has(opportunity.id)),
    [filtered, pinned],
  );

  /*
   * First visit after venue selection: start the tour once, and only when a
   * real card is rendered. With an empty feed the header «?» stays available,
   * so the tour can be started manually later without inventing a demo row.
   */
  useEffect(() => {
    if (loading || tourAutoTried.current) return undefined;
    tourAutoTried.current = true;
    if (filtered.length === 0 || isTourCompleted(user.id)) return undefined;
    const timer = window.setTimeout(() => {
      setTab('prematch');
      setTourOpen(true);
    }, 650);
    return () => window.clearTimeout(timer);
  }, [loading, filtered.length, user.id]);

  const previewFilterCount = useCallback(
    (draft: Filters) =>
      baseOpportunities.filter((o) => matchesFilters(o, draft, query, hidden)).length,
    [baseOpportunities, query, hidden],
  );

  const totals = useMemo(() => ({ total: filtered.length }), [filtered]);
  /*
   * Header badges show how many rows are actually visible under the operator's
   * filters, not the size of the raw feed. Both tabs are counted separately and
   * before pinned rows are split off, so pinning a row never changes the number.
   */
  const prematchFilteredCount = useMemo(
    () => prematchOpportunities.filter((o) => matchesFilters(o, filters, query, hidden)).length,
    [prematchOpportunities, filters, query, hidden],
  );
  const liveFilteredCount = useMemo(
    () => liveOpportunities.filter((o) => matchesFilters(o, filters, query, hidden)).length,
    [liveOpportunities, filters, query, hidden],
  );
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [query, filters, sort, tab]);

  const sourcesPresent = useMemo(
    () => [...new Set(baseOpportunities.flatMap((o) => o.legs.map((l) => l.sourceId)))].sort(),
    [baseOpportunities],
  );

  /** Display names from the safe catalog, with the local label map as fallback. */
  const catalogDisplayNames = useMemo(
    () => new Map(sourceCatalog.map((entry) => [entry.sourceId, entry.displayName])),
    [sourceCatalog],
  );
  const sourceLabel = useCallback(
    (id: string) => catalogDisplayNames.get(id)?.trim() || venueLabel(id),
    [catalogDisplayNames],
  );

  /**
   * The drawer offers every enabled venue even before it contributes a row.
   * Current rows are still merged in so a source disabled after the fact does
   * not disappear while it is present in the feed.
   */
  const filterSources = useMemo(() => {
    const ids = [...new Set(sourceCatalog.map((entry) => entry.sourceId))];
    const seen = new Set(ids);
    for (const id of sourcesPresent) {
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    return ids;
  }, [sourceCatalog, sourcesPresent]);

  /** Fallback link for a leg with no direct event URL: the venue home page. */
  const venueUrl = useCallback(
    (id: string) => sources.find((s) => s.sourceId === id)?.baseUrl ?? null,
    [sources],
  );

  const filteredEvents = useMemo(() => {
    const q = eventsQuery.trim().toLowerCase();
    return events.filter((ev) => {
      if (!q) return true;
      return (
        ev.participants.some((p) => p.toLowerCase().includes(q)) ||
        ev.titles.some((t) => t.toLowerCase().includes(q)) ||
        (ev.league ?? '').toLowerCase().includes(q)
      );
    });
  }, [events, eventsQuery]);

  /** Only pairs that are either cross-venue or flagged for a human. */
  const reviewableMatches = useMemo(
    () => matches.filter((ev) => ev.externalRefs.length > 1 || ev.reviewStatus === 'needs_review'),
    [matches],
  );

  return (
    <div className="app">
      <SiteHeader
        tab={tab}
        onNavigate={setTab}
        streaming={streaming}
        lastRun={lastRun}
        arbCount={prematchFilteredCount}
        liveCount={liveFilteredCount}
        usdRub={rate?.rate ?? null}
        rateInfo={rate}
        displayCurrency={displayCurrency}
        onCurrency={setDisplayCurrency}
        user={user}
        onLogout={onLogout}
        bankroll={bankroll}
        onBankroll={changeBankroll}
        soundEnabled={soundEnabled}
        onSound={() => {
          if (!soundEnabled) unlockNotification();
          setSoundEnabled((value) => !value);
        }}
        theme={theme}
        onTheme={() => setTheme((value) => (value === 'dark' ? 'light' : 'dark'))}
        onTour={startTour}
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

          {(tab === 'prematch' || tab === 'live') && (
            <EsportsTiles
              rows={baseOpportunities}
              value={filters.esportsGame}
              onChange={(game) => setFilters((current) => ({ ...current, esportsGame: game }))}
            />
          )}

          {(tab === 'prematch' || tab === 'live') && (
            <FiltersPanel
              filters={filters}
              onChange={setFilters}
              sources={filterSources}
              sourceLabels={sourceLabel}
              resultCount={previewFilterCount}
              bankroll={bankroll}
              onBankroll={changeBankroll}
              focusTrapDisabled={tourOpen}
            />
          )}

          {(tab === 'prematch' || tab === 'live') && <CollapsePanel
            key={`combinations-${tab}`}
            className="opportunities-panel"
            title={tab === 'live' ? 'Лайв' : 'Прематчи'}
            hint={tab === 'live'
              ? `${liveOpportunities.length} комбинаций${liveFreshness !== null ? ` · свежесть ${Math.round(liveFreshness)} с` : ''}`
              : `${totals.total} по фильтрам`}
            defaultOpen
          >
            {tab === 'live' && (
              <div className="live-notice">
                <b>Лайв-цены живут секунды.</b> Это отдельная группа от прематча: котировки в игре обновляются
                на порядок быстрее, могут исчезнуть между циклами и не попадают в список «Актуальные вилки».
                Строки старше {LIVE_MAX_AGE_SECONDS} секунд скрываются автоматически.
              </div>
            )}

            <div className="results-bar" data-tour="results-bar">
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

              <div className="view-switch" role="group" aria-label="Вид результатов">
                <button
                  type="button"
                  className={`view-switch-btn ${resultsView === 'grid' ? 'on' : ''}`}
                  aria-pressed={resultsView === 'grid'}
                  onClick={() => setResultsView('grid')}
                  title="Показать плиткой"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                    <rect x="2" y="2" width="5" height="5" rx="1" />
                    <rect x="9" y="2" width="5" height="5" rx="1" />
                    <rect x="2" y="9" width="5" height="5" rx="1" />
                    <rect x="9" y="9" width="5" height="5" rx="1" />
                  </svg>
                  <span>Плитка</span>
                </button>
                <button
                  type="button"
                  className={`view-switch-btn ${resultsView === 'list' ? 'on' : ''}`}
                  aria-pressed={resultsView === 'list'}
                  onClick={() => setResultsView('list')}
                  title="Показать списком"
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                    <rect x="2" y="3" width="3" height="3" rx="1" />
                    <rect x="7" y="3" width="7" height="2" rx="1" />
                    <rect x="2" y="7" width="3" height="3" rx="1" />
                    <rect x="7" y="7" width="7" height="2" rx="1" />
                    <rect x="2" y="11" width="3" height="3" rx="1" />
                    <rect x="7" y="11" width="7" height="2" rx="1" />
                  </svg>
                  <span>Список</span>
                </button>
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

              {tab === 'live' && !loading && filtered.length === 0 &&
                liveStatus !== null && liveStatus.live === false && (
                  <div className="live-empty-banner" role="status">
                    <strong>Polymarket live: нет активных live-рынков</strong>
                    <span>{liveStatus.reason}</span>
                    <span className="live-empty-meta">
                      Gating: {liveStatus.gatingEnabled ? 'on' : 'off'} · status fresh:{' '}
                      {liveStatus.statusFresh ? 'yes' : 'no'} · {liveStatus.gatingReason}
                    </span>
                  </div>
                )}

              {!loading && filtered.length === 0 &&
                !(tab === 'live' && liveStatus !== null && liveStatus.live === false) && (
                <div className="empty">
                  <strong>Совпадений нет</strong>
                  <span>
                    {baseOpportunities.length > 0
                      ? 'Попробуйте снизить минимальный ROI или изменить фильтры.'
                      : 'Дождитесь первого цикла сбора данных или проверьте источники.'}
                  </span>
                </div>
              )}

              {pinned.size > 0 && (
                <section className="pinned-vilki" aria-label="Закреплённые">
                  <div className="pinned-vilki-head">
                    <span>Закреплённые</span>
                    <span>{pinned.size}</span>
                  </div>
                  {[...pinned.entries()].map(([id, saved]) => {
                    const live = opportunities.find((opportunity) => opportunity.id === id) ?? null;
                    /*
                     * The scoped pinned poll and the public feed can carry the
                     * same row at different times. Always show the fresher
                     * snapshot; otherwise an unchanged delta row (which omits
                     * timestamps) can mask the pinned detail's newer quote.
                     */
                    const liveAt = live ? Date.parse(live.lastSeenAt ?? live.updatedAt) : Number.NaN;
                    const savedAt = Date.parse(saved.opp.lastSeenAt ?? saved.opp.updatedAt);
                    const shown = live && (
                      !Number.isFinite(savedAt)
                      || !Number.isFinite(liveAt)
                      || liveAt >= savedAt
                    ) ? live : saved.opp;
                    return (
                      <div className="pinned-vilki-item" key={id}>
                        <div className="cards-grid is-list">
                          <ArbRow
                            opp={shown}
                            venueLabel={venueLabel}
                            layout="list"
                            venueUrl={venueUrl}
                            displayCurrency={displayCurrency}
                            usdRub={rate?.rate ?? null}
                            bankroll={bankroll}
                            onOpen={() => openDetail(id)}
                            onPin={() => togglePin(shown)}
                            isPinned
                            noFeed={!live}
                            stale={pinnedStale.get(id) ?? false}
                            checkedAt={pinnedCheckedAt.get(id)}
                          />
                        </div>
                        <PinnedTable
                          opp={shown}
                          onOpen={openDetail}
                          usdRub={rate?.rate ?? null}
                          venueUrl={venueUrl}
                          noFeed={!live}
                          stale={pinnedStale.get(id) ?? false}
                          checkedAt={pinnedCheckedAt.get(id)}
                        />
                      </div>
                    );
                  })}
                </section>
              )}

              <div
                className={`cards-grid ${resultsView === 'list' ? 'is-list' : 'is-grid'}`}
                data-view={resultsView}
              >
              {normalFiltered.slice(0, visibleCount).map((opp, rowIndex) => (
                <ArbRow
                  key={opp.id}
                  opp={opp}
                  dataTour={rowIndex === 0 ? 'arb-card' : undefined}
                  venueLabel={venueLabel}
                  layout={resultsView}
                  venueUrl={venueUrl}
                  displayCurrency={displayCurrency}
                  usdRub={rate?.rate ?? null}
                  bankroll={bankroll}
                  onOpen={() => openDetail(opp.id)}
                  onPin={() => togglePin(opp)}
                  isPinned={pinned.has(opp.id)}
                  onHide={() => hideRow(opp.id)}
                />
              ))}
              {normalFiltered.length > PAGE_SIZE && (
                <div className="results-footer">
                  <span>Показано {Math.min(visibleCount, normalFiltered.length)} из {normalFiltered.length}</span>
                  {visibleCount < normalFiltered.length && (
                    <button className="btn" onClick={() => setVisibleCount((n) => n + PAGE_SIZE)}>
                      Показать ещё {Math.min(PAGE_SIZE, normalFiltered.length - visibleCount)}
                    </button>
                  )}
                </div>
              )}
              </div>
            </div>
          </CollapsePanel>}

          {tab === 'sources' && <CollapsePanel title="Котировки Polymarket — диагностика" hint={`${polyTotal} прематч-котировок`} defaultOpen={false}>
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

          {tab === 'events' && (
            <EventsPanel
              events={filteredEvents}
              total={events.length}
              loading={eventsLoading}
              error={eventsError}
              query={eventsQuery}
              onQuery={setEventsQuery}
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
              canReview={user.role === 'admin'}
              onReview={(id, decision) => void onReview(id, decision)}
              onReload={() => void loadMatches()}
            />
          )}

          {tab === 'sources' && (
            <>
              <DataPanel sources={sources} lastRun={lastRun} />
              <SourceDetail sources={sources} onRestart={restartCollector} />
            </>
          )}
        </div>
      </main>

      {detailOpp && (
        <ArbDetail
          opp={detailOpp}
          venueLabel={venueLabel}
          venueUrl={venueUrl}
          displayCurrency={displayCurrency}
          usdRub={rate?.rate ?? null}
          bankroll={bankroll}
          stale={detailState?.stale ?? false}
          staleSince={detailState?.updatedAt ?? null}
          fiftyFifty={detailState?.fiftyFifty ?? null}
          error={detailError}
          onHide={() => {
            hideRow(detailOpp.id);
            closeDetail();
          }}
          onResetToLimits={changeBankroll}
          onClose={closeDetail}
        />
      )}

      <OnboardingTour
        open={tourOpen}
        userId={user.id}
        hasRows={filtered.length > 0}
        hasOrderBook={Boolean(
          filtered[0]?.legs.some((leg) => (leg.askLevels?.length ?? 0) > 0),
        )}
        firstRowId={filtered[0]?.id ?? null}
        onStartDetail={openDetail}
        onCloseDetail={closeDetail}
        onClose={closeTour}
      />
    </div>
  );
}

interface EventsPanelProps {
  events: CanonicalEvent[];
  total: number;
  loading: boolean;
  error: string | null;
  query: string;
  onQuery: (value: string) => void;
  onReload: () => void;
}

function EventsPanel({
  events,
  total,
  loading,
  error,
  query,
  onQuery,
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
  canReview: boolean;
  onReview: (id: string, decision: 'confirmed' | 'rejected') => void;
  onReload: () => void;
}

function MatchingPanel({
  matches,
  loading,
  error,
  fallback,
  reviewing,
  canReview,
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
          {canReview ? (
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
          ) : (
            <div className="match-actions muted">Только просмотр</div>
          )}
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
