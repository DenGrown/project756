/** Mirrors the backend domain model. Kept hand-written and minimal. */

export type SourceStatus = 'connected' | 'degraded' | 'disconnected' | 'mock';

export type UserRole = 'user' | 'admin';

export interface AuthUser {
  id: string;
  username: string;
  displayName: string | null;
  role: UserRole;
  status: 'active' | 'banned';
  createdAt: string;
  lastLoginAt: string | null;
  /** Venues selected on the first-login page; null means onboarding is pending. */
  selectedSources: string[] | null;
  onboardedAt: string | null;
}

export interface AuthSession {
  user: AuthUser;
  csrfToken: string;
  expiresAt: string;
}

export class UnauthorizedError extends Error {
  constructor() {
    super('Authentication required');
    this.name = 'UnauthorizedError';
  }
}

/** HTTP failure with the status, so callers can distinguish 404 from a blip. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'ApiError';
  }
}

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

/** Safe public venue metadata: no health, errors, URLs or collector fields. */
export interface SourceCatalogEntry {
  sourceId: string;
  displayName: string;
  kind: 'bookmaker' | 'exchange' | 'casino' | 'browser_session' | 'mock' | null;
}

export interface ArbitrageLeg {
  sourceId: string;
  /** cs2 | dota-2 | lol | valorant | other; null when unknown. */
  esportsGame?: string | null;
  outcomeId: string;
  outcomeLabel: string;
  side: 'yes' | 'no';
  quote: number;
  oddsType: 'decimal' | 'american' | 'fractional' | 'contract_price';
  decimalOdds: number | null;
  contractPrice: number | null;
  stake: number;
  /** Native venue currency for this leg. */
  currency?: string;
  /** Stake to place in the leg's native currency, when the FX rate is known. */
  stakeNative?: number | null;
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

/** Explicit live contract from GET /api/live/status (observational + gating state). */
export interface LiveStatusProvider {
  id: string;
  displayName: string;
  configured: boolean;
  status: 'connected' | 'degraded' | 'disabled';
  reason: string;
  lastSuccessAt: string | null;
  lastError: string | null;
  /** Last game/PING frame for push providers such as Polymarket Sports WS. */
  lastMessageAt?: string | null;
  /** Reconnect attempts observed by a push provider. */
  reconnects?: number;
}

export interface LiveStatusMarket {
  provider: string;
  externalEventId: string;
  externalMarketId: string | null;
}

export interface LiveStatusEvent {
  id: string;
  sport: string;
  kind: 'match' | 'outright' | 'future' | 'unknown';
  title: string;
  league: string | null;
  scheduledStartAt: string | null;
  status: 'scheduled' | 'running' | 'paused' | 'finished' | 'canceled' | 'postponed';
  statusSource: string | null;
  statusUpdatedAt: string | null;
  statusDetail: string | null;
  marketCount: number;
  markets: LiveStatusMarket[];
}

export interface NoLiveMatchMarket extends LiveStatusMarket {
  canonicalEventId: string;
  title: string;
  status: LiveStatusEvent['status'];
  statusSource: string | null;
  statusUpdatedAt: string | null;
  scheduledStartAt: string | null;
  reason: string;
}

export interface LiveStatusResponse {
  generatedAt: string;
  timezone: 'UTC';
  status: 'live' | 'no_live' | 'degraded' | 'disabled';
  live: boolean;
  enabled: boolean;
  /** Phase 3: live worker may use provider status instead of the schedule. */
  gatingEnabled: boolean;
  /** True when the latest provider status observation is within the window. */
  statusFresh: boolean;
  statusMaxAgeMs: number;
  gatingReason: string;
  providers: LiveStatusProvider[];
  liveMatchEventCount: number;
  liveMatchMarketCount: number;
  liveEvents: LiveStatusEvent[];
  noLiveMatchMarkets: NoLiveMatchMarket[];
  reason: string;
  lastStatusUpdateAt: string | null;
  lastStatusUpdate: {
    canonicalEventId: string;
    status: LiveStatusEvent['status'];
    statusSource: string | null;
    statusUpdatedAt: string;
    statusDetail: string | null;
  } | null;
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
    /** Cumulative-depth execution fields (optional for older rows). */
    budgetUsd?: number;
    topAskPrice?: number | null;
    topAskSize?: number | null;
    averagePrice?: number | null;
    allInAveragePrice?: number | null;
    filledShares?: number | null;
    contractCostUsd?: number | null;
    feeUsd?: number | null;
    maxExecutableShares?: number | null;
    maxExecutableBudget?: number | null;
    depthSufficient?: boolean;
    liquiditySufficient?: boolean;
    /** ROI at the full bankroll; null when depth cannot fill it. */
    bankrollRoiPercent?: number | null;
    /** ROI at the largest size that actually fits. */
    executableRoiPercent?: number | null;
    depthCapped?: boolean;
    reason?: string | null;
    /** Payout per contract share used in the execution plan. */
    contractPayout?: number;
    /** Taker fee rate applied to the contract leg. */
    takerFeeRate?: number;
    /** Effective cost per unit payout of the non-contract legs. */
    otherCostPerPayout?: number;
    /** Cash staked on non-contract legs per contract share. */
    otherStakePerShare?: number;
    /** Other-leg liquidity cap in contract shares; null means unbounded. */
    maxSharesByOtherLegs?: number | null;
  } | null;
  impliedProbabilitySum: number;
  grossRoiPercent: number;
  netRoiPercent: number | null;
  isPreliminary: boolean;
  /** Source-independent market family, used to keep a pinned detail current. */
  marketKey?: string;
  /** True when any leg is an in-play price. */
  isLive?: boolean;
  /**
   * True only on rows that were already visible and are kept below the normal
   * ROI floor so a price move updates the card instead of replacing it.
   */
  sticky?: boolean;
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

export type FiftyFiftyWarningCode = 'event_not_confirmed' | 'preliminary';

/**
 * One settlement combination at a 50c Polymarket resolution. P&L is calculated
 * against `FiftyFiftyScenario.totalOutlayUsd`, not against a single leg.
 */
export interface FiftyFiftyOutcome {
  /** P&L of the bookmaker leg alone; a returned stake is not P&L. */
  bookmakerPnlUsd: number;
  polyPayoutUsd: number;
  /** Polymarket payout minus contract cost and fees. */
  polyNetUsd: number;
  /** Combined net P&L across both legs. */
  netPnlUsd: number;
  /** netPnlUsd / totalOutlayUsd * 100. */
  roiPercent: number;
}

export interface FiftyFiftyCancellationOutcome extends FiftyFiftyOutcome {
  /** Cash returned by the bookmaker; explicitly not profit. */
  bookmakerStakeReturnedUsd: number;
}

export interface FiftyFiftyBookmakerWinsOutcome extends FiftyFiftyOutcome {
  /** Winning bookmaker payout including the stake. */
  bookmakerPayoutUsd: number;
}

/**
 * Cancellation/void scenario: the bookmaker returns the stake while
 * Polymarket resolves the contract at $0.50 per share. This is not an
 * arbitrage claim. An unconfirmed/preliminary pair is returned as an estimate.
 */
export interface FiftyFiftyScenario {
  contractSourceId: string;
  bookmakerSourceId: string;
  eventReviewStatus: 'auto' | 'needs_review' | 'confirmed' | 'rejected' | null;
  eventConfirmed: boolean;
  /** Fees/FX are still unverified; show the scenario with a warning. */
  preliminary: boolean;
  /** True when at least one warning applies; never label this as confirmed. */
  estimate: boolean;
  warnings: FiftyFiftyWarningCode[];
  filledShares: number;
  polyStakeUsd: number;
  polyFeesUsd: number;
  bookmakerStakeUsd: number;
  bookmakerOdds: number;
  /** Contract cost + fees + bookmaker stake: the ROI denominator. */
  totalOutlayUsd: number;
  roiBasis: 'total_committed_outlay';
  /** Cancelled/void: stake returned, Polymarket pays 50c per share. */
  cancellation: FiftyFiftyCancellationOutcome;
  bookmakerLoses: FiftyFiftyOutcome;
  bookmakerWins: FiftyFiftyBookmakerWinsOutcome;
  depthSufficient: boolean;
  executableOnly: boolean;
  maxExecutableShares: number | null;
  maxExecutableBudgetUsd: number | null;
  budgetUsd: number;
}

export interface OpportunityHistoryLeg {
  sourceId: string;
  /** Decimal odds (contract: 1 / all-in effective price). */
  odds: number | null;
  /** Raw contract price in 0..1; null for a bookmaker leg. */
  price: number | null;
}

export interface OpportunityHistoryPoint {
  at: string;
  roiPercent: number;
  grossRoiPercent: number;
  netRoiPercent: number | null;
  legs: OpportunityHistoryLeg[];
  sourceInitiator: string | null;
  bankroll: number;
}

export interface OpportunityHistoryResponse {
  opportunityId: string;
  window: '5m' | '15m' | '1h' | 'all';
  points: OpportunityHistoryPoint[];
  total: number;
  sampledFrom: number;
}

/** Scoped snapshot returned while a detail is pinned. */
export interface PinnedDetail {
  opportunity: ArbitrageOpportunity;
  event: CanonicalEvent | null;
  pinned: boolean;
  stale: boolean;
  pinnedAt: string | null;
  updatedAt: string;
  eventFinished: boolean;
  bankrollUsd: number;
  fiftyFifty: FiftyFiftyScenario | null;
}

export interface ProcessingRunStats {  startedAt: string;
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
  error?: { message?: string };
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

export type DisplayCurrency = 'USD' | 'RUB';

export interface UsdRubRate {
  base: 'USD';
  quote: 'RUB';
  /** RUB per 1 USD. */
  rate: number;
  provider: 'coinbase' | 'cbr' | 'manual';
  sourceUrl: string | null;
  kind: 'market' | 'official' | 'manual';
  fetchedAt: string;
  stale: boolean;
  note: string;
}

export const DEFAULT_THRESHOLDS: EngineThresholds = {
  minPredictionMarketVolumeUsd: 500,
  requirePredictionVolume: true,
  mixedMaxPlausibleRoiPercent: 5,
};

let csrfToken = '';

export function setCsrfToken(value: string): void {
  csrfToken = value;
}

function sessionExpired(): never {
  window.dispatchEvent(new Event('p756:unauthorized'));
  throw new UnauthorizedError();
}

function csrfHeaders(): Record<string, string> {
  return csrfToken ? { 'x-csrf-token': csrfToken } : {};
}

async function request<T>(path: string): Promise<T> {
  const res = await fetch(path, {
    credentials: 'include',
    headers: { accept: 'application/json' },
  });
  if (res.status === 401) sessionExpired();
  if (!res.ok) throw new ApiError(`GET ${path} failed: ${res.status}`, res.status);
  const body = (await res.json()) as Envelope<T>;
  if (!body.ok) throw new Error(`GET ${path} returned an error envelope`);
  return body.data;
}

export async function login(username: string, password: string): Promise<AuthSession> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    credentials: 'include',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = (await res.json().catch(() => null)) as
    | (Envelope<AuthSession> & { error?: { message?: string } })
    | null;
  if (!res.ok || !body?.ok) {
    throw new Error(body?.error?.message ?? `Вход не выполнен (${res.status})`);
  }
  setCsrfToken(body.data.csrfToken);
  return body.data;
}

export async function me(): Promise<AuthSession> {
  const res = await fetch('/api/auth/me', {
    credentials: 'include',
    headers: { accept: 'application/json' },
  });
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) throw new Error(`GET /api/auth/me failed: ${res.status}`);
  const body = (await res.json()) as Envelope<AuthSession>;
  if (!body.ok) throw new Error('Auth envelope is invalid');
  setCsrfToken(body.data.csrfToken);
  return body.data;
}

export async function logout(): Promise<void> {
  await fetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'include',
    headers: { accept: 'application/json', ...csrfHeaders() },
  });
  setCsrfToken('');
}

export const api = {
  sources: () => request<SourceHealth[]>('/api/sources'),
  // Bypass a stale browser/CDN cache when a venue is enabled at runtime.
  sourceCatalog: () => request<SourceCatalogEntry[]>(`/api/sources/catalog?ts=${Date.now()}`),
  rates: () => request<UsdRubRate>('/api/rates'),
  /** Live worker freshness snapshots, polled alongside the SSE tick. */
  live: (_limit = 500) => request<SourceHealthSnapshot[]>('/api/collectors/live'),
  /** Explicit canonical live status; also explains the Live-tab empty state. */
  liveStatus: () => request<LiveStatusResponse>('/api/live/status'),
  odds: (source: string, limit = 500, offset = 0) =>
    request<OddsQuote[]>(`/api/odds?${new URLSearchParams({ source, limit: String(limit), offset: String(offset) })}`),
  /**
   * Same endpoint with the server's total count. The diagnostics tab needs both
   * the page and the total; asking for them in two requests doubled the cost.
   */
  oddsPage: async (
    source: string,
    limit = 500,
    offset = 0,
  ): Promise<{ rows: OddsQuote[]; total: number }> => {
    const qs = new URLSearchParams({ source, limit: String(limit), offset: String(offset) });
    const res = await fetch(`/api/odds?${qs}`, {
      credentials: 'include',
      headers: { accept: 'application/json' },
    });
    if (res.status === 401) sessionExpired();
    if (!res.ok) throw new Error(`GET odds failed: ${res.status}`);
    const body = (await res.json()) as Envelope<OddsQuote[]>;
    if (!body.ok) throw new Error('GET odds returned an error envelope');
    return { rows: body.data, total: Number(body.meta?.total ?? 0) };
  },
  oddsCount: async (source: string): Promise<number> => {
    const res = await fetch(`/api/odds?${new URLSearchParams({ source, limit: '1' })}`, {
      credentials: 'include',
      headers: { accept: 'application/json' },
    });
    if (res.status === 401) sessionExpired();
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
    const res = await fetch(path, {
      credentials: 'include',
      headers: { accept: 'application/json' },
    });
    if (res.status === 401) sessionExpired();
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
      credentials: 'include',
      headers: { 'content-type': 'application/json', ...csrfHeaders() },
      body: JSON.stringify({ decision, note }),
    });
    if (!res.ok) throw new Error(`POST review failed: ${res.status}`);
    return ((await res.json()) as Envelope<CanonicalEvent>).data;
  },
  restartCollector: async (source: string) => {
    await fetch(`/api/collectors/${encodeURIComponent(source)}/restart`, {
      method: 'POST',
      credentials: 'include',
      headers: csrfHeaders(),
    });
  },
  referrals: () => request<Record<string, string>>('/api/referrals'),
  saveVenues: async (sources: string[]): Promise<AuthSession> => {
    const res = await fetch('/api/auth/venues', {
      method: 'PUT',
      credentials: 'include',
      headers: { 'content-type': 'application/json', ...csrfHeaders() },
      body: JSON.stringify({ sources, onboarded: true }),
    });
    if (res.status === 401) sessionExpired();
    const body = await res.json().catch(() => null) as Envelope<AuthSession> | null;
    if (!res.ok || !body?.ok) throw new Error(body?.error?.message ?? `Сохранение площадок не удалось (${res.status})`);
    setCsrfToken(body.data.csrfToken);
    return body.data;
  },
  stats: () => request<StatsResponse>('/api/stats'),
  detail: (id: string, bankroll?: number) => {
    const qs = bankroll === undefined ? '' : `?${new URLSearchParams({ bankroll: String(bankroll) })}`;
    return request<ArbitrageOpportunity & { calculation: unknown }>(
      `/api/arbitrage/${encodeURIComponent(id)}${qs}`,
    );
  },
  /**
   * Pin an open detail; from now on the backend rebuilds it even if ROI < 0.
   * `marketKey` lets a re-pin after a backend restart recover the same market
   * family even when the exact row already left the positive feed.
   */
  pinArbitrage: async (
    id: string,
    bankroll?: number,
    marketKey?: string | null,
    legSignature?: string | null,
  ): Promise<PinnedDetail> => {
    const params = new URLSearchParams();
    if (bankroll !== undefined) params.set('bankroll', String(bankroll));
    if (marketKey) params.set('marketKey', marketKey);
    if (legSignature) params.set('legSignature', legSignature);
    const query = params.toString();
    const qs = query ? `?${query}` : '';
    const res = await fetch(`/api/arbitrage/${encodeURIComponent(id)}/pin${qs}`, {
      method: 'POST',
      credentials: 'include',
      headers: { accept: 'application/json', ...csrfHeaders() },
    });
    if (res.status === 401) sessionExpired();
    const body = await res.json().catch(() => null) as Envelope<PinnedDetail> | null;
    if (!res.ok || !body?.ok) {
      throw new ApiError(
        body?.error?.message ?? `Не удалось закрепить деталь (${res.status})`,
        res.status,
      );
    }
    return body.data;
  },
  unpinArbitrage: async (id: string): Promise<void> => {
    const res = await fetch(`/api/arbitrage/${encodeURIComponent(id)}/pin`, {
      method: 'DELETE',
      credentials: 'include',
      headers: { accept: 'application/json', ...csrfHeaders() },
    });
    if (res.status === 401) sessionExpired();
    if (!res.ok) throw new Error(`Не удалось снять закрепление (${res.status})`);
  },
  pinnedDetail: (id: string, bankroll?: number) => {
    const qs = bankroll === undefined ? '' : `?${new URLSearchParams({ bankroll: String(bankroll) })}`;
    return request<PinnedDetail>(`/api/arbitrage/${encodeURIComponent(id)}/detail${qs}`);
  },
  arbitrageHistory: (id: string, window: '5m' | '15m' | '1h' | 'all') =>
    request<OpportunityHistoryResponse>(
      `/api/arbitrage/${encodeURIComponent(id)}/history?${new URLSearchParams({ window })}`,
    ),
};

export interface StreamSnapshot {
  protocol: 1;
  type: 'snapshot';
  seq: number;
  seenAt: string;
  opportunities: ArbitrageOpportunity[];
  sources: SourceHealth[];
  lastRun: ProcessingRunStats | null;
}

export interface StreamDelta {
  protocol: 1;
  type: 'delta';
  seq: number;
  baseSeq: number;
  seenAt: string;
  upserts: ArbitrageOpportunity[];
  removes: string[];
  sources?: SourceHealth[];
  lastRun?: ProcessingRunStats | null;
}

export type StreamPayload = StreamSnapshot | StreamDelta;

/** Server-sent events subscription with automatic reconnect and sequence sync. */
export function subscribeToStream(
  onData: (p: StreamPayload) => void,
  bankroll?: number,
): () => void {
  let source: EventSource | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let lastSeq = 0;
  let closed = false;
  const path = bankroll === undefined
    ? '/api/stream'
    : `/api/stream?${new URLSearchParams({ bankroll: String(bankroll) })}`;

  const reconnect = (delayMs = 1000) => {
    source?.close();
    if (closed || retry !== null) return;
    retry = setTimeout(() => {
      retry = null;
      connect();
    }, delayMs);
  };

  const connect = () => {
    if (closed) return;
    lastSeq = 0;
    source = new EventSource(path);

    const handle = (e: MessageEvent) => {
      let payload: StreamPayload;
      try {
        payload = JSON.parse(e.data) as StreamPayload;
      } catch {
        return;
      }
      if (payload.type === 'snapshot' || (payload as { type?: string }).type === undefined) {
        // Legacy `update` frames had no protocol wrapper; upgrade them to a
        // snapshot so a rolling backend/frontend restart still works.
        const snapshot = payload.type === 'snapshot'
          ? payload
          : {
            protocol: 1 as const,
            type: 'snapshot' as const,
            seq: lastSeq + 1,
            seenAt: (payload as unknown as StreamSnapshot).seenAt
              ?? (payload as unknown as { lastRun?: ProcessingRunStats | null }).lastRun?.finishedAt
              ?? new Date().toISOString(),
            opportunities: (payload as unknown as StreamSnapshot).opportunities ?? [],
            sources: (payload as unknown as StreamSnapshot).sources ?? [],
            lastRun: (payload as unknown as StreamSnapshot).lastRun ?? null,
          };
        lastSeq = snapshot.seq;
        onData(snapshot);
        return;
      }
      if (payload.type !== 'delta') return;
      if (payload.baseSeq !== lastSeq) {
        // A dropped frame cannot be repaired locally; get a fresh snapshot.
        reconnect(250);
        return;
      }
      lastSeq = payload.seq;
      onData(payload);
    };

    source.addEventListener('snapshot', handle as EventListener);
    source.addEventListener('delta', handle as EventListener);
    source.addEventListener('update', handle as EventListener);

    source.onerror = () => {
      reconnect(1000);
    };
  };

  connect();

  return () => {
    closed = true;
    if (retry) clearTimeout(retry);
    source?.close();
  };
}
