import type {
  ArbitrageLeg,
  ArbitrageOpportunity,
  CanonicalEvent,
  OddsQuote,
  SizeCheck,
  SourceId,
} from '../domain/types.js';
import {
  analyzeBinaryContract,
  analyzeContractBasket,
  analyzeDecimalOdds,
  netProfitAfterCommission,
  netRoiPercentAfterCommission,
  roundStakesAndRecompute,
} from './math.js';
import { evaluateFreshness, legTimeSkewSeconds, maxLegSkewMsFor } from './freshness.js';
import { classifyMarket, canonicalName } from '../normalization/normalize.js';
import { inferEsportsGame } from '../normalization/sports.js';
import {
  askLadderOf,
  fillForNotional,
  notionalBelowPriceLimit,
  planLadderExecution,
  POLYMARKET_SPORTS_TAKER_FEE_RATE,
} from './depth.js';
import { marketScopeProblem, isAggregateScopeQuote } from '../normalization/marketScope.js';
import { config } from '../config.js';
import { stableId } from '../matching/eventMatcher.js';
import { sameSourceSameEvent, settlementCompatible } from './interpreters.js';

/**
 * Arbitrage engine.
 *
 * Quote families keep their original semantics. Cash-flow normalization is
 * used only after market and settlement compatibility has been checked:
 *
 *  1. Decimal bookmaker markets - mutual coverage across N outcomes (1/K sum).
 *  2. Binary contracts (Polymarket / Kalshi) - pure cash-flow reasoning on a
 *     YES/NO pair. A contract price is never treated as a decimal odds value.
 *  3. Mixed bookmaker/contract full-match baskets - cost per unit of payout.
 *
 * Only two-venue combinations are reported. A result is only reported when
 * every leg is fresh and the outcome set is fully covered; liquidity and fees
 * are checked separately and diagnostic results are not actionable trades.
 */

export interface EngineInput {
  quotes: OddsQuote[];
  events: CanonicalEvent[];
  /** Sources that are currently reachable, used for the stale-source flag. */
  reachableSources: Set<SourceId>;
  now: Date;
  /**
   * Units of each quote currency per one unit of the base currency
   * (`config.engine.currency`, normally USD). E.g. for a USD base and a
   * USD/RUB rate of 80.6: `{ USD: 1, RUB: 80.6 }`.
   *
   * The engine's costs/ROI stay in unit-payout terms and are independent of
   * this map; FX is applied only to the native stake shown for each leg.
   */
  fx?: Record<string, number>;
  /**
   * Opportunity ids an open detail view has pinned and recently visible rows
   * that must keep updating. Those specific rows are also built when their ROI
   * is no longer positive. They are returned separately; the engine never adds
   * them to `opportunities` directly. The pipeline may re-expose a recently
   * visible row as sticky for UI continuity, but counters and alerts ignore it.
   */
  trackedOpportunityIds?: ReadonlySet<string>;
  /**
   * Market families an open detail is pinned to. When the exact id disappears
   * because the selected venue pair changed (for example the bookmaker leg went
   * stale), the same event/market/rules may still have a current row. Tracking
   * the family lets the engine build that negative row for the detail without
   * ever putting it in the public feed.
   */
  trackedMarketKeys?: ReadonlySet<string>;
}

export interface EngineResult {
  opportunities: ArbitrageOpportunity[];
  /** Rows rebuilt only because they are pinned or were recently visible. */
  trackedOpportunities: ArbitrageOpportunity[];
  /** Counters for the run statistics. */
  marketsCompared: number;
  unsupportedMarkets: number;
  incompleteOutcomeSets: number;
  staleQuotes: number;
}

/** Group key identifying a comparable market across venues. */
interface GroupKey {  canonicalEventId: string;
  marketType: string;
  line: number | null;
  /** BetBy market identifiers distinguish 1X2, regulation, OT and other result rules. */
  betbyMarketId?: string;
  /** For contracts, the venue-native market id. */
  contractMarketId?: string;
  /** True for a mutually-exclusive contract basket (e.g. a football 1X2). */
  basket?: boolean;
  /** The declared outcome roles of a basket, sorted, e.g. ['away','draw','home']. */
  roles?: string[];
  /** In-play vs prematch: the two must never share a comparable group. */
  isLive?: boolean;
}

/**
 * Traded volume of a prediction market, in USD, for the MARKET we would trade.
 *
 * Deliberately not the event total: one event can carry a dozen markets and its
 * aggregate volume/liquidity is orders of magnitude larger than the single
 * moneyline we would actually take. Using the aggregate is how a market where
 * $58 ever changed hands came to look like a $13k book.
 */
function quoteEsportsGame(quote: OddsQuote): string | null {
  return inferEsportsGame(
    quote.raw.metadata?.esportsGame,
    quote.raw.metadata?.league,
    quote.raw.rawEventTitle,
    quote.raw.rawMarketTitle,
  );
}

function predictionVolumeUsd(quote: OddsQuote): number | null {
  const value = quote.raw.metadata?.volumeUsd;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

const PREDICTION_VENUE_LABELS: Partial<Record<SourceId, string>> = {
  polymarket: 'Polymarket',
  kalshi: 'Kalshi',
};

/** Base currency used for the budget/ROI and the opportunity totals. */
function baseCurrencyUnit(): string {
  return (config.engine.currency || 'USD').toUpperCase();
}

/**
 * Convert a base-currency stake into the stake to place on this venue.
 *
 * `fx` maps each currency to units per base unit, so a RUB leg uses
 * `stake * RUB/USD` when the base is USD. Returns null when the rate is not
 * known: the engine must never pretend that 1000 RUB is 1000 USD.
 */
function nativeStakeOf(
  quote: OddsQuote,
  baseStake: number,
  fx: Record<string, number> | undefined,
): number | null {
  const currency = String(quote.currency ?? '').toUpperCase();
  if (!currency) return null;
  const base = baseCurrencyUnit();
  const factor = currency === base ? 1 : fx?.[currency];
  if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) return null;
  return Number((baseStake * factor).toFixed(4));
}

