/**
 * Project756 - unified domain model.
 *
 * Design rule from the spec: the raw value reported by a source is NEVER
 * silently overwritten by a "normalized" value. Both are stored side by side
 * and the semantics of any conversion are recorded explicitly.
 */

export type SourceId =
  | '1win'
  | 'polymarket'
  | 'kalshi'
  | 'pinnacle'
  | 'bcgame'
  | 'gamdom'
  | 'riobet'
  | 'duel'
  | 'roobet'
  | '500casino'
  | 'cloudbet'
  | 'olimpbet'
  | 'pari'
  | 'fonbet'
  | 'shuffle'
  | 'stake'
  | 'winline'
  | 'csgopositive'
  | 'vbet';

/** connected | degraded | disconnected */
export type SourceStatus = 'connected' | 'degraded' | 'disconnected';

/**
 * How the source natively expresses a price.
 * - decimal         : 2.10  (return per 1 unit staked, incl. stake)
 * - american        : +150 / -200
 * - fractional      : 21/10
 * - contract_price  : binary/contract market price paid for a YES (or NO) share
 *                     settled at $1 on YES and $0 on NO. NOT interchangeable
 *                     with a decimal odds value on its own.
 */
export type OddsType = 'decimal' | 'american' | 'fractional' | 'contract_price';

/**
 * Canonical, exchange-agnostic market taxonomy.
 * `unsupported` is a first-class value: if we cannot map a venue's market to a
 * well-defined bucket, we must not guess.
 */
export type MarketType =
  | 'match_winner'
  | 'match_winner_no_draw'
  | 'total_points'
  | 'handicap'
  | 'binary_yes_no'
  | 'map_winner'
  | 'prop'
  | 'unsupported';

export type MarketStatus = 'open' | 'suspended' | 'closed' | 'settled' | 'unknown';

/** Which side of a contract / market this quote refers to. */
export type Side = 'yes' | 'no';

export interface SportKey {
  /** Stable slug, e.g. 'soccer', 'esports', 'politics'. */
  key: string;
  /** Human readable name. */
  name: string;
}

/** A quote exactly as the source reported it, before any interpretation. */
export interface RawQuote {
  sourceId: SourceId;
  externalEventId: string;
  externalMarketId: string;
  externalOutcomeId: string;
  /** Raw market title, unmodified. */
  rawEventTitle: string;
  rawMarketTitle: string;
  rawOutcomeLabel: string;
  /**
   * Value in the source's native convention, exactly as reported.
   *
   * Kept as a union on purpose: decimal and contract prices are numeric, but
   * bookmakers frequently publish fractional ("21/10") and American ("+150" /
   * "-110") odds as text. Coercion happens only in the normalizer.
   */
  rawValue: number | string;
  oddsType: OddsType;
  side?: Side;
  currency?: string;
  /** Commission rate applied by the venue on winnings, if known. */
  commissionRate?: number;
  /** Venue-reported tradable size at this price. */
  liquidity?: number;
  /** Venue's own "this data is current as of" timestamp. */
  sourceUpdatedAt?: string;
  /** Venue's own market lifecycle state. */
  marketStatus?: MarketStatus;
  /** Where in the book the price came from: 'ask' | 'bid' | 'last' | 'mid'. */
  priceSide?: 'ask' | 'bid' | 'last' | 'mid';
  /** Clickable deep link to the event on the venue, when the adapter can build one. */
  eventUrl?: string | null;
  metadata?: Record<string, unknown>;
}

/** Our interpretation of a raw quote. Filled by the normalization layer. */
export interface OddsQuote {
  id: string;
  sourceId: SourceId;
  raw: RawQuote;

  /** Assigned by event matching. Null until matched. */
  canonicalEventId: string | null;
  /** Canonical market bucket. */
  marketType: MarketType;
  /** Primary line (total, handicap) when applicable. */
  line: number | null;
  /**
   * The full outcome set this market defines, as declared by the source in
   * `metadata.outcomes`. Without this the engine cannot tell a genuine 2-way
   * market from a 3-way 1X2 that is merely missing a quote, so it must be
   * populated by adapters rather than inferred.
   */
  declaredOutcomes: string[];
  /** Settlement semantics as far as we could determine them. */
  settlementRules: SettlementSemantics;

