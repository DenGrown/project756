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
    rateLimitPerMinute: num('RATE_LIMIT_PER_MINUTE', 600),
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

  collectors: {
    /** Local polls adapters; hub reads snapshots written by local workers. */
    mode: str('COLLECTOR_MODE', 'local'),
    /** Upper limit for snapshots; the engine's freshness window may be shorter. */
    maxSnapshotAgeMs: num('COLLECTOR_MAX_SNAPSHOT_AGE_MS', 180_000),
    /** Live snapshots are short-lived: a live price is only usable for seconds. */
    maxLiveSnapshotAgeMs: num('LIVE_SNAPSHOT_MAX_AGE_MS', 60_000),
    /** Hub recomputes independently of the workers' schedules. */
    hubIntervalMs: num('COLLECTOR_HUB_INTERVAL_MS', 30_000),
  },

  freshness: {
    /** A quote older than this is never treated as a current price. */
    maxQuoteAgeMs: num('MAX_QUOTE_AGE_MS', 180_000),
    /** Live prices are only usable for a few seconds. */
    maxLiveQuoteAgeMs: num('MAX_LIVE_QUOTE_AGE_MS', 45_000),
    /** Max allowed difference in observation time between two legs of one arb. */
    maxLegSkewMs: num('MAX_LEG_SKEW_MS', 45_000),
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
    /** Default assumed bankroll used for the stake distribution example. */
    defaultBudget: num('DEFAULT_BUDGET', 1000),
    currency: str('DISPLAY_CURRENCY', 'USD'),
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
    depthProbeUsd: num('DEPTH_PROBE_USD', 1000),
    /** Kalshi books are thinner; a separate floor keeps its quotes usable. */
    minKalshiNotionalUsd: num('MIN_KALSHI_NOTIONAL_USD', 200),
  },

  http: {
    userAgent: str('HTTP_USER_AGENT', 'Project756/0.1 (+analytics screener)'),
    /** Per-source politeness delay between paginated calls. */
    politenessDelayMs: num('POLITENESS_DELAY_MS', 250),
  },

  /** Browser-session books are polled too; failed access is reported per venue. */
  enabledSources: str('ENABLED_SOURCES', 'polymarket,kalshi,duel,bcgame,roobet,riobet,gamdom')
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
    /** Below this the HTTP read is treated as broken and the browser takes over. */
    httpMinQuotes: num('BETBY_HTTP_MIN_QUOTES', 200),
  },
} as const;

export type Config = typeof config;