function usd(value: number): string {
  const digits = value < 100 ? 2 : 0;
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** Human-readable note for the operator's universal-depth policy. */
function assumedDepthNote(): string | null {
  if (!config.engine.assumeUniversalDepth) return null;
  return `Depth policy: assumed ${usd(config.engine.universalDepthUsd)} per leg; actual venue limits are not enforced.`;
}

/**
 * All-in cost of one contract: the quoted price plus the modelled taker fee.
 * 38c quoted on Polymarket becomes 39.18c, which is exactly the "Avg. Price"
 * its own widget shows for a fee-enabled sports market.
 */
function allInContractPrice(quote: OddsQuote): number | null {
  if (quote.raw.oddsType !== 'contract_price') return null;
  const effective = effectiveUnitPayoutCost(quote);
  const payout = quote.contractPayout;
  if (effective === null || payout === null || payout <= 0) return null;
  return Number((effective * payout).toFixed(6));
}

/**
 * Mandatory liquidity gate for prediction markets.
 *
 * A contract leg with no published volume, or a volume under the floor, makes
 * the whole comparison untradeable: the displayed price comes from a book where
 * almost nothing trades. Such a basket is not reported at all (in diagnostics
 * mode it is reported with the reason spelled out).
 */
function predictionVolumeProblem(legs: readonly OddsQuote[]): string | null {
  if (!config.engine.requirePredictionVolume) return null;
  const floor = config.engine.minPredictionMarketVolumeUsd;
  const mapFloor = config.engine.minMapMarketLiquidityUsd;
  for (const leg of legs) {
    if (leg.raw.oddsType !== 'contract_price') continue;
    const venue = PREDICTION_VENUE_LABELS[leg.sourceId] ?? leg.sourceId;
    /*
     * Polymarket publishes no traded volume for per-map markets at all - the
     * field is absent, not zero. The only size the venue gives is the displayed
     * order-book liquidity, so these are gated on that instead, with its own
     * floor, and the leg is labelled as a map market.
     */
    if (leg.raw.metadata?.mapMarket === true) {
      if (config.engine.assumeUniversalDepth) continue;
      const displayed = leg.raw.metadata?.displayedLiquidityUsd;
      const liquidity = typeof displayed === 'number' && Number.isFinite(displayed) ? displayed : null;
      if (liquidity === null) {
        return `${venue} does not publish this map market's displayed liquidity, so it cannot be checked against the ${usd(mapFloor)} floor.`;
      }
      if (liquidity < mapFloor) {
        return `${venue} shows ${usd(liquidity)} of displayed liquidity on this map market, under the ${usd(mapFloor)} floor.`;
      }
      continue;
    }
    const volume = predictionVolumeUsd(leg);
    if (volume === null) {
      return `${venue} does not publish this market's traded volume, so it cannot be checked against the ${usd(floor)} floor.`;
    }
    if (volume < floor) {
      return `${venue}: only ${usd(volume)} traded on this market, under the ${usd(floor)} floor.`;
    }
  }
  return null;
}

/**
 * A contract quote belongs to a mutually-exclusive basket when its adapter
 * declared a role set that is not just the default YES/NO pair. A plain
 * "Will X happen?" market declares nothing and stays on the per-market path,
 * which is what stops YES from one market pairing with NO from another.
 */
function isBasketQuote(quote: OddsQuote): boolean {
  if (quote.raw.oddsType !== 'contract_price') return false;
  const roles = quote.declaredOutcomes;
  if (roles.length < 2) return false;
  if (roles.length === 2 && roles.every((r) => r === 'yes' || r === 'no')) return false;
  return true;
}

/** Role of a basket leg, normalized from the adapter's outcome label. */
function basketRole(quote: OddsQuote): string {
  const label = quote.outcomeLabel.trim().toLowerCase();
  if (/^(home|1|h|team 1|homewin)$/.test(label)) return 'home';
  if (/^(draw|x|ничья|tie)$/.test(label)) return 'draw';
  if (/^(away|2|a|team 2|awaywin)$/.test(label)) return 'away';
  return label;
}

/**
 * BetBy result families.
 *
 * The white-label books publish several result market ids. 186 and 219 are both
 * the full-game two-way winner (186 for regulation-only esports/tennis, 219 for
 * "winner including overtime" in basketball/hockey/etc.), so they may meet on
 * the same canonical `match_winner_no_draw` market. A 3-way 1X2 (`1`) is a
 * different covering set and stays keyed by its own market type. Any other id
 * (for example `901`, a period/regulation rule) is kept distinct because we
 * have no proof its settlement rules are equivalent.
 */
function betbyMarketFamily(quote: OddsQuote): string | undefined {
  const id = quote.raw.metadata?.betbyMarketId;
  if (typeof id !== 'string') return undefined;
  if (id === '1' || id === '186' || id === '219') return undefined;
  return id;
}

function groupKeyOf(quote: OddsQuote): GroupKey | null {
  if (!quote.canonicalEventId) return null;

  const isLive = quote.raw.metadata?.isLive === true;

  if (quote.raw.oddsType === 'contract_price') {
    /*
     * A per-map/period contract market ("Map 4 Winner") is a different bet from
     * the match winner and from every other map, so it is keyed by its map
     * number exactly like the bookmaker side, which classifies the same title.
     */
    const mapNumber = quote.raw.metadata?.mapNumber;
    if (typeof mapNumber === 'number' && Number.isFinite(mapNumber) && isBasketQuote(quote)) {
      const roles = [...new Set(quote.declaredOutcomes)].sort();
      return {
        canonicalEventId: quote.canonicalEventId,
        marketType: 'map_winner',
        line: mapNumber,
        basket: true,
        roles,
        isLive,
      };
    }
    if (isBasketQuote(quote)) {
      const roles = [...new Set(quote.declaredOutcomes)].sort();
      const marketType = roles.includes('draw') ? 'match_winner' : 'match_winner_no_draw';
      return { canonicalEventId: quote.canonicalEventId, marketType, line: null, basket: true, roles, isLive };
    }
    return {
      canonicalEventId: quote.canonicalEventId,
      marketType: 'binary_yes_no',
      line: null,
      contractMarketId: quote.raw.externalMarketId,
      isLive,
    };
  }

  const classified = classifyMarket(quote.raw.rawMarketTitle);
  if (classified.marketType === 'unsupported') return null;

  /*
   * The title can be misleading: a two-outcome esports line can be labelled
   * "Match Winner (1X2)" even when its event has no draw outcome at all. Group
   * by the outcomes that actually exist, not by the site's wording. The declared set
   * still drives the completeness check in analyseDecimalGroup, so a genuine
   * 1X2 with a draw remains three-way.
   */
  let marketType = classified.marketType;
  const declared = new Set(quote.declaredOutcomes);
  if (marketType === 'match_winner' && declared.size > 0 && !declared.has('draw')) {
    marketType = 'match_winner_no_draw';
  } else if (marketType === 'match_winner_no_draw' && declared.has('draw')) {
    marketType = 'match_winner';
  }

  return {
    canonicalEventId: quote.canonicalEventId,
    marketType,
    line: classified.line,
    betbyMarketId: betbyMarketFamily(quote),
    isLive,
  };
}

function keyString(key: GroupKey): string {
  const roles = key.roles ? key.roles.join('~') : '';
  return `${key.canonicalEventId}|${key.marketType}|${key.line ?? 'na'}|${key.contractMarketId ?? ''}|${key.betbyMarketId ?? ''}|${roles}|live:${key.isLive ? 1 : 0}`;
}

/**
 * Market role of an outcome: 'home' | 'draw' | 'away' for 1X2, or the side
 * label for contracts. Role matters because two books may label the same
 * outcome with different text.
 */
function outcomeRole(quote: OddsQuote): string {
  if (quote.raw.oddsType === 'contract_price') {
    return quote.side === 'yes' ? 'yes' : 'no';
  }
  const label = quote.outcomeLabel.trim().toLowerCase();
  if (/^(home|1|h|team 1|homewin)$/.test(label)) return 'home';
  if (/^(draw|x|ничья)$/.test(label)) return 'draw';
  if (/^(away|2|a|team 2|awaywin)$/.test(label)) return 'away';
  return label;
}

/**
 * Find the best complete set of roles that uses exactly two venues. Greedily
 * taking the best price on every role often selects one sportsbook's entire
 * book (especially for negative-ROI diagnostics), hiding real comparisons.
 * Match-winner books have only 2 or 3 roles, so enumeration is inexpensive.
 */
function bestCrossVenueLegs(
  byRole: Map<string, OddsQuote[]>,
  roles: string[],
  value: (quote: OddsQuote) => number,
  better: (a: number, b: number) => boolean,
  score: (legs: OddsQuote[]) => number,
  compatible: (legs: OddsQuote[]) => boolean = () => true,
): OddsQuote[] | null {
  const sources = new Set([...byRole.values()].flat().map((quote) => quote.sourceId));
  if (sources.size < 2) return null;
  const bestFor = new Map<string, Map<SourceId, OddsQuote>>();
  for (const role of roles) {
    const offers = byRole.get(role) ?? [];
    if (!offers.length) return null;
    const perSource = new Map<SourceId, OddsQuote>();
    for (const quote of offers) {
      const current = perSource.get(quote.sourceId);
      if (!current || better(value(quote), value(current))) perSource.set(quote.sourceId, quote);
    }
    bestFor.set(role, perSource);
  }

  let best: OddsQuote[] | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  const visit = (index: number, picked: OddsQuote[]): void => {
    if (index === roles.length) {
      if (new Set(picked.map((quote) => quote.sourceId)).size !== 2) return;
      // Correctness gates for every basket type:
      //  - two legs from one venue must be the same event;
      //  - a 1X2 (regulation time) must not meet an incl-OT moneyline.
      if (!sameSourceSameEvent(picked)) return;
      if (!settlementCompatible(picked)) return;
      if (!compatible(picked)) return;
      const candidateScore = score(picked);
      if (candidateScore > bestScore) {
        bestScore = candidateScore;
        best = [...picked];
      }
      return;
    }
    for (const quote of bestFor.get(roles[index]!)?.values() ?? []) {
      picked.push(quote);
      visit(index + 1, picked);
      picked.pop();
    }
  };
  visit(0, []);
  return best;
}

/**
 * Every valid two-venue selection, one per unordered source pair.
 *
 * The reference scanner lists the same event with several venue pairs. The
 * engine used to keep only the maximum-score selection for each market, which
 * hid those alternatives. For each source pair we still take the best quote
 * per required role; this keeps the variant list bounded by the number of
 * venue pairs rather than by the Cartesian product of all quotes.
 */
function allCrossVenueLegs(
  byRole: Map<string, OddsQuote[]>,
  roles: string[],
  value: (quote: OddsQuote) => number,
  better: (a: number, b: number) => boolean,
  score: (legs: OddsQuote[]) => number,
  compatible: (legs: OddsQuote[]) => boolean = () => true,
): OddsQuote[][] {
  const bestFor = new Map<string, Map<SourceId, OddsQuote>>();
  for (const role of roles) {
    const offers = byRole.get(role) ?? [];
    if (!offers.length) return [];
    const perSource = new Map<SourceId, OddsQuote>();
    for (const quote of offers) {
      const current = perSource.get(quote.sourceId);
      if (!current || better(value(quote), value(current))) perSource.set(quote.sourceId, quote);
    }
    bestFor.set(role, perSource);
  }
  if (new Set([...bestFor.values()].flatMap((map) => [...map.keys()])).size < 2) return [];

  const byPair = new Map<string, { legs: OddsQuote[]; score: number }>();
  const visit = (index: number, picked: OddsQuote[]): void => {
    if (index === roles.length) {
      const sources = [...new Set(picked.map((quote) => quote.sourceId))];
      if (sources.length !== 2) return;
      if (!sameSourceSameEvent(picked)) return;
      if (!settlementCompatible(picked)) return;
      if (!compatible(picked)) return;
      const pair = sources.sort().join('+');
      const candidateScore = score(picked);
      const current = byPair.get(pair);
      if (!current || candidateScore > current.score) {
        byPair.set(pair, { legs: [...picked], score: candidateScore });
      }
      return;
    }
    for (const quote of bestFor.get(roles[index]!)?.values() ?? []) {
      picked.push(quote);
      visit(index + 1, picked);
      picked.pop();
    }
  };
  visit(0, []);
  return [...byPair.values()]
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.legs);
}

/**
 * Every adapter records which real team an outcome refers to. Two venues can
 * call the same team "home" in one book and "away" in another, so comparing by
 * the home/away label alone can pair the SAME team twice and fabricate a huge
 * arbitrage. This validates that each role maps to one team and that no team
 * occupies two roles.
 */
function rolesReferToDistinctTeams(
  legs: OddsQuote[],
  roleOf: (quote: OddsQuote) => string,
): boolean {
  /*
   * A draw has no team, and a contract's YES/NO side may both describe the
   * same competitor. Compare only the legs that occupy a team role.
   */
  const teamLegs = legs.filter((leg) => roleOf(leg) !== 'draw');
  const namedTeams = teamLegs.map((leg) => {
    const rawTeam = leg.raw.metadata?.competitorName;
    return typeof rawTeam === 'string' && rawTeam.trim() !== ''
      ? canonicalName(rawTeam)
      : null;
  });

  /*
   * Partial team metadata is not proof of distinct teams. A single missing
   * competitorName used to be skipped silently, which let a reversed fixture
   * pair the same team on both legs. Every current adapter publishes the team
   * name, so reject the basket when only some legs carry it.
   */
  const known = namedTeams.filter((team): team is string => team !== null && team !== '');
  if (known.length > 0 && known.length < teamLegs.length) return false;
  if (known.length === 0) return true; // legacy/test fixtures without team metadata

  const roleTeam = new Map<string, string>();
  const teamRole = new Map<string, string>();
  for (let i = 0; i < teamLegs.length; i += 1) {
    const team = namedTeams[i]!;
    const role = roleOf(teamLegs[i]!);
    const knownTeam = roleTeam.get(role);
    if (knownTeam !== undefined && knownTeam !== team) return false;
    const knownRole = teamRole.get(team);
    if (knownRole !== undefined && knownRole !== role) return false;
    roleTeam.set(role, team);
    teamRole.set(team, role);
  }
  return true;
}

/**
 * Display title for an opportunity.
 *
 * `event.titles[0]` is the first title seen across venues, and venues disagree
 * on home/away order. Using it as the message header made "Heroic — Team
 * Falcons" for an event whose canonical roles were "Team Falcons - Heroic".
 * Prefer the real competitor names of the selected home/away legs; fall back
 * to the stored title only when those names are unavailable.
 */
function displayEventTitle(
  event: CanonicalEvent | undefined,
  legs: OddsQuote[],
): string {
  const home = legs.find((leg) => basketRole(leg) === 'home');
  const away = legs.find((leg) => basketRole(leg) === 'away');
  const nameOf = (leg: OddsQuote | undefined): string | null => {
    const name = leg?.raw.metadata?.competitorName;
    return typeof name === 'string' && name.trim() !== '' ? name.trim() : null;
  };
  const homeName = nameOf(home);
  const awayName = nameOf(away);
  if (homeName && awayName && canonicalName(homeName) !== canonicalName(awayName)) {
    return `${homeName} — ${awayName}`;
  }
  return event?.titles[0] ?? legs[0]?.raw.rawEventTitle ?? 'Unknown event';
}

/** Cost paid for exactly one unit returned if this outcome wins. */
function unitPayoutCost(quote: OddsQuote): number | null {  if (quote.raw.oddsType === 'contract_price') {
    if (quote.raw.priceSide !== 'ask' || quote.side !== 'yes') return null;
    const price = quote.contractPrice;
    const payout = quote.contractPayout;
    return price !== null && payout !== null && payout > 0 ? price / payout : null;
  }
  return quote.decimalOdds !== null && quote.decimalOdds > 1 ? 1 / quote.decimalOdds : null;
}

/**
 * Cost per one unit of payout net of the venue's known taker fee.
 *
 * Both venues publish the same quadratic shape: `fee = C * rate * p * (1 - p)`.
 * Kalshi's rate is 0.07 (0.035 for S&P/Nasdaq products) and it rounds the order
 * fee up to the micro-dollar; Polymarket's rate is per market and arrives in
 * Gamma as `feeSchedule.rate` (0.05 for sports, 0.07 crypto, 0.04 politics, ...).
 * Takers only; makers are never charged. Bookmakers charge commission on
 * winnings. Folding everything into one "cost per unit payout" is what lets a
 * mixed bookmaker / contract basket report a fee-adjusted net ROI.
 */
function effectiveUnitPayoutCost(quote: OddsQuote): number | null {
  if (quote.raw.oddsType === 'contract_price') {
    if (quote.raw.priceSide !== 'ask' || quote.side !== 'yes') return null;
    const price = quote.contractPrice;
    const payout = quote.contractPayout;
    if (price === null || payout === null || payout <= 0) return null;
    const base = price / payout;

    // The adapter records the venue's own published rate; fall back to the
    // documented per-venue default only when it is absent.
    const meta = quote.raw.metadata ?? {};
    const publishedRate =
      typeof meta.takerFeeRate === 'number' && Number.isFinite(meta.takerFeeRate)
        ? meta.takerFeeRate
        : null;
    const exponent =
      typeof meta.takerFeeExponent === 'number' && Number.isFinite(meta.takerFeeExponent)
        ? meta.takerFeeExponent
        : 1;
    const enabled =
      quote.sourceId === 'kalshi' ? true : meta.feesEnabled === true;

    let rate = 0;
    if (publishedRate !== null) rate = enabled ? publishedRate : 0;
    else if (quote.sourceId === 'kalshi') rate = 0.07;
    else if (quote.sourceId === 'polymarket') {
      // Documented sports taker rate; only when the market actually charges.
      rate = meta.feesEnabled === true ? 0.05 : 0;
    } else if (quote.commissionRate > 0) rate = quote.commissionRate;

    const fee = rate > 0 ? rate * Math.pow(base, exponent) * (1 - base) : 0;
    return Math.min(1, base + fee);
  }

  const decimalOdds = quote.decimalOdds;
  if (decimalOdds === null || decimalOdds <= 1) return null;
  const effectiveDecimal = 1 + (decimalOdds - 1) * (1 - quote.commissionRate);
  return effectiveDecimal > 0 ? 1 / effectiveDecimal : null;
}

function mixedMarketCompatible(quote: OddsQuote): boolean {
  const roles = quote.declaredOutcomes;
  const betbyId = quote.raw.metadata?.betbyMarketId;
  const isBetby = typeof betbyId === 'string';
  const classified = classifyMarket(quote.raw.rawMarketTitle).marketType;

  /*
   * BetBy publishes several result rules under the same title ("Match Winner
   * (12)"), so its ids stay the only proof (186/219 share the full-game family;
   * 1 is the 1X2; any other id, e.g. 901, is a different rule). Every other
   * adapter publishes one unambiguous full-match winner, so there the title is
   * the declaration that lets the leg meet a Polymarket basket.
   */
  if (roles.length === 3 && roles.every((role) => ['home', 'draw', 'away'].includes(role))) {
    if (quote.raw.oddsType === 'contract_price') return true;
    return isBetby ? betbyId === '1' : classified === 'match_winner';
  }
  if (roles.length === 2 && roles.every((role) => role === 'home' || role === 'away')) {
    if (quote.raw.oddsType === 'contract_price') return true;
    if (isBetby) {
      return betbyId === '186' || betbyId === '219'
        || typeof quote.raw.metadata?.mapNumber === 'number';
    }
    /*
     * The title is not proof of a third outcome: Olimpbet/Fonbet/Pari label
     * their two-way esports line "1X2". The declared two-role set is the
     * authoritative contract here, so it may meet a Polymarket/Kalshi 12.
     */
    return classified === 'map_winner'
      || classified === 'match_winner_no_draw'
      || classified === 'match_winner';
  }
  return false;
}

/** A pinned id or a pinned market family keeps a non-positive row alive. */
function isTrackedOpportunity(
  id: string,
  marketKey: string,
  trackedOpportunityIds?: ReadonlySet<string>,
  trackedMarketKeys?: ReadonlySet<string>,
): boolean {
  return trackedOpportunityIds?.has(id) === true
    || trackedMarketKeys?.has(marketKey) === true;
}