  outcomeId: string;
  outcomeLabel: string;
  side: Side;

  /**
   * decimal odds: present when the source (or a lossless documented
   * conversion) yields a "gross multiplier per 1 staked, stake included".
   * For contract_price sources this stays null unless cash flows are known,
   * because a price of 0.50 is not the same thing as odds of 2.00.
   */
  decimalOdds: number | null;
  /** Cost to acquire one winning share (contract markets). */
  contractPrice: number | null;
  /** Payout per winning share at settlement (contract markets). */
  contractPayout: number | null;

  currency: string;
  commissionRate: number;
  liquidity: number | null;

  /** When WE observed it. */
  observedAt: string;
  /** When the SOURCE says it last changed. */
  sourceUpdatedAt: string | null;
  marketStatus: MarketStatus;

  /**
   * True when the value is good enough to enter an arbitrage calculation.
   * False for anything we could not convert with defined semantics.
   */
  isArbitrageEligible: boolean;
  /** Why a quote is not eligible. Null when it is. */
  ineligibilityReason: string | null;
  /** Clickable deep link to the event on the venue, when known. */
  eventUrl?: string | null;
  /**
   * True only for values produced by a deterministic demo provider.
   * There is no such provider in the runtime registry; the flag remains so a
   * future fixture run can never be mistaken for a live price.
   */
  isDemo: boolean;
}

export interface SettlementSemantics {
  /**
   * 'stake_included'  : decimal odds, win returns stake*odds, loss returns 0
   * 'binary_share'    : pay `cost`, receive `payout` if outcome hits, else 0
   * 'push_on_void'    : refunded stake
   */
  model: 'stake_included' | 'binary_share' | 'push_on_void' | 'unknown';
  /** Total payout per 1 unit at settlement when the outcome hits. */
  payoutIfHit: number | null;
  /** Total payout per 1 unit at settlement when the outcome misses. */
  payoutIfMiss: number | null;
  /** True when a miss returns something other than 0. */
  refundOnMiss: boolean;
  /** Free-form description of the venue rules we relied on. */
  notes?: string;
}

export interface CanonicalEvent {
  id: string;
  sport: string;
  /** Normalized (lowercased, alias-resolved) participant names. */
  participants: string[];
  /** Original titles seen across sources, for auditing. */
  titles: string[];
  startTime: string | null;
  league: string | null;
  /** sourceId -> external event id */
  externalRefs: Array<{ sourceId: SourceId; externalEventId: string }>;
  /** 0..1 */
  confidence: number;
  matchReason: string;
  /** auto | needs_review | confirmed | rejected */
  reviewStatus: 'auto' | 'needs_review' | 'confirmed' | 'rejected';
  createdAt: string;
  updatedAt: string;
}

export interface ArbitrageLeg {
  sourceId: SourceId;
  outcomeId: string;
  outcomeLabel: string;
  side: Side;
  /** What we pay per unit. */
  quote: number;
  oddsType: OddsType;
  decimalOdds: number | null;
  contractPrice: number | null;
  /** Theoretical stake allocated to this leg for the budget used. */
  stake: number;
  commissionRate: number;
  liquidity: number | null;
  /**
   * Traded volume of this leg's prediction market, in USD, as the venue
   * publishes it for the market itself. Null for bookmaker legs and for
   * prediction markets whose volume is unknown.
   */
  volumeUsd: number | null;
  /**
   * All-in cost of one contract: the quoted price plus the venue's modelled
   * taker fee, in the same 0..1 units as `contractPrice`. This is the number
   * Polymarket shows as "Avg. Price" (38c quoted -> 39.18c all-in). Null for
   * bookmaker legs.
   */
  effectivePrice: number | null;
  /**
   * Published ask ladder for this leg, cheapest first, when the venue showed one
   * (Polymarket). Lets the UI draw the order book and answer "what is the average
   * price for this size" instead of only the best ask.
   */
  askLevels?: Array<{ price: number; size: number }> | null;
  observedAt: string;
  isDemo: boolean;
  /** Clickable deep link to this leg's event on the venue. */
  eventUrl?: string | null;
  /** Why this leg was chosen (best price, only option, ...). */
  selectionReason: string;
}

