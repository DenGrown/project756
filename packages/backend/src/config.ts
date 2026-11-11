/**
 * Runtime configuration. Every value can be overridden by env vars so that
 * no secret ever needs to live in source control.
 */

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v.trim() === '') return fallback;
  const parsed = Number(v);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

function str(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v.trim() === '' ? fallback : v;
}

export const config = {
  server: {
    host: str('HOST', '127.0.0.1'),
    port: num('PORT', 4000),
    corsOrigin: str('CORS_ORIGIN', 'http://localhost:5173'),
    rateLimitPerMinute: num('RATE_LIMIT_PER_MINUTE', 3000),
    /** Manual /api/run is off by default; only the scheduler may poll venues. */
    allowManualRun: bool('ALLOW_MANUAL_RUN', false),
    /** Token for destructive local-admin endpoints; empty uses data/admin-token.txt. */
    adminToken: str('ADMIN_TOKEN', ''),
  },

  auth: {
    /** Session lifetime; 7 days by default. */
    sessionTtlHours: num('AUTH_SESSION_TTL_HOURS', 24 * 7),
    cookieName: str('AUTH_COOKIE_NAME', 'p756_session'),
    /** Set true behind HTTPS/Cloudflare Tunnel; false for localhost HTTP. */
    cookieSecure: bool('AUTH_COOKIE_SECURE', false),
    /** Per-IP+username login attempts per minute. */
    loginRateLimitPerMinute: num('AUTH_LOGIN_RATE_LIMIT', 10),
    /** First-run admin; a random password is written to data/ if this is empty. */
    initialAdminUsername: str('ADMIN_USERNAME', 'admin'),
    initialAdminPassword: str('ADMIN_PASSWORD', ''),
  },

  admin: {
    /** The local operator panel is deliberately bound to loopback only. */
    host: str('ADMIN_HOST', '127.0.0.1'),
    port: num('ADMIN_PORT', 4001),
    /** Optional Windows service names; when set, panel uses sc.exe. */
    backendService: str('P756_BACKEND_SERVICE', ''),
    frontendService: str('P756_FRONTEND_SERVICE', ''),
  },

  db: {
    /** node:sqlite is built into Node >= 22.5, so there is no native build step. */
    file: str('DATABASE_FILE', './data/project756.db'),
  },

  scheduler: {
    enabled: bool('SCHEDULER_ENABLED', true),
    /** Full pipeline interval. */
    intervalMs: num('POLL_INTERVAL_MS', 60_000),
    /** Only sources that are actually connected get polled. */
    pollTimeoutMs: num('POLL_TIMEOUT_MS', 20_000),
    /** Minimum gap between two fetches of the same source. */
    minSourceIntervalMs: num('MIN_SOURCE_INTERVAL_MS', 30_000),
    /** Retention for odds history / run records. */
    retentionHours: num('RETENTION_HOURS', 72),
  },

  /**
   * Canonical sports included in collection, matching and the engine.
   *
   * The product is deliberately esports-only for now. Adapters that support a
   * sport selector fetch just these disciplines; every remaining adapter is
   * filtered again at the pipeline boundary, so a traditional-sport price can
   * never enter an event, a comparison or the public API.
   */
  sports: {
    /** Comma-separated canonical slugs; `all` restores the old all-sports mode. */
    enabled: str('ENABLED_SPORTS', 'esports')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  },

  /**
   * Phase 1 canonical event status registry. Off by default: no canonical rows
   * are written and GET /api/live/status reports "disabled". Turning it on
   * stores canonical events/refs for verification but does NOT change live
   * gating, matching, the engine or the existing `isLive` flag.
   */
  eventStatus: {
    enabled: bool('EVENT_STATUS_ENABLED', false),
    /**
     * A provider status older than this is not trusted for live gating. The
     * sports push feed refreshes `status_updated_at` on every matching frame,
     * so a quiet live match stays fresh as long as the provider keeps talking.
     */
    maxAgeMs: num('EVENT_STATUS_MAX_AGE_MS', 10 * 60_000),
    /**
     * Phase 3: let the Polymarket live worker use the canonical provider
     * status as its live predicate instead of the Gamma schedule. Off by
     * default and additionally inert while EVENT_STATUS_ENABLED is off.
     */
    liveGating: {
      enabled: bool('EVENT_STATUS_LIVE_GATING', false),
    },
    /**
     * Read-only Polymarket sports push feed. It is deliberately behind BOTH
     * EVENT_STATUS_ENABLED and this flag: Phase 2A only records observations,
     * it never feeds matching, eligibleSportQuote, the engine or `isLive`.
     */
    polymarketSportsWs: {
      enabled: bool('POLYMARKET_SPORTS_WS_ENABLED', false),
      url: str('POLYMARKET_SPORTS_WS_URL', 'wss://sports-api.polymarket.com/ws'),
      /** First reconnect delay; doubles up to reconnectMaxMs. */
      reconnectBaseMs: num('POLYMARKET_SPORTS_WS_RECONNECT_BASE_MS', 1_000),
      reconnectMaxMs: num('POLYMARKET_SPORTS_WS_RECONNECT_MAX_MS', 30_000),
      /** No frame/ping for this long means the socket is stale and is recycled. */
      pingTimeoutMs: num('POLYMARKET_SPORTS_WS_PING_TIMEOUT_MS', 45_000),
    },
    gammaCatalog: {
      /** How often the open Gamma esports catalogue is re-mapped by gameId. */
      syncIntervalMs: num('POLYMARKET_GAMMA_SYNC_INTERVAL_MS', 15 * 60_000),
      maxPages: num('POLYMARKET_GAMMA_MAX_PAGES', 10),
    },
    pandascore: {
      /** Optional provider. No requests are made in Phase 1. */
      enabled: bool('PANDASCORE_ENABLED', false),
      token: str('PANDASCORE_TOKEN', ''),
      baseUrl: str('PANDASCORE_API_URL', 'https://api.pandascore.co'),
      timeoutMs: num('PANDASCORE_TIMEOUT_MS', 10_000),
    },
  },

  /**
   * Polymarket CLOB market WebSocket (Phase 2B).
   *
   * Off by default. When enabled, the Polymarket live worker owns exactly one
   * socket, keeps the full bid/ask ladder per subscribed token, and feeds the
   * adapter from that cache. A missing, stale or disconnected cache falls back
   * to the existing HTTP `POST /books` path; the flag never changes matching,
   * live gating or `eligibleSportQuote`.
   */
  polymarket: {
    clobWs: {
      enabled: bool('POLYMARKET_CLOB_WS_ENABLED', false),
      url: str(
        'POLYMARKET_CLOB_WS_URL',
        'wss://ws-subscriptions-clob.polymarket.com/ws/market',
      ),
      /** Client text PING cadence (protocol expects 10 s). */
      pingIntervalMs: num('POLYMARKET_CLOB_WS_PING_INTERVAL_MS', 10_000),
      /** No PONG/frame for this long recycles the socket. */
      pingTimeoutMs: num('POLYMARKET_CLOB_WS_PING_TIMEOUT_MS', 30_000),
      reconnectBaseMs: num('POLYMARKET_CLOB_WS_RECONNECT_BASE_MS', 1_000),
      reconnectMaxMs: num('POLYMARKET_CLOB_WS_RECONNECT_MAX_MS', 30_000),
      /** Cached books older than this are ignored in favour of HTTP /books. */
      maxBookAgeMs: num('POLYMARKET_CLOB_WS_MAX_BOOK_AGE_MS', 10_000),
    },
  },

  collectors: {
    /** Local polls adapters; hub reads snapshots written by local workers. */
    mode: str('COLLECTOR_MODE', 'local'),
    /** Upper limit for snapshots; the engine's freshness window may be shorter. */
    maxSnapshotAgeMs: num('COLLECTOR_MAX_SNAPSHOT_AGE_MS', 180_000),
    /** Live snapshots are short-lived: a live price is only usable for seconds. */
    maxLiveSnapshotAgeMs: num('LIVE_SNAPSHOT_MAX_AGE_MS', 15_000),
    /** Hub recomputes independently of the workers' schedules. */
    hubIntervalMs: num('COLLECTOR_HUB_INTERVAL_MS', 30_000),
  },

  freshness: {
    /** A quote older than this is never treated as a current price. */
    maxQuoteAgeMs: num('MAX_QUOTE_AGE_MS', 180_000),
    /** Live prices are only usable for a few seconds. */
    maxLiveQuoteAgeMs: num('MAX_LIVE_QUOTE_AGE_MS', 10_000),
    /** Max allowed difference in observation time between two prematch legs. */
    maxLegSkewMs: num('MAX_LEG_SKEW_MS', 45_000),
    /** Live legs change much faster, so they get their own, tighter skew limit. */
    maxLiveLegSkewMs: num('MAX_LIVE_LEG_SKEW_MS', 10_000),
    /**
     * Compare the venue's own update timestamp with wall clock for live quotes.
     * Default off for rollout: enabling it can hide legitimately quiet books,
     * so the rollout is explicit and observable via staleQuotes.
     */
    liveSourceAgeGateEnabled: bool('LIVE_SOURCE_AGE_GATE_ENABLED', false),
    /**
     * Only sources whose `sourceUpdatedAt` semantics are verified as
     * price/update time. Cloudbet's Last-Modified and 1win's event clock are
     * intentionally excluded: they can be old while the live price is valid.
     */
    liveSourceAgeGateSources: str(
      'LIVE_SOURCE_AGE_GATE_SOURCES',
      'melbet,polymarket',
    ).split(',').map((s) => s.trim()).filter(Boolean),
    /** Venue update age above this is stale even when our poller just saw it. */
    maxLiveSourceAgeMs: num('MAX_LIVE_SOURCE_AGE_MS', 60_000),
    /** Hide live rows whose observedAt legs exceed the live skew gate. */
    liveStaleHardGateEnabled: bool('LIVE_STALE_HARD_GATE_ENABLED', false),
    /**
     * If a source fails, keep its last price for history only, but mark it
     * stale so it can never appear in the "current" list.
     */
    markStaleOnSourceFailure: true,
  },

  matching: {
    /** Event matches below this confidence go to manual review, not auto-accept. */
    autoAcceptConfidence: num('MATCH_AUTO_ACCEPT_CONFIDENCE', 0.9),
    /** Matches below this are outright rejected. */
    rejectBelowConfidence: num('MATCH_REJECT_BELOW', 0.55),
    /** Max |startTime difference| to consider two events the same. */
    maxStartTimeSkewMs: num('MATCH_MAX_START_SKEW_MS', 36 * 60 * 60 * 1000),
    /**
     * Stable canonical-id prototype (CANONICAL_ID_STABLE=false).
     *
     * Off by default. When enabled, the pipeline also runs the stable matcher
     * in memory and logs a shadow comparison (`evt2-*` vs `evt-*`). It does
     * NOT replace the matcher's ids, quotes, engine input, API payloads,
     * persisted events or canonical registry. Switching public ids requires a
     * separate migration decision.
     */
    stableCanonicalIds: {
      enabled: bool('CANONICAL_ID_STABLE', false),
      /**
       * Start-time bucket for the stable fixture key. 60 minutes absorbs
       * ordinary cross-venue live-start drift (e.g. 13:00 vs 13:47) while two
       * series of the same teams in one tournament remain distinct.
       */
      timeBucketMs: num('CANONICAL_ID_TIME_BUCKET_MS', 60 * 60 * 1000),
      /**
       * Use the durable `stable_canonical_*` tables for the shadow registry.
       * Off by default. When off, the shadow remains memory-only exactly as
       * before. No public id is changed by this switch.
       */
      durableAliases: bool('CANONICAL_ID_STABLE_DURABLE', false),
      /**
       * Optional JSONL destination for shadow summaries. Empty = log only.
       * The shadow writer never touches the production database.
       */
      shadowJsonlPath: str('CANONICAL_ID_STABLE_SHADOW_JSONL', ''),
    },
  },

  engine: {
    /** Minimum gross ROI (%) before we bother reporting an opportunity. */
    minGrossRoiPercent: num('MIN_GROSS_ROI_PERCENT', 0.5),
    /**
     * Diagnostic mode. When on, the engine also reports combinations that are
     * NOT profitable (negative gross ROI), down to diagnosticFloorRoiPercent.
     * Off by default: the product is an arbitrage screener, so a losing
     * combination is not an "opportunity" unless an operator asks to inspect
     * near-misses to validate the display.
     */
    includeNonArbitrage: bool('ARB_INCLUDE_NON_ARB', false),
    /** Lowest gross ROI (%) reported while includeNonArbitrage is on. */
    diagnosticFloorRoiPercent: num('DIAGNOSTIC_FLOOR_ROI_PERCENT', -10),
    /**
     * Mixed bookmaker/contract baskets above this ROI are treated as
     * implausible: they are still reported, but sorted to the bottom.
     */
    mixedMaxPlausibleRoiPercent: num('MIXED_MAX_PLAUSIBLE_ROI_PERCENT', 5),
    /** Default bankroll used for stakes and cumulative ladder execution. */
    defaultBudget: num('DEFAULT_BUDGET', 100),
    currency: str('DISPLAY_CURRENCY', 'USD'),
    /**
     * Operator policy: every venue is treated as having $1000 available on one
     * leg. Actual displayed depth/limits are still shown on the leg, but they
     * do not veto a comparison. Set ASSUME_UNIVERSAL_DEPTH=false to enforce
     * the venue-reported liquidity instead.
     */
    assumeUniversalDepth: bool('ASSUME_UNIVERSAL_DEPTH', false),
    universalDepthUsd: num('UNIVERSAL_DEPTH_USD', 1000),
    /** Minimum stake unit used when rounding. */
    stakeIncrement: num('STAKE_INCREMENT', 0.01),
    /** Drop opportunities that would need more capital than this. */
    maxBudget: num('MAX_BUDGET', 100_000),
    /**
     * Minimum traded volume (USD) a prediction-market MARKET must show before
     * it is trusted as a real, tradeable book instead of a dead one. Measured
     * on the market we would actually trade, never on the whole event: an
     * event aggregate easily dwarfs a single thin moneyline.
     *
     * 200 keeps most of the Polymarket sports line; 500 is the stricter
     * setting and cuts it to a few dozen markets. The UI shows the figure on
     * every contract leg, so the operator can judge each row on its own.
     */
    minPredictionMarketVolumeUsd: num('MIN_PREDICTION_MARKET_VOLUME_USD', 200),
    /**
     * Floor for per-map/period contract markets ("Map 4 Winner").
     *
     * Polymarket does not publish a traded volume for these child markets at
     * all - the field is simply absent - so the traded-volume gate above cannot
     * be applied to them. The only published size is the displayed order-book
     * liquidity, which is a weaker signal: it says what is quoted, not what has
     * traded. These markets are therefore gated on that figure, with its own
     * floor, and the legs are labelled so the difference is visible.
     */
    minMapMarketLiquidityUsd: num('MIN_MAP_MARKET_LIQUIDITY_USD', 200),
    /**
     * Mandatory: drop any comparison in which a leg's own wording describes a
     * series, aggregate or season market ("best of 7 games", "series winner",
     * "total games played"). Such a price is not the price of one match, and
     * pairing it with a single game produced fake double-digit arbs.
     */
    requireSingleMatchScope: bool('REQUIRE_SINGLE_MATCH_SCOPE', true),
    /**
     * Mandatory: drop any basket whose prediction-market leg has no published
     * volume or trades below the floor above. Turn off only for diagnostics.
     */
    requirePredictionVolume: bool('REQUIRE_PREDICTION_VOLUME', true),
    /**
     * Optional strict depth check. When true, a basket whose stake does not fit
     * at the quoted ask is dropped even in diagnostics; when false (default) the
     * row is kept with an "insufficient displayed liquidity" note, so the
     * operator can judge a smaller size themselves.
     */
    requireLiquidity: bool('REQUIRE_LIQUIDITY', false),
    /**
     * Size used for the size-aware ("what does it cost me for this much") check
     * on a basket with a contract leg. The engine walks that leg's published
     * ask ladder and reports the ROI at this size and the largest size the
     * ladder still supports at a profit.
     */
    depthProbeUsd: num('DEPTH_PROBE_USD', 100),
    /** Kalshi books are thinner; a separate floor keeps its quotes usable. */
    minKalshiNotionalUsd: num('MIN_KALSHI_NOTIONAL_USD', 200),
  },

  http: {
    userAgent: str('HTTP_USER_AGENT', 'Project756/0.1 (+analytics screener)'),
    /** Per-source politeness delay between paginated calls. */
    politenessDelayMs: num('POLITENESS_DELAY_MS', 250),
  },

  /**
   * USD/RUB reference rate used for native leg stakes and the display switch.
   * The rate does not change ROI (it cancels in the unit-payout sum); it is
   * needed to place one leg in RUB and the other in USD on the same bankroll.
   */
  rates: {
    /** auto | coinbase | cbr | manual. Auto = Coinbase, then CBR. */
    provider: str('RATES_PROVIDER', 'auto'),
    /** Explicit RUB per USD; non-zero overrides every network provider. */
    manualUsdRub: num('USD_RUB_RATE', 0),
    refreshMs: num('RATES_REFRESH_MS', 5 * 60_000),
    timeoutMs: num('RATES_TIMEOUT_MS', 8_000),
  },

  /** Browser-session books are polled too; failed access is reported per venue. */
  enabledSources: str('ENABLED_SOURCES', 'polymarket,kalshi,duel,bcgame,roobet,riobet')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  /**
   * BetBy white-label books. Their own endpoints answer a plain HTTP request
   * (no cookie, no token), so the browser is only a fallback - see
   * `sources/browserSession.ts`.
   */
  betby: {
    /** `http` | `browser` | `auto` (auto = HTTP, browser when HTTP comes back empty). */
    transport: str('BETBY_TRANSPORT', 'auto'),
    /** Set false to forbid Chromium entirely, even as a fallback. */
    browserFallback: bool('BETBY_BROWSER_FALLBACK', false),
    /** Politeness gap between book chunks. */
    httpGapMs: num('BETBY_HTTP_GAP_MS', 150),
    /** Hard budget for one book read. */
    httpBudgetMs: num('BETBY_HTTP_BUDGET_MS', 60_000),
    /** Cap on followed chunks, so a runaway version list cannot hammer a brand. */
    httpMaxChunks: num('BETBY_HTTP_MAX_CHUNKS', 40),
    /**
     * Delta hops followed after the snapshot. Each chunk advertises the next
     * cursor in its `version` field; the page follows that chain. Three hops
     * closed the gap from 38-59 missing quotes to 10 (0.18%) in the acceptance
     * run, so the default is deliberately small.
     */
    httpDeltaHops: num('BETBY_HTTP_DELTA_HOPS', 3),
    /**
     * Below this the HTTP read is treated as broken. The esports book is
     * intentionally smaller than the all-sports book: 148–180 live/prematch
     * quotes is a healthy venue, so 200 was rejecting valid snapshots.
     */
    httpMinQuotes: num('BETBY_HTTP_MIN_QUOTES', 80),
  },
} as const;

export type Config = typeof config;