export function runEngine(input: EngineInput): EngineResult {
  const { quotes, events, reachableSources, now, fx } = input;

  const eventsById = new Map(events.map((e) => [e.id, e]));
  // A human rejected this canonical pairing: never leak an opportunity for it,
  // even if its prices happen to cover.
  const rejectedEventIds = new Set(
    events.filter((e) => e.reviewStatus === 'rejected').map((e) => e.id),
  );

  // ---- Freshness gate -------------------------------------------------
  const usable: OddsQuote[] = [];
  let staleQuotes = 0;

  for (const quote of quotes) {
    if (!quote.isArbitrageEligible) continue;
    if (quote.canonicalEventId && rejectedEventIds.has(quote.canonicalEventId)) continue;
    /*
     * Market scope, applied before any grouping: a quote that describes a
     * series, aggregate or season market must not compete for a role at all.
     * Dropping it here (rather than rejecting the finished basket) lets the
     * same canonical event still produce a legitimate pair from the single-game
     * quotes of both venues. BetBy is the live example: the whole series sits
     * in its own tournament called "... Series Results (Best of 7 games)", and
     * the matcher merges it into the same event because teams and tip-off match.
     */
    if (config.engine.requireSingleMatchScope && isAggregateScopeQuote(quote)) continue;
    const verdict = evaluateFreshness(quote, now, {
      sourceDown: !reachableSources.has(quote.sourceId),
    });
    if (verdict.isFresh) {
      usable.push(quote);
    } else {
      staleQuotes += 1;
    }
  }

  // ---- Group into comparable markets ----------------------------------
  const groups = new Map<string, { key: GroupKey; quotes: OddsQuote[] }>();
  let unsupportedMarkets = 0;

  for (const quote of usable) {
    const key = groupKeyOf(quote);
    if (!key) {
      unsupportedMarkets += 1;
      continue;
    }
    const ks = keyString(key);
    let group = groups.get(ks);
    if (!group) {
      group = { key, quotes: [] };
      groups.set(ks, group);
    }
    group.quotes.push(quote);
  }

  // ---- Analyse each group ---------------------------------------------
  const opportunities: ArbitrageOpportunity[] = [];
  let incompleteOutcomeSets = 0;
  let marketsCompared = 0;

  for (const [ks, group] of groups) {
    const isBasket = group.key.basket === true;
    const isContract = group.key.marketType === 'binary_yes_no';
    const result = isContract
      ? null // single-market YES/NO pairs cannot form cross-venue sports baskets
      : isBasket
        ? analyseBasketGroup(group, ks, eventsById, now, fx, input.trackedOpportunityIds, input.trackedMarketKeys)
        : analyseDecimalGroup(group, ks, eventsById, now, fx, input.trackedOpportunityIds, input.trackedMarketKeys);

    marketsCompared += 1;
    if (result === 'incomplete') incompleteOutcomeSets += 1;
    else if (Array.isArray(result)) opportunities.push(...result);
    else if (result) opportunities.push(result);
  }

  // Mixed settlement path. Group only declared full-match role sets; the
  // bookmaker/contract models remain separate above and raw prices stay raw.
  const mixedGroups = new Map<string, {
    roles: string[];
    marketType: string;
    line: number | null;
    quotes: OddsQuote[];
  }>();
  for (const quote of usable) {
    if (!quote.canonicalEventId || !mixedMarketCompatible(quote) || unitPayoutCost(quote) === null) continue;
    const roles = [...new Set(quote.declaredOutcomes)].sort();
    /*
     * The market family belongs in the key, not just the outcome set: a
     * "Map 4 Winner" contract must never meet a full-match moneyline, and map
     * 4 must never meet map 1. `groupKeyOf` already classifies both sides
     * (contract map markets are keyed by their mapNumber), so reuse it here.
     */
    const family = groupKeyOf(quote);
    if (!family) continue;
    // In-play and prematch legs must never join one mixed basket: include the
    // live flag in the group key so they stay separate.
    const isLive = quote.raw.metadata?.isLive === true;
    const key = `${quote.canonicalEventId}|${family.marketType}|${family.line ?? 'na'}|${roles.join('~')}|live:${isLive ? 1 : 0}`;
    const group = mixedGroups.get(key)
      ?? { roles, marketType: family.marketType, line: family.line, quotes: [] };
    group.quotes.push(quote);
    mixedGroups.set(key, group);
  }
  for (const [key, group] of mixedGroups) {
    if (!group.quotes.some((q) => q.raw.oddsType === 'contract_price') ||
        !group.quotes.some((q) => q.raw.oddsType !== 'contract_price')) continue;
    // An event can have several distinct BetBy result rules. Never let their
    // prices compete in one basket just because their outcomes have the same
    // names; keep one explicitly compatible market family per mixed group.
    // 186 and 219 share the full-game two-way family; 1 and 901 stay separate.
    const marketFamilies = new Set(group.quotes
      .filter((q) => q.raw.oddsType !== 'contract_price')
      .map((q) => betbyMarketFamily(q) ?? 'default'));
    if (marketFamilies.size !== 1) continue;
    marketsCompared += 1;
    const result = analyseMixedGroup(
      key, group, eventsById, now, fx,
      input.trackedOpportunityIds, input.trackedMarketKeys,
    );
    if (result === 'incomplete') incompleteOutcomeSets += 1;
    else if (Array.isArray(result)) opportunities.push(...result);
    else if (result) opportunities.push(result);
  }

  /*
   * Reporting floor. Normally only profitable combinations (gross ROI >= the
   * configured minimum) are reported. In diagnostic mode we widen the floor so
   * negative-ROI near-misses are visible too - useful to confirm the list
   * actually renders rows.
   *
   * Use the fee-adjusted ROI when we know it: a trade that looks profitable
   * before taker fees but loses money after them is not an opportunity.
   */
  const roiFloor = config.engine.includeNonArbitrage
    ? config.engine.diagnosticFloorRoiPercent
    : config.engine.minGrossRoiPercent;
  const effectiveRoi = (o: ArbitrageOpportunity): number =>
    o.netRoiPercent ?? o.grossRoiPercent;
  const passesReportingFloor = (o: ArbitrageOpportunity): boolean =>
    config.engine.includeNonArbitrage
      ? o.grossRoiPercent >= roiFloor
      : effectiveRoi(o) >= roiFloor;
  /*
   * A trailing "sanity rank": a mixed bookmaker/contract basket above the
   * plausibility ceiling is usually two different markets, so it is kept (the
   * operator asked to see it) but sorted below everything credible instead of
   * heading the list as a 13% headline.
   */
  const implausibleMixed = (o: ArbitrageOpportunity): boolean => {
    const mixed = o.legs.some((l) => l.oddsType === 'contract_price')
      && o.legs.some((l) => l.oddsType !== 'contract_price');
    return mixed && effectiveRoi(o) > config.engine.mixedMaxPlausibleRoiPercent;
  };
  const rankRows = (rows: ArbitrageOpportunity[]): ArbitrageOpportunity[] =>
    rows.sort((a, b) => {
      const rank = Number(implausibleMixed(a)) - Number(implausibleMixed(b));
      if (rank !== 0) return rank;
      return effectiveRoi(b) - effectiveRoi(a);
    });

  const passesStaleHardGate = (o: ArbitrageOpportunity): boolean =>
    !config.freshness.liveStaleHardGateEnabled || !o.hasTimeSkew;
  const visible = rankRows(opportunities.filter(
    (opportunity) => passesReportingFloor(opportunity) && passesStaleHardGate(opportunity),
  ));
  const visibleIds = new Set(visible.map((opportunity) => opportunity.id));
  const trackedIds = input.trackedOpportunityIds;
  const trackedKeys = input.trackedMarketKeys;
  const tracked: ArbitrageOpportunity[] = [];
  if ((trackedIds && trackedIds.size > 0) || (trackedKeys && trackedKeys.size > 0)) {
    const unique = new Map<string, ArbitrageOpportunity>();
    for (const opportunity of opportunities) {
      if (!passesStaleHardGate(opportunity)) continue;
      if (!isTrackedOpportunity(
        opportunity.id, opportunity.marketKey ?? '', trackedIds, trackedKeys,
      )) continue;
      if (visibleIds.has(opportunity.id)) continue;
      if (passesReportingFloor(opportunity)) continue;
      unique.set(opportunity.id, opportunity);
    }
    tracked.push(...rankRows([...unique.values()]));
  }

  return {
    opportunities: visible,
    trackedOpportunities: tracked,
    marketsCompared,
    unsupportedMarkets,
    incompleteOutcomeSets,
    staleQuotes,
  };
}