export type ValidationStatus = 'unverified' | 'candidate' | 'validated' | 'rejected';

/**
 * Size-aware view of a basket that has exactly one contract leg.
 *
 * The quoted ROI is a top-of-book number and holds only for a size the book can
 * fill. This walks the contract leg's published ladder and answers what the
 * operator actually needs: the ROI at a realistic size, and the largest budget
 * whose average price still leaves the basket positive. Absent when the venue
 * published no ladder, instead of guessing depth it never showed.
 */
export interface SizeCheck {
  /** The contract leg the ladder belongs to. */
  sourceId: SourceId;
  /** Size the probe ROI was computed for. */
  probeUsd: number;
  /** ROI at the probe size, null when the book is thinner than the probe. */
  probeRoiPercent: number | null;
  /** Volume-weighted contract price at the probe size. */
  probeAveragePrice: number | null;
  /** Break-even price of the contract leg, above which the basket loses. */
  priceLimit: number;
  /** Largest total budget that still leaves the basket positive. */
  maxBudgetUsd: number | null;
  /** Largest notional on the contract leg at that budget. */
  maxContractUsd: number | null;
}

export type FreshnessStatus = 'fresh' | 'stale' | 'stale_source_down' | 'demo';

/** An arbitrage opportunity as produced by the engine. */
export interface ArbitrageOpportunity {
  id: string;
  canonicalEventId: string;
  eventTitle: string;
  sport: string;
  startTime: string | null;
  marketType: MarketType;
  line: number | null;

  legs: ArbitrageLeg[];

  /**
   * Size-aware pricing of the contract leg (ROI at a realistic size and the
   * largest budget that stays positive). Null when there is no contract leg or
   * the venue published no ladder. See engine/depth.ts.
   */
  sizeCheck?: SizeCheck | null;

  /** Sum of 1/odds across legs. < 1 means a theoretical arb exists. */
  impliedProbabilitySum: number;
  /** ROI before commissions / costs. */
  grossRoiPercent: number;
  /** ROI after the commissions we actually know about. Null if unknown. */
  netRoiPercent: number | null;
  /**
   * True when at least one venue's payout rules are not fully known,
   * so net ROI could not be computed and the figure is preliminary.
   */
  isPreliminary: boolean;
  /** True when any leg is an in-play price. */
  isLive: boolean;

  currency: string;
  budgetUsed: number;
  theoreticalPayout: number;
  theoreticalProfit: number;
  /** Profit after rounding stakes to the venue's minimum unit. */
  roundedProfit: number | null;

  freshnessStatus: FreshnessStatus;
  validationStatus: ValidationStatus;
  /** 0..1 how much we trust event+market matching. */
  confidence: number;
  /** Weakest leg age in seconds at detection time. */
  oldestLegAgeSeconds: number | null;
  /** True if any leg exceeds the configured max skew. */
  hasTimeSkew: boolean;

  isDemo: boolean;
  /** When this combination was first seen. Stable across cycles while it lasts. */
  detectedAt: string;
  /** When the engine last produced it. Lets the UI show "обновлено N с назад". */
  lastSeenAt?: string;
  updatedAt: string;
  /** Human-readable explanation of how this number was produced. */
  notes: string[];
}

export interface SourceHealth {
  sourceId: SourceId;
  displayName: string;
  kind: 'bookmaker' | 'exchange' | 'casino' | 'browser_session';
  status: SourceStatus;
  /** Why the source is in this state. */
  statusReason: string;
  /** True only when we actually reached the venue's real endpoint. */
  officiallyConnected: boolean;
  lastFetchAt: string | null;
  lastSuccessAt: string | null;
  latencyMs: number | null;
  quotesLastRun: number;
  errorCount: number;
  lastError: string | null;
  /** True when prices are deterministic demo data. */
  isDemo: boolean;
  baseUrl: string | null;
  docsUrl: string | null;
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