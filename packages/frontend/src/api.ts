/** Mirrors the backend domain model. Kept hand-written and minimal. */

export type SourceStatus = 'connected' | 'degraded' | 'disconnected' | 'mock';

/** Freshness of one live worker snapshot, as reported by /api/collectors/live. */
export interface SourceHealthSnapshot {
  sourceId: string;
  capturedAt: string;
  receivedAt: string;
  count: number;
  fresh: boolean;
}

export interface SourceHealth {
  sourceId: string;
  displayName: string;
  kind: 'bookmaker' | 'exchange' | 'casino' | 'mock';
  status: SourceStatus;
  statusReason: string;
  officiallyConnected: boolean;
  lastFetchAt: string | null;
  lastSuccessAt: string | null;
  latencyMs: number | null;
  quotesLastRun: number;
  errorCount: number;
  lastError: string | null;
  isDemo: boolean;
  baseUrl: string | null;
  docsUrl: string | null;
}

export interface ArbitrageLeg {
  sourceId: string;
  outcomeId: string;
  outcomeLabel: string;
  side: 'yes' | 'no';
  quote: number;
  oddsType: 'decimal' | 'american' | 'fractional' | 'contract_price';
  decimalOdds: number | null;
  contractPrice: number | null;
  stake: number;
  commissionRate: number;
  liquidity: number | null;
  /**
   * Traded volume of this leg's prediction market in USD, for the market
   * itself (not the whole event). Null for bookmaker legs.
   */
  volumeUsd: number | null;
  /** All-in price per contract (quoted price + modelled taker fee), 0..1. */
  effectivePrice: number | null;
  /** Published ask ladder (cheapest first) for a Polymarket leg, when available. */
  askLevels?: Array<{ price: number; size: number }> | null;
  observedAt: string;
  isDemo: boolean;
  selectionReason: string;
  /** Direct link to the event page on the venue, when the adapter can build one. */
  eventUrl?: string | null;
}

/**
 * A deduplicated event, as produced by the matching layer. Mirrors the backend
 * domain model; `externalRefs` records the per-venue raw event ids that were
 * folded into this one.
 */
export interface CanonicalEvent {
  id: string;
  sport: string;
  participants: string[];
  titles: string[];
  startTime: string | null;
  league: string | null;
  externalRefs: Array<{ sourceId: string; externalEventId: string }>;
  confidence: number;
  matchReason: string;
  reviewStatus: 'auto' | 'needs_review' | 'confirmed' | 'rejected';
  createdAt: string;
  updatedAt: string;
}

export interface ArbitrageOpportunity {
  id: string;
  canonicalEventId: string;
  eventTitle: string;
  sport: string;
  startTime: string | null;
  marketType: string;
  line: number | null;
  legs: ArbitrageLeg[];
  /**
   * Size-aware pricing of the contract leg: the ROI at a realistic size and the
   * largest budget the published ladder still supports at a profit. Absent when
   * the venue published no ladder.
   */
  sizeCheck?: {
    sourceId: string;
    probeUsd: number;
    probeRoiPercent: number | null;
    probeAveragePrice: number | null;
    priceLimit: number;
    maxBudgetUsd: number | null;
    maxContractUsd: number | null;
  } | null;
  impliedProbabilitySum: number;
  grossRoiPercent: number;
  netRoiPercent: number | null;
  isPreliminary: boolean;
  /** True when any leg is an in-play price. */
  isLive?: boolean;
  currency: string;
  budgetUsed: number;
  theoreticalPayout: number;
  theoreticalProfit: number;
  roundedProfit: number | null;
  freshnessStatus: 'fresh' | 'stale' | 'stale_source_down' | 'demo';
  /**
   * Rule/settlement validation state. 'confirmed' is reserved for a fully
   * reviewed, executable pair; until then the UI stays conservative and the
   * rule label reads as unconfirmed.
   */
  validationStatus: 'unverified' | 'candidate' | 'validated' | 'rejected' | 'confirmed';
  confidence: number;
  oldestLegAgeSeconds: number | null;
  hasTimeSkew: boolean;
  isDemo: boolean;
  detectedAt: string;
  /** Last cycle that produced this row; drives "обновлено N с назад". */
  lastSeenAt?: string;
  updatedAt: string;
  notes: string[];
}

export interface ProcessingRunStats {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  quotesFetched: number;
  quotesNormalized: number;
  quotesRejected: number;
  eventsMatched: number;
  eventsNeedingReview: number;
  marketsCompared: number;
  unsupportedMarkets: number;
  opportunitiesFound: number;
  staleQuotes: number;
  errors: string[];
}

export interface StatsResponse {
  events: number;
  quotes: number;
  historyRows: number;
  opportunities: number;
  current: { quotes: number; events: number; opportunities: number };
  lastRun: ProcessingRunStats | null;
  sources: {
    total: number;
    connected: number;
    demo: number;
    degraded: number;
    disconnected: number;
  };
  retentionHours: number;
}

export interface OddsQuote {
  id: string;
  sourceId: string;
  raw: {
    rawEventTitle: string;
    rawOutcomeLabel: string;
    rawValue: number | string;
    oddsType: string;
    metadata?: Record<string, unknown>;
  };
  observedAt: string;
  contractPrice: number | null;
  contractPayout: number | null;
  decimalOdds: number | null;
  /** Direct link to the event page on the venue, when the adapter can build one. */
  eventUrl?: string | null;
}

interface Envelope<T> {
  ok: boolean;
  data: T;
  meta?: Record<string, unknown>;
}

/**
 * Floors the server enforces but the UI must also apply, because it sorts and
 * filters the whole result set client-side.
 */
export interface EngineThresholds {
  minPredictionMarketVolumeUsd: number;
  requirePredictionVolume: boolean;
  mixedMaxPlausibleRoiPercent: number;
}

export const DEFAULT_THRESHOLDS: EngineThresholds = {
  minPredictionMarketVolumeUsd: 500,
  requirePredictionVolume: true,
  mixedMaxPlausibleRoiPercent: 5,
};

async function request<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`);
  const body = (await res.json()) as Envelope<T>;
  if (!body.ok) throw new Error(`GET ${path} returned an error envelope`);
  return body.data;
}

export const api = {
  sources: () => request<SourceHealth[]>('/api/sources'),
  /** Live worker freshness snapshots, polled alongside the SSE tick. */
  live: (_limit = 500) => request<SourceHealthSnapshot[]>('/api/collectors/live'),
  odds: (source: string, limit = 500, offset = 0) =>
    request<OddsQuote[]>(`/api/odds?${new URLSearchParams({ source, limit: String(limit), offset: String(offset) })}`),
  oddsCount: async (source: string): Promise<number> => {
    const res = await fetch(`/api/odds?${new URLSearchParams({ source, limit: '1' })}`);
    if (!res.ok) throw new Error(`GET odds count failed: ${res.status}`);
    const body = (await res.json()) as Envelope<OddsQuote[]>;
    return Number(body.meta?.total ?? 0);
  },
  arbitrage: (params: Record<string, string> = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request<ArbitrageOpportunity[]>(`/api/arbitrage${qs ? `?${qs}` : ''}`);
  },
  /** Same call, but keeps the per-request thresholds the server reports. */
  arbitrageWithThresholds: async (
    params: Record<string, string> = {},
  ): Promise<{ rows: ArbitrageOpportunity[]; thresholds: EngineThresholds }> => {
    const qs = new URLSearchParams(params).toString();
    const path = `/api/arbitrage${qs ? `?${qs}` : ''}`;
    const res = await fetch(path, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`);
    const body = (await res.json()) as Envelope<ArbitrageOpportunity[]>;
    if (!body.ok) throw new Error(`GET ${path} returned an error envelope`);
    const reported = body.meta?.thresholds as Partial<EngineThresholds> | undefined;
    return {
      rows: body.data,
      thresholds: { ...DEFAULT_THRESHOLDS, ...(reported ?? {}) },
    };
  },
  events: (limit = 300, offset = 0) =>
    request<CanonicalEvent[]>(`/api/events?limit=${limit}&offset=${offset}`),
  matches: (params: Record<string, string> = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request<CanonicalEvent[]>(`/api/matches${qs ? `?${qs}` : ''}`);
  },
  reviewMatch: async (id: string, decision: 'confirmed' | 'rejected', note?: string) => {
    const res = await fetch(`/api/matches/${encodeURIComponent(id)}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision, note }),
    });
    if (!res.ok) throw new Error(`POST review failed: ${res.status}`);
    return ((await res.json()) as Envelope<CanonicalEvent>).data;
  },
  restartCollector: async (source: string) => {
    await fetch(`/api/collectors/${encodeURIComponent(source)}/restart`, { method: 'POST' });
  },
  stats: () => request<StatsResponse>('/api/stats'),

  /** Trigger an immediate pipeline cycle, bypassing per-source rate limits. */
  async runCycle(): Promise<void> {
    const res = await fetch('/api/run', { method: 'POST' });
    if (!res.ok) throw new Error(`POST /api/run failed: ${res.status}`);
    const body = (await res.json()) as { ok: boolean };
    if (!body.ok) throw new Error('POST /api/run returned an error envelope');
  },
  detail: (id: string) =>
    request<ArbitrageOpportunity & { calculation: unknown }>(`/api/arbitrage/${id}`),
};

export interface StreamPayload {
  opportunities: ArbitrageOpportunity[];
  sources: SourceHealth[];
  lastRun: ProcessingRunStats | null;
}

/** Server-sent events subscription with automatic reconnect. */
export function subscribeToStream(onData: (p: StreamPayload) => void): () => void {
  let source: EventSource | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const connect = () => {
    if (closed) return;
    source = new EventSource('/api/stream');

    const handle = (e: MessageEvent) => {
      try {
        onData(JSON.parse(e.data) as StreamPayload);
      } catch {
        /* ignore malformed frames */
      }
    };

    source.addEventListener('snapshot', handle as EventListener);
    source.addEventListener('update', handle as EventListener);

    source.onerror = () => {
      source?.close();
      if (!closed && retry === null) {
        retry = setTimeout(() => {
          retry = null;
          connect();
        }, 3000);
      }
    };
  };

  connect();

  return () => {
    closed = true;
    if (retry) clearTimeout(retry);
    source?.close();
  };
}