/** Mixed YES-share and bookmaker stakes, equalized to one unit of payout. */
function analyseMixedGroup(
  key: string,
  group: { roles: string[]; marketType: string; line: number | null; quotes: OddsQuote[] },
  eventsById: Map<string, CanonicalEvent>,
  now: Date,
  fx?: Record<string, number>,
  trackedOpportunityIds?: ReadonlySet<string>,
  trackedMarketKeys?: ReadonlySet<string>,
): ArbitrageOpportunity[] | 'incomplete' | null {
  const byRole = new Map<string, OddsQuote[]>();
  for (const quote of group.quotes) {
    const role = basketRole(quote);
    if (!group.roles.includes(role)) continue;
    const offers = byRole.get(role) ?? [];
    offers.push(quote);
    byRole.set(role, offers);
  }
  if (group.roles.some((role) => !byRole.get(role)?.length)) return 'incomplete';

  const selections = allCrossVenueLegs(
    byRole, group.roles, (quote) => unitPayoutCost(quote)!,
    (a, b) => a < b,
    (selection) => -selection.reduce((total, quote) => total + unitPayoutCost(quote)!, 0),
    (selection) => (selection.some((leg) => leg.raw.oddsType === 'contract_price') &&
      selection.some((leg) => leg.raw.oddsType !== 'contract_price')) &&
      rolesReferToDistinctTeams(selection, basketRole),
  );
  if (!selections.length) return null;

  const opportunities: ArbitrageOpportunity[] = [];
  const bestSelection = selections[0]!;
  for (const legs of selections) {
    const opportunity = build(legs);
    if (!opportunity) continue;
    const tracked = isTrackedOpportunity(
      opportunity.id, opportunity.marketKey ?? '', trackedOpportunityIds, trackedMarketKeys,
    );
    if ((opportunity.netRoiPercent ?? opportunity.grossRoiPercent) <= 0
      && legs !== bestSelection && !tracked) continue;
    opportunities.push(opportunity);
  }
  return opportunities.length ? opportunities : null;

  function build(legs: OddsQuote[]): ArbitrageOpportunity | null {
  /*
   * Correctness, not quality: a series market is a different bet, so this gate
   * is deliberately NOT relaxed by diagnostics mode the way the volume and
   * liquidity gates are.
   */
  if (marketScopeProblem(legs)) return null;

  /*
   * Keep the id computed from the original mixed key so existing pins/history
   * stay stable, but include the bookmaker result family in the family key:
   * switching from BetBy 186 to 901 is a different settlement rule even when
   * the event, market type and outcome roles look identical.
   */
  const bookmakerFamilies = [...new Set(
    legs
      .filter((leg) => leg.raw.oddsType !== 'contract_price')
      .map((leg) => betbyMarketFamily(leg) ?? 'default'),
  )].sort();
  const marketKey = `mixed|${key}|family:${bookmakerFamilies.join('+')}`;
  const opportunityId = stableId(
    'arb',
    `mixed|${key}|${legs.map((leg) => leg.sourceId).sort().join('+')}`,
  );
  const isTracked = isTrackedOpportunity(
    opportunityId, marketKey, trackedOpportunityIds, trackedMarketKeys,
  );
  // A pinned detail keeps its row even when the edge is gone; nothing else may
  // be reported below the normal floor.
  const allowNonPositive = config.engine.includeNonArbitrage || isTracked;

  const volumeProblem = predictionVolumeProblem(legs);
  if (volumeProblem && !allowNonPositive) return null;

  const sum = legs.reduce((total, leg) => total + unitPayoutCost(leg)!, 0);
  if (!Number.isFinite(sum) || sum <= 0) return null;

  /*
   * Kalshi publishes settlement timestamps instead of kickoff for some series,
   * so a merged event can span hours. Two different games between the same
   * teams then look identical and produce a fake arbitrage (seen live: Rays vs
   * Guardians, a 7-game series market against game 5, +13.64%). Such a pair is
   * never reported unless a human confirmed the fixture. `ALLOW_TIME_SHIFT_ARB`
   * exists only for deliberate experiments and is off by default.
   */
  const legTimes = legs
    .map((leg) => {
      const start = leg.raw.metadata?.startTime;
      return typeof start === 'string' ? Date.parse(start) : Number.NaN;
    })
    .filter((t) => Number.isFinite(t));
  const timeSpreadMs = legTimes.length > 1 ? Math.max(...legTimes) - Math.min(...legTimes) : 0;
  // Same tolerance the fixture matcher uses for a normal kickoff agreement.
  const settlementShift = timeSpreadMs > 30 * 60_000;
  const eventId = key.slice(0, key.indexOf('|'));
  const event = eventsById.get(eventId);
  // Correctness first: a cross-venue basket whose kickoffs disagree is not the
  // same market. Only an explicit opt-in (experiments) may bypass this.
  const allowTimeShift = process.env.ALLOW_TIME_SHIFT_ARB === 'true';
  // Live matches have no reliable kickoff, so the settlement-shift guard only
  // applies when none of the legs is in-play.
  const isLive = legs.some((leg) => leg.raw.metadata?.isLive === true);
  if (!isLive && settlementShift && event?.reviewStatus !== 'confirmed' && !allowTimeShift) return null;

  const roi = (1 / sum - 1) * 100;
  /*
   * Sanity ceiling for bookmaker-vs-prediction-market baskets. With taker fees
   * and normal margins, a double-digit "arb" here is almost always two
   * different markets (series vs single game) rather than free money. Such a
   * row must be confirmed by a human before it is reported.
   */
  const plausibleCeiling = Number(process.env.MIXED_MAX_PLAUSIBLE_ROI_PERCENT ?? 5);
  const aboveCeiling = roi > plausibleCeiling && event?.reviewStatus !== 'confirmed';
  /*
   * A double-digit mixed "arb" usually means two different markets. The real
   * causes of that (series vs single game, settlement timestamps, inverted
   * home/away) are fixed elsewhere, so this is only a last line of defence:
   * report it - loudly - instead of hiding it, and let the operator check.
   * `STRICT_MIXED_CEILING=true` restores the old suppression.
   */
  if (aboveCeiling && process.env.STRICT_MIXED_CEILING === 'true') return null;
  if (roi <= 0 && !allowNonPositive) return null;

  const budget = config.engine.defaultBudget;
  const payout = budget / sum;
  const feesUnknown = legs.some((leg) => leg.raw.metadata?.feesEnabled === true ||
    (leg.raw.oddsType === 'contract_price' && leg.raw.metadata?.feeModeled !== true));
  const skewSeconds = legTimeSkewSeconds(legs);
  const arbLegs: ArbitrageLeg[] = legs.map((leg) => {
    const stake = payout * unitPayoutCost(leg)!;
    return {
      sourceId: leg.sourceId,
      esportsGame: quoteEsportsGame(leg),
      outcomeId: leg.outcomeId,
      outcomeLabel: leg.outcomeLabel,
      side: leg.side,
      quote: leg.raw.oddsType === 'contract_price' ? leg.contractPrice! : leg.decimalOdds!,
      oddsType: leg.raw.oddsType,
      decimalOdds: leg.decimalOdds,
      contractPrice: leg.contractPrice,
      stake: Number(stake.toFixed(4)),
      currency: leg.currency,
      stakeNative: nativeStakeOf(leg, stake, fx),
      commissionRate: leg.commissionRate,
      liquidity: leg.liquidity,
      volumeUsd: predictionVolumeUsd(leg),
      effectivePrice: allInContractPrice(leg),
      askLevels: leg.raw.oddsType === 'contract_price' ? askLadderOf(leg) : null,
      observedAt: leg.observedAt,
      isDemo: leg.isDemo,
      eventUrl: leg.eventUrl ?? null,
      selectionReason: `Lowest cost per unit of payout for ${basketRole(leg)}.`,
    };
  });
  const sizeCheck = sizeCheckFor(legs, config.engine.depthProbeUsd, budget);
  const liquidityOk = config.engine.assumeUniversalDepth || legs.every((leg, index) => {
    // A contract leg with a published ladder is depth-checked by the execution
    // plan (cumulative shares), not by the size sitting on the top ask only.
    // A top-ask-only quote keeps the old check: there is no ladder to prove
    // that the missing depth exists.
    if (leg.raw.oddsType === 'contract_price' && sizeCheck && askLadderOf(leg).length > 0) {
      return true;
    }
    const required = leg.raw.oddsType === 'contract_price'
      ? payout / (leg.contractPayout ?? 1) : arbLegs[index]!.stake;
    return leg.liquidity === null || leg.liquidity >= required;
  });
  if (!liquidityOk && !allowNonPositive
    && (config.engine.requireLiquidity || !config.engine.includeNonArbitrage)) return null;
  // Fee-adjusted cost per unit of payout. This folds in the prediction-market
  // taker fees (Kalshi's 0.07 * p * (1 - p), Polymarket's 2% when enabled) and
  // the bookmaker commission, so the net figure is directly comparable. The
  // result still carries isPreliminary when a venue's fee model is unknown.
  const netSum = legs.reduce((total, leg) => total + effectiveUnitPayoutCost(leg)!, 0);
  const netRoi = Number(((1 / netSum - 1) * 100).toFixed(4));
  const fxMissing = legs.some((leg) => nativeStakeOf(leg, 1, fx) === null);

  return {
    id: opportunityId,
    canonicalEventId: eventId,
    eventTitle: displayEventTitle(event, legs),
    sport: event?.sport ?? 'unknown',
    startTime: event?.startTime ?? null,
    marketType: group.marketType as ArbitrageOpportunity['marketType'],
    line: group.line,
    marketKey,
    legs: arbLegs,
    sizeCheck,
    impliedProbabilitySum: sum,
    grossRoiPercent: roi,
    netRoiPercent: netRoi,
    isPreliminary: feesUnknown || fxMissing,
    isLive,
    currency: baseCurrencyUnit(),
    budgetUsed: budget,
    theoreticalPayout: payout,
    theoreticalProfit: payout - budget,
    roundedProfit: null,
    freshnessStatus: 'fresh',
    validationStatus: 'unverified',
    confidence: event?.confidence ?? 0.5,
    oldestLegAgeSeconds: Math.max(...legs.map((leg) =>
      (now.getTime() - Date.parse(leg.observedAt)) / 1000)),
    hasTimeSkew: skewSeconds * 1000 > maxLegSkewMsFor(legs),
    isDemo: false,
    detectedAt: now.toISOString(),
    updatedAt: now.toISOString(),
    notes: [
      `Cost per unit payout: ${legs.map((leg) => unitPayoutCost(leg)!.toFixed(4)).join(' + ')} = ${sum.toFixed(6)}.`,
      `Fee-adjusted cost per unit payout: ${legs.map((leg) => effectiveUnitPayoutCost(leg)!.toFixed(4)).join(' + ')} = ${netSum.toFixed(6)}. Net ROI after prediction market taker fees: ${netRoi.toFixed(3)}%.`,
      'Bookmaker stake returns stake × decimal odds; a winning YES share returns its contract payout.',
      ...(fxMissing
        ? ['FX rate for at least one leg currency is unavailable: native stakes are not converted.']
        : []),
      ...(assumedDepthNote() ? [assumedDepthNote()!] : []),
      'Preliminary comparison: verify identical settlement rules (draw, OT, cancellations), fees and tradable size.',
      ...(settlementShift
        ? [`Kickoff times differ by ${(timeSpreadMs / 3_600_000).toFixed(1)}h: verify this is the same fixture, or confirm the pair in the matching queue.`]
        : []),
      ...(volumeProblem ? [`Rejected: ${volumeProblem}`] : []),
      ...(aboveCeiling
        ? [`ROI ${roi.toFixed(2)}% is above the ${plausibleCeiling}% plausibility ceiling: on a liquid market this usually means two different markets or a stale book. Verify the fixture, the market rules and the size before acting, or confirm the pair in the matching queue.`]
        : []),
      ...(feesUnknown ? ['Exchange fees are not fully modeled; the net ROI shown is preliminary.'] : []),
      ...(!liquidityOk ? ['Insufficient displayed liquidity for the example budget.'] : []),
    ],
  };
  }
}

/**
 * Taker fee rate for one contract leg. Polymarket only charges when the market
 * publishes `feesEnabled`; its sports rate is the verified 5% quadratic fee.
 * Other contract venues keep their own published rate (Kalshi's is 0.07).
 */
function contractTakerFeeRate(quote: OddsQuote): number {
  const meta = quote.raw.metadata ?? {};
  const published = typeof meta.takerFeeRate === 'number' && Number.isFinite(meta.takerFeeRate)
    ? meta.takerFeeRate
    : null;
  if (quote.sourceId === 'polymarket') {
    if (meta.feesEnabled !== true) return 0;
    return published !== null ? published : POLYMARKET_SPORTS_TAKER_FEE_RATE;
  }
  if (quote.sourceId === 'kalshi') return published !== null ? published : 0.07;
  if (meta.feeModeled === true && published !== null) return published;
  return 0;
}

/**
 * The ladder the execution calculation may walk.
 *
 * When the adapter published no ladder, the top ask and its size are still a
 * real, single-level book. Using them as one level is honest; assuming any
 * depth beyond that level would not be.
 */
function executableLadderOf(quote: OddsQuote): ReturnType<typeof askLadderOf> {
  const ladder = askLadderOf(quote);
  if (ladder.length > 0) return ladder;
  const price = quote.contractPrice;
  const size = quote.liquidity;
  if (price !== null && price > 0 && price <= 1 && typeof size === 'number' && size > 0) {
    return [{ price, size }];
  }
  return [];
}

/**
 * Size-aware view of a basket that has exactly one contract leg.
 *
 * The quoted ROI is a top-of-book number: the same 63c may hold 120 shares or
 * 12,000, and a $389 order against a 120-share level averages far worse. This
 * walks the contract leg's published ladder by SHARES, adds the per-level taker
 * fee and the bookmaker stakes, and reports:
 *
 *   - the largest size the actual bankroll can execute;
 *   - its average price, fee and ROI after the full ladder;
 *   - explicitly whether the ladder was deep enough for the full bankroll.
 *
 * A leg that published no ladder and no top-ask size yields null rather than a
 * guess. `bankrollRoiPercent` is null when the full bankroll cannot be filled;
 * `executableRoiPercent` always describes the size that actually can be.
 */
function sizeCheckFor(
  legs: readonly OddsQuote[],
  probeUsd: number,
  budgetUsd: number,
): SizeCheck | null {
  const contractLegs = legs.filter((leg) => leg.raw.oddsType === 'contract_price');
  if (contractLegs.length !== 1) return null;
  const contractLeg = contractLegs[0]!;
  const levels = executableLadderOf(contractLeg);
  if (levels.length === 0) return null;
  const payout = contractLeg.contractPayout ?? 1;
  if (payout <= 0) return null;

  // ROI must include each other leg's commission-adjusted cost per payout.
  let otherCost = 0;
  // Cash actually staked on the other legs per contract share.
  let otherStakePerShare = 0;
  // Gross cash cost per unit payout, used for the break-even price ceiling.
  let otherCashCost = 0;
  let maxSharesByOtherLegs = Number.POSITIVE_INFINITY;
  for (const leg of legs) {
    if (leg === contractLeg) continue;
    const effectiveCost = effectiveUnitPayoutCost(leg);
    const cashCost = unitPayoutCost(leg);
    if (effectiveCost === null || cashCost === null) return null;
    otherCost += effectiveCost;
    otherCashCost += cashCost;
    const stakePerShare = payout * cashCost;
    otherStakePerShare += stakePerShare;
    if (!config.engine.assumeUniversalDepth
      && typeof leg.liquidity === 'number' && Number.isFinite(leg.liquidity)) {
      const cap = stakePerShare > 0 ? leg.liquidity / stakePerShare : 0;
      maxSharesByOtherLegs = Math.min(maxSharesByOtherLegs, cap);
    }
  }
  // The basket stays positive while otherCashCost + averagePrice/payout < 1.
  const priceLimit = payout * (1 - otherCashCost);
  if (!(priceLimit > 0)) return null;

  const feeRate = contractTakerFeeRate(contractLeg);
  const probe = fillForNotional(levels, probeUsd, feeRate);
  let probeRoiPercent: number | null = null;
  let probeAveragePrice: number | null = null;
  if (probe?.complete) {
    const contractAllInPerPayout = ((probe.notional + probe.feeUsd) / probe.shares) / payout;
    const total = otherCost + contractAllInPerPayout;
    if (total > 0) {
      probeRoiPercent = Number(((1 / total - 1) * 100).toFixed(4));
      probeAveragePrice = Number(probe.averagePrice.toFixed(6));
    }
  }

  const max = notionalBelowPriceLimit(levels, priceLimit);
  if (!max) return null;
  /*
   * To keep the payouts equal, the other legs need `shares × payout ×
   * otherCost` of stake, so the total budget is the contract notional plus that.
   * This is the largest PROFITABLE notional on the contract leg; the separate
   * maxExecutable* fields below are the largest notional the bankroll can buy.
   */
  const maxBudgetUsd = Number(
    (max.notional * (1 + (payout * otherCashCost) / max.averagePrice)).toFixed(2),
  );

  const execution = planLadderExecution(levels, {
    budgetUsd,
    contractPayout: payout,
    otherStakePerShare,
    maxSharesByOtherLegs,
    feeRate,
    depthCapped: contractLeg.raw.metadata?.askDepthCapped === true,
    venueName: contractLeg.sourceId === 'polymarket' ? 'Polymarket' : contractLeg.sourceId,
  });
  if (!execution) return null;

  // Fee-adjusted ROI at the selected executable size. The contract's all-in
  // cost per unit payout is its average ladder price plus its per-share fee.
  const contractAllInPerPayout = execution.payoutUsd > 0
    ? (execution.contractCostUsd + execution.feeUsd) / execution.payoutUsd
    : null;
  const netSum = contractAllInPerPayout === null ? null : otherCost + contractAllInPerPayout;
  const executableRoi = netSum !== null && netSum > 0
    ? Number(((1 / netSum - 1) * 100).toFixed(4))
    : null;
  const fullBankrollExecutable = execution.depthSufficient && execution.liquiditySufficient;

  return {
    sourceId: contractLeg.sourceId,
    probeUsd,
    probeRoiPercent,
    probeAveragePrice,
    priceLimit: Number(priceLimit.toFixed(6)),
    maxBudgetUsd,
    maxContractUsd: Number(max.notional.toFixed(2)),
    budgetUsd,
    topAskPrice: execution.topAskPrice,
    topAskSize: execution.topAskSize,
    averagePrice: execution.averagePrice === null ? null : Number(execution.averagePrice.toFixed(6)),
    allInAveragePrice: execution.allInAveragePrice === null
      ? null
      : Number(execution.allInAveragePrice.toFixed(6)),
    filledShares: Number(execution.filledShares.toFixed(6)),
    contractCostUsd: Number(execution.contractCostUsd.toFixed(6)),
    feeUsd: Number(execution.feeUsd.toFixed(5)),
    maxExecutableShares: Number(execution.maxExecutableShares.toFixed(6)),
    maxExecutableBudget: Number(execution.maxExecutableBudget.toFixed(6)),
    depthSufficient: execution.depthSufficient,
    liquiditySufficient: execution.liquiditySufficient,
    // Only claim a full-bankroll ROI when the ladder actually absorbed it.
    bankrollRoiPercent: fullBankrollExecutable ? executableRoi : null,
    executableRoiPercent: executableRoi,
    depthCapped: execution.depthCapped,
    reason: execution.reason,
    // Inputs for repricing this same ladder at another operator bankroll.
    contractPayout: payout,
    takerFeeRate: feeRate,
    otherCostPerPayout: otherCost,
    otherStakePerShare,
    maxSharesByOtherLegs: Number.isFinite(maxSharesByOtherLegs) ? maxSharesByOtherLegs : null,
  };
}

/** Decimal bookmaker markets: mutual coverage across outcomes. */
function analyseDecimalGroup(
  group: { key: GroupKey; quotes: OddsQuote[] },
  ks: string,
  eventsById: Map<string, CanonicalEvent>,
  now: Date,
  fx?: Record<string, number>,
  trackedOpportunityIds?: ReadonlySet<string>,
  trackedMarketKeys?: ReadonlySet<string>,
): ArbitrageOpportunity[] | 'incomplete' | null {
  const { key, quotes } = group;

  const byRole = new Map<string, OddsQuote[]>();
  for (const quote of quotes) {
    if (quote.decimalOdds === null) continue;
    const role = outcomeRole(quote);
    const offers = byRole.get(role) ?? [];
    offers.push(quote);
    byRole.set(role, offers);
  }

  /*
   * The required outcome set must come from what the MARKET defines, not from
   * whichever quotes happen to have arrived. Deriving it from the quotes would
   * silently turn a 1X2 that is missing its draw into a "complete" two-way
   * market and report a huge false arbitrage.
   *
   * Adapters declare their market's outcomes in metadata.outcomes. We take the
   * largest declared set we can see and require all of it to be covered. If no
   * source declared anything, we fall back to the observed roles, which is
   * still correct for genuine 2-way markets (esports) but is flagged.
   */
  const declared = quotes
    .map((q) => q.declaredOutcomes)
    .filter((o) => o.length > 0);
  const requiredRoles = declared.length
    ? [...new Set(declared.flat())]
    : [...byRole.keys()];
  if (requiredRoles.length < 2 || requiredRoles.some((role) => !byRole.get(role)?.length)) return 'incomplete';
  const selections = allCrossVenueLegs(
    byRole, requiredRoles,
    (quote) => quote.decimalOdds!,
    (a, b) => a > b,
    (selection) => -selection.reduce((sum, quote) => sum + 1 / quote.decimalOdds!, 0),
    (selection) => rolesReferToDistinctTeams(selection, basketRole),
  );
  if (!selections.length) return null;

  const opportunities: ArbitrageOpportunity[] = [];
  const bestSelection = selections[0]!;
  for (const legs of selections) {
    const opportunity = build(legs);
    if (!opportunity) continue;
    // Keep every profitable variant. In diagnostics mode only the best losing
    // variant is useful; all negative pairs would swamp the screen.
    const tracked = isTrackedOpportunity(
      opportunity.id, opportunity.marketKey ?? '', trackedOpportunityIds, trackedMarketKeys,
    );
    if ((opportunity.netRoiPercent ?? opportunity.grossRoiPercent) <= 0
      && legs !== bestSelection && !tracked) continue;
    opportunities.push(opportunity);
  }
  return opportunities.length ? opportunities : null;

  function build(legs: OddsQuote[]): ArbitrageOpportunity | null {
  /*
   * Correctness, not quality: a series market is a different bet, so this gate
   * is deliberately NOT relaxed by diagnostics mode the way the volume and
   * liquidity gates are.
   */
  if (marketScopeProblem(legs)) return null;

  const marketKey = ks;
  const opportunityId = stableId(
    'arb',
    `${marketKey}|${legs.map((leg) => leg.sourceId).sort().join('+')}`,
  );
  const allowNonPositive = config.engine.includeNonArbitrage
    || isTrackedOpportunity(opportunityId, marketKey, trackedOpportunityIds, trackedMarketKeys);

  const odds = legs.map((l) => l.decimalOdds ?? 0);
  const theoretical = analyzeDecimalOdds(odds, config.engine.defaultBudget);
  if (!theoretical.isArbitrage && !allowNonPositive) return null;

  const budget = config.engine.defaultBudget;
  const notes: string[] = [];

  // Liquidity: the stake we want to place must actually be tradeable.
  const liquidityOk = config.engine.assumeUniversalDepth || legs.every((leg, i) => {
    const stake = theoretical.stakes[i] ?? 0;
    return leg.liquidity === null || leg.liquidity >= stake;
  });

  if (!liquidityOk) {
    notes.push('Rejected: the required stake exceeds the reported available size on at least one leg.');
    if (!allowNonPositive && (config.engine.requireLiquidity || !config.engine.includeNonArbitrage)) {
      return null;
    }
  }

  const arbLegs: ArbitrageLeg[] = legs.map((leg, i) => {
    const stake = theoretical.stakes[i] ?? 0;
    return {
      sourceId: leg.sourceId,
      esportsGame: quoteEsportsGame(leg),
      outcomeId: leg.outcomeId,
      outcomeLabel: leg.outcomeLabel,
      side: leg.side,
      quote: leg.decimalOdds ?? 0,
      oddsType: 'decimal',
      decimalOdds: leg.decimalOdds,
      contractPrice: null,
      stake: Number(stake.toFixed(4)),
      currency: leg.currency,
      stakeNative: nativeStakeOf(leg, stake, fx),
      commissionRate: leg.commissionRate,
      liquidity: leg.liquidity,
      volumeUsd: predictionVolumeUsd(leg),
      effectivePrice: allInContractPrice(leg),
      askLevels: leg.raw.oddsType === 'contract_price' ? askLadderOf(leg) : null,
      observedAt: leg.observedAt,
      isDemo: leg.isDemo,
      eventUrl: leg.eventUrl ?? null,
      selectionReason: 'Highest available decimal odds for this outcome.',
    };
  });

  const commissionLegs = legs.map((leg, i) => ({
    stake: theoretical.stakes[i] ?? 0,
    decimalOdds: leg.decimalOdds ?? 0,
    commissionRate: leg.commissionRate,
  }));

  const allKnownCommissions = legs.every((l) => Number.isFinite(l.commissionRate));
  const anyCommission = legs.some((l) => l.commissionRate > 0);
  const netProfit = netProfitAfterCommission(commissionLegs);
  const netRoi = netRoiPercentAfterCommission(commissionLegs, budget);

  const rounded = roundStakesAndRecompute(commissionLegs, config.engine.stakeIncrement, budget);

  const event = eventsById.get(key.canonicalEventId);
  const skewSeconds = legTimeSkewSeconds(legs);

  notes.push(
    `S = ${legs
      .map((l) => `1/${l.decimalOdds?.toFixed(3)}`)
      .join(' + ')} = ${theoretical.impliedProbabilitySum.toFixed(6)} ${
      theoretical.impliedProbabilitySum < 1 ? '< 1 (arbitrage)' : '>= 1 (no arbitrage)'
    }`,
  );
  notes.push(`Gross ROI = (1/S - 1) = ${theoretical.grossRoiPercent.toFixed(3)}% before any cost.`);
  if (!allKnownCommissions) {
    notes.push('Net ROI cannot be computed: at least one venue does not publish its commission terms.');
  } else if (anyCommission) {
    notes.push(`Net after the known venue commissions: ${netRoi.toFixed(3)}%.`);
  } else {
    notes.push('Every leg is on a commission-free venue, so net ROI equals gross ROI.');
  }
  if (rounded.leftoverCash > 0) {
    notes.push(
      `Stakes rounded to ${config.engine.stakeIncrement}: ${rounded.leftoverCash.toFixed(2)} of the budget stays uncommitted.`,
    );
  }
  notes.push(
    'This is an arithmetic result only. Placing it requires all legs to be accepted at these prices and to settle under equivalent rules.',
  );
  const fxMissing = legs.some((leg) => nativeStakeOf(leg, 1, fx) === null);
  if (fxMissing) {
    notes.push('FX rate for at least one leg currency is unavailable: native stakes are not converted.');
  }
  const depthNote = assumedDepthNote();
  if (depthNote) notes.push(depthNote);

  return {
    id: opportunityId,
    canonicalEventId: key.canonicalEventId,
    eventTitle: displayEventTitle(event, legs),
    sport: event?.sport ?? 'unknown',
    startTime: event?.startTime ?? null,
    marketType: key.marketType as ArbitrageOpportunity['marketType'],
    line: key.line,
    marketKey,
    legs: arbLegs,
    impliedProbabilitySum: theoretical.impliedProbabilitySum,
    grossRoiPercent: theoretical.grossRoiPercent,
    netRoiPercent: allKnownCommissions ? netRoi : null,
    isPreliminary: !allKnownCommissions || fxMissing,
    isLive: legs.some((l) => l.raw.metadata?.isLive === true),
    currency: baseCurrencyUnit(),
    budgetUsed: budget,
    theoreticalPayout: theoretical.payout,
    theoreticalProfit: theoretical.profit,
    roundedProfit: rounded.guaranteedProfit,
    freshnessStatus: legs.every((l) => l.isDemo) ? 'demo' : 'fresh',
    validationStatus: event?.reviewStatus === 'confirmed' ? 'candidate' : 'unverified',
    confidence: event?.confidence ?? 0.5,
    oldestLegAgeSeconds: Math.max(
      ...legs.map((l) => (now.getTime() - Date.parse(l.observedAt)) / 1000),
    ),
    hasTimeSkew: skewSeconds * 1000 > maxLegSkewMsFor(legs),
    isDemo: legs.every((l) => l.isDemo),
    detectedAt: now.toISOString(),
    updatedAt: now.toISOString(),
    notes,
  };
  }
}

/**
 * Binary contract markets: buy YES and NO, compare total cost against payout.
 * No conversion to decimal odds happens here, by design.
 */
function analyseContractGroup(
  group: { key: GroupKey; quotes: OddsQuote[] },
  ks: string,
  eventsById: Map<string, CanonicalEvent>,
  now: Date,
  fx?: Record<string, number>,
): ArbitrageOpportunity | 'incomplete' | null {
  const { key, quotes } = group;

  // We need the best ASK on each side: that is what we would have to pay.
  let yesQuote: OddsQuote | null = null;
  let noQuote: OddsQuote | null = null;

  for (const quote of quotes) {
    if (quote.raw.priceSide !== 'ask') continue;
    if (quote.side === 'yes' && (!yesQuote || (quote.contractPrice ?? 1) < (yesQuote.contractPrice ?? 1))) {
      yesQuote = quote;
    }
    if (quote.side === 'no' && (!noQuote || (quote.contractPrice ?? 1) < (noQuote.contractPrice ?? 1))) {
      noQuote = quote;
    }
  }

  if (!yesQuote || !noQuote) return 'incomplete';

  // Both sides must come from the same venue and the same market, otherwise
  // the two contracts are not a matched pair and no cash-flow comparison is valid.
  if (yesQuote.sourceId !== noQuote.sourceId) {
    return 'incomplete';
  }
  if (yesQuote.raw.externalMarketId !== noQuote.raw.externalMarketId) return 'incomplete';

  const payout = yesQuote.contractPayout ?? 1;
  const yesCost = yesQuote.contractPrice ?? 0;
  const noCost = noQuote.contractPrice ?? 0;

  const analysis = analyzeBinaryContract({
    yesCost,
    noCost,
    payout,
    commissionRate: 0,
  });

  const volumeProblem = predictionVolumeProblem([yesQuote, noQuote]);
  if (volumeProblem && !config.engine.includeNonArbitrage) return null;
  if (marketScopeProblem([yesQuote, noQuote])) return null;

  if (!analysis.isArbitrage && !config.engine.includeNonArbitrage) return null;

  const event = eventsById.get(key.canonicalEventId);
  const notes: string[] = [];
  notes.push(
    `Buy YES at ${yesCost.toFixed(4)} and NO at ${noCost.toFixed(4)}: total cost ${analysis.cost.toFixed(4)} against a guaranteed payout of ${payout.toFixed(2)}.`,
  );
  notes.push(`Gross profit ${analysis.profit.toFixed(4)} per unit (${analysis.roiPercent.toFixed(3)}%).`);
  notes.push(
    'Contract prices are not decimal odds; this figure comes from the cash flows, not from a 1/K sum.',
  );
  if (volumeProblem) notes.push(`Rejected: ${volumeProblem}`);

  const feesEnabled = yesQuote.raw.metadata?.feesEnabled === true;
  if (feesEnabled) {
    notes.push(
      'The venue enables variable taker fees on this market that are NOT modelled here, so the net figure is preliminary.',
    );
  }

  const budget = config.engine.defaultBudget;
  const scale = budget / analysis.cost;

  const arbLegs: ArbitrageLeg[] = [
    {
      sourceId: yesQuote.sourceId,
      esportsGame: quoteEsportsGame(yesQuote),
      outcomeId: yesQuote.outcomeId,
      outcomeLabel: yesQuote.outcomeLabel,
      side: 'yes',
      quote: yesCost,
      oddsType: 'contract_price',
      decimalOdds: null,
      contractPrice: yesCost,
      stake: Number((yesCost * scale).toFixed(2)),
      currency: yesQuote.currency,
      stakeNative: nativeStakeOf(yesQuote, yesCost * scale, fx),
      commissionRate: yesQuote.commissionRate,
      liquidity: yesQuote.liquidity,
      volumeUsd: predictionVolumeUsd(yesQuote),
      effectivePrice: allInContractPrice(yesQuote),
      askLevels: yesQuote.raw.oddsType === 'contract_price' ? askLadderOf(yesQuote) : null,
      observedAt: yesQuote.observedAt,
      isDemo: yesQuote.isDemo,
      eventUrl: yesQuote.eventUrl ?? null,
      selectionReason: 'Cheapest available ask on the YES side.',
    },
    {
      sourceId: noQuote.sourceId,
      esportsGame: quoteEsportsGame(noQuote),
      outcomeId: noQuote.outcomeId,
      outcomeLabel: noQuote.outcomeLabel,
      side: 'no',
      quote: noCost,
      oddsType: 'contract_price',
      decimalOdds: null,
      contractPrice: noCost,
      stake: Number((noCost * scale).toFixed(2)),
      currency: noQuote.currency,
      stakeNative: nativeStakeOf(noQuote, noCost * scale, fx),
      commissionRate: noQuote.commissionRate,
      liquidity: noQuote.liquidity,
      volumeUsd: predictionVolumeUsd(noQuote),
      effectivePrice: allInContractPrice(noQuote),
      askLevels: noQuote.raw.oddsType === 'contract_price' ? askLadderOf(noQuote) : null,
      observedAt: noQuote.observedAt,
      isDemo: noQuote.isDemo,
      eventUrl: noQuote.eventUrl ?? null,
      selectionReason: 'Cheapest available ask on the NO side.',
    },
  ];

  const liquidityOk = config.engine.assumeUniversalDepth || arbLegs.every(
    (leg, i) => {
      const source = i === 0 ? yesQuote : noQuote;
      return source?.liquidity === null || (source?.liquidity ?? 0) >= leg.stake;
    },
  );
  if (!liquidityOk) {
    notes.push('Rejected: the required stake exceeds the available size in the order book.');
    if (config.engine.requireLiquidity || !config.engine.includeNonArbitrage) return null;
  }

  return {
    id: stableId('arb', ks),
    canonicalEventId: key.canonicalEventId,
    eventTitle: displayEventTitle(event, [yesQuote, noQuote]),
    sport: event?.sport ?? 'unknown',
    startTime: event?.startTime ?? null,
    marketType: 'binary_yes_no',
    line: null,
    marketKey: ks,
    legs: arbLegs,
    // Not an odds sum: for contracts we expose the cost/payout ratio instead.
    impliedProbabilitySum: 1 / analysis.cost,
    grossRoiPercent: analysis.roiPercent,
    netRoiPercent: feesEnabled ? null : analysis.roiPercent,
    isPreliminary: feesEnabled,
    isLive: [yesQuote, noQuote].some((l) => l.raw.metadata?.isLive === true),
    currency: baseCurrencyUnit(),
    budgetUsed: budget,
    theoreticalPayout: budget * (analysis.netPayout / analysis.cost),
    theoreticalProfit: budget * (analysis.profit / analysis.cost),
    roundedProfit: null,
    freshnessStatus: yesQuote.isDemo ? 'demo' : 'fresh',
    validationStatus: 'unverified',
    confidence: event?.confidence ?? 0.5,
    oldestLegAgeSeconds: Math.max(
      ...[yesQuote, noQuote].map((l) => (now.getTime() - Date.parse(l.observedAt)) / 1000),
    ),
    hasTimeSkew: false,
    isDemo: yesQuote.isDemo,
    detectedAt: now.toISOString(),
    updatedAt: now.toISOString(),
    notes,
  };
}

/**
 * Mutually-exclusive contract basket (e.g. a football 1X2 expressed as three
 * binary contracts). For every declared outcome we take the cheapest ask on
 * offer anywhere - possibly on different venues - and compare the summed cost
 * against the payout. This is the cross-venue prediction-market arbitrage and
 * is deliberately NOT a decimal 1/K sum.
 */
function analyseBasketGroup(
  group: { key: GroupKey; quotes: OddsQuote[] },
  ks: string,
  eventsById: Map<string, CanonicalEvent>,
  now: Date,
  fx?: Record<string, number>,
  trackedOpportunityIds?: ReadonlySet<string>,
  trackedMarketKeys?: ReadonlySet<string>,
): ArbitrageOpportunity | 'incomplete' | null {
  const { key, quotes } = group;

  const marketKey = ks;
  const opportunityId = stableId('arb', marketKey);
  const allowNonPositive = config.engine.includeNonArbitrage
    || isTrackedOpportunity(opportunityId, marketKey, trackedOpportunityIds, trackedMarketKeys);

  // The required outcome set is the market's own definition, taken as the
  // largest declared set, never the set that happens to have quotes.
  let required: string[] = [];
  for (const quote of quotes) {
    if (quote.declaredOutcomes.length > required.length) required = [...quote.declaredOutcomes];
  }
  required = [...new Set(required)].sort();
  if (required.length < 2) return 'incomplete';

  // Select a complete basket across exactly two venues. A simple cheapest
  // ask per outcome can select one venue's entire book instead.
  const byRole = new Map<string, OddsQuote[]>();
  for (const quote of quotes) {
    if (quote.raw.priceSide !== 'ask') continue;
    if (quote.contractPrice === null) continue;
    const role = basketRole(quote);
    if (!required.includes(role)) continue;
    const offers = byRole.get(role) ?? [];
    offers.push(quote);
    byRole.set(role, offers);
  }

  if (required.some((role) => !byRole.get(role)?.length)) return 'incomplete';

  const legs = bestCrossVenueLegs(
    byRole, required,
    (quote) => quote.contractPrice!,
    (a, b) => a < b,
    (selection) => -selection.reduce((sum, quote) => sum + quote.contractPrice!, 0),
    (selection) => rolesReferToDistinctTeams(selection, basketRole),
  );
  if (!legs) return null;

  const payout = Math.max(...legs.map((l) => l.contractPayout ?? 1));
  if (legs.some((leg) => (leg.contractPayout ?? 1) !== payout)) return null;

  /*
   * Same guard as the mixed path: a contract basket must not span different
   * kickoffs. Otherwise a series market and a single game between the same
   * teams are compared as if they were one fixture.
   */
  {
    const legTimes = legs
      .map((leg) => {
        const start = leg.raw.metadata?.startTime;
        return typeof start === 'string' ? Date.parse(start) : Number.NaN;
      })
      .filter((t) => Number.isFinite(t));
    const spread = legTimes.length > 1 ? Math.max(...legTimes) - Math.min(...legTimes) : 0;
    const isLive = legs.some((leg) => leg.raw.metadata?.isLive === true);
    if (!isLive && spread > 30 * 60_000 && process.env.ALLOW_TIME_SHIFT_ARB !== 'true') {
      const known = eventsById.get(key.canonicalEventId);
      if (known?.reviewStatus !== 'confirmed') return null;
    }
  }

  const costs = legs.map((l) => l.contractPrice ?? 0);
  const volumeProblem = predictionVolumeProblem(legs);
  if (volumeProblem && !allowNonPositive) return null;
  /*
   * Correctness, not quality: a series market is a different bet, so this gate
   * is deliberately NOT relaxed by diagnostics mode the way the volume and
   * liquidity gates are.
   */
  if (marketScopeProblem(legs)) return null;
  const analysis = analyzeContractBasket({ costs, payout });
  if (!analysis.isArbitrage && !allowNonPositive) return null;

  const budget = config.engine.defaultBudget;

  const arbLegs: ArbitrageLeg[] = legs.map((leg, i) => {
    const stake = Number((budget * (costs[i]! / analysis.cost)).toFixed(2));
    return {
      sourceId: leg.sourceId,
      esportsGame: quoteEsportsGame(leg),
      outcomeId: leg.outcomeId,
      outcomeLabel: leg.outcomeLabel,
      side: 'yes',
      quote: costs[i]!,
      oddsType: 'contract_price',
      decimalOdds: null,
      contractPrice: costs[i]!,
      stake,
      currency: leg.currency,
      stakeNative: nativeStakeOf(leg, stake, fx),
      commissionRate: leg.commissionRate,
      liquidity: leg.liquidity,
      volumeUsd: predictionVolumeUsd(leg),
      effectivePrice: allInContractPrice(leg),
      askLevels: leg.raw.oddsType === 'contract_price' ? askLadderOf(leg) : null,
      observedAt: leg.observedAt,
      isDemo: leg.isDemo,
      eventUrl: leg.eventUrl ?? null,
      selectionReason: `Cheapest ask for the "${basketRole(leg)}" outcome.`,
    };
  });

  const liquidityOk = config.engine.assumeUniversalDepth || legs.every(
    (leg, i) => leg.liquidity === null || leg.liquidity >= arbLegs[i]!.stake,
  );
  if (!liquidityOk && !allowNonPositive
    && (config.engine.requireLiquidity || !config.engine.includeNonArbitrage)) return null;

  const event = eventsById.get(key.canonicalEventId);
  const skewSeconds = legTimeSkewSeconds(legs);
  const venues = new Set(legs.map((l) => l.sourceId));
  const feesEnabled = legs.some((l) => l.raw.metadata?.feesEnabled === true);
  // Fee-adjusted cost per unit payout: folds in the venue taker fees so a
  // cross-venue basket reports a net ROI, not just the gross cash-flow sum.
  const netSum = legs.reduce((total, leg) => total + effectiveUnitPayoutCost(leg)!, 0);
  const netRoi = Number(((1 / netSum - 1) * 100).toFixed(4));

  const notes: string[] = [];
  notes.push(
    `Basket: ${required
      .map((r, i) => `${r} @ ${costs[i]!.toFixed(4)}`)
      .join(' + ')} = ${analysis.cost.toFixed(4)} against a guaranteed payout of ${payout.toFixed(2)}.`,
  );
  notes.push(
    `Gross profit ${analysis.profit.toFixed(4)} per basket (${analysis.roiPercent.toFixed(3)}%).`,
  );
  notes.push(
    'Contract prices are cash flows, not decimal odds: this is a mutually-exclusive basket, not a 1/K sum.',
  );
  if (venues.size > 1) {
    notes.push(
      `Legs are split across ${venues.size} venues; every leg must be accepted at these prices and settle under identical rules.`,
    );
  }
  if (feesEnabled) {
    notes.push(
      'At least one venue charges variable taker fees that are NOT modelled here, so the net figure is preliminary.',
    );
  }
  if (volumeProblem) notes.push(`Rejected: ${volumeProblem}`);
  const fxMissing = legs.some((leg) => nativeStakeOf(leg, 1, fx) === null);
  if (fxMissing) {
    notes.push('FX rate for at least one leg currency is unavailable: native stakes are not converted.');
  }
  const depthNote = assumedDepthNote();
  if (depthNote) notes.push(depthNote);

  return {
    id: opportunityId,
    canonicalEventId: key.canonicalEventId,
    eventTitle: displayEventTitle(event, legs),
    sport: event?.sport ?? 'unknown',
    startTime: event?.startTime ?? null,
    marketType: key.marketType as ArbitrageOpportunity['marketType'],
    line: key.line,
    marketKey,
    legs: arbLegs,
    sizeCheck: sizeCheckFor(legs, config.engine.depthProbeUsd, budget),
    // Cost as a fraction of the payout: below 1 means an arbitrage. Kept
    // distinct from the decimal 1/K figure by the market type and the notes.
    impliedProbabilitySum: analysis.cost / payout,
    grossRoiPercent: analysis.roiPercent,
    netRoiPercent: feesEnabled ? null : netRoi,
    isPreliminary: feesEnabled || fxMissing,
    isLive: legs.some((l) => l.raw.metadata?.isLive === true),
    currency: baseCurrencyUnit(),
    budgetUsed: budget,
    theoreticalPayout: budget * (analysis.netPayout / analysis.cost),
    theoreticalProfit: budget * (analysis.profit / analysis.cost),
    roundedProfit: null,
    freshnessStatus: legs.every((l) => l.isDemo) ? 'demo' : 'fresh',
    validationStatus: event?.reviewStatus === 'confirmed' ? 'candidate' : 'unverified',
    confidence: event?.confidence ?? 0.5,
    oldestLegAgeSeconds: Math.max(
      ...legs.map((l) => (now.getTime() - Date.parse(l.observedAt)) / 1000),
    ),
    hasTimeSkew: skewSeconds * 1000 > maxLegSkewMsFor(legs),
    isDemo: legs.every((l) => l.isDemo),
    detectedAt: now.toISOString(),
    updatedAt: now.toISOString(),
    notes,
  };
}
