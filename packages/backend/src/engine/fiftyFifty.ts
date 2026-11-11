import type { ArbitrageOpportunity, CanonicalEvent } from '../domain/types.js';

/**
 * Cancellation outcome (50/50) for a bookmaker + Polymarket basket: the bookmaker returns the stake and Polymarket resolves the contract at 50c.
 *
 * This is NOT an arbitrage claim and NOT a generic "stress card". It answers the cancellation outcome:
 * concrete settlement question: what happens if the match is cancelled or
 * otherwise voided, the bookmaker returns the stake, and Polymarket resolves
 * the contract at $0.50 per share?
 *
 * The calculation uses the actual cumulative ask-ladder fill
 * (`sizeCheck.filledShares`, contract cost and fees) and never invents depth.
 * P&L is always measured against the total committed outlay:
 *
 *   totalOutlay = contract cost + Polymarket fees + bookmaker stake
 *   roiPercent  = net P&L / totalOutlay * 100
 *
 * The same denominator is used for the two alternatives where the bookmaker
 * leg settles normally while Polymarket still resolves at 50/50.
 */

const SUPPORTED_MARKETS = new Set([
  'match_winner',
  'match_winner_no_draw',
  'map_winner',
]);

export type FiftyFiftyUnsupportedReason =
  | 'unsupported_market'
  | 'not_two_legs'
  | 'no_polymarket_contract'
  | 'no_bookmaker_leg'
  | 'no_size_check'
  | 'no_executable_depth'
  | 'no_bookmaker_stake';

/**
 * A non-blocking reason why the scenario is an estimate. A two-leg scenario is
 * still useful before the fixture/rules are confirmed, but it must never be
 * presented as confirmed.
 */
export type FiftyFiftyWarningCode =
  | 'event_not_confirmed'
  | 'preliminary';

export interface FiftyFiftyFormulaInput {
  filledShares: number;
  /** Contract cost only (no fees). */
  polyStakeUsd: number;
  /** Taker fees paid on the cumulative ladder fill. */
  polyFeesUsd: number;
  /** Cash staked on the bookmaker leg for the same filled share count. */
  bookmakerStakeUsd: number;
}

export interface FiftyFiftyFormulaResult {
  payout50Usd: number;
  polyNet50Usd: number;
  /** Contract cost + fees + bookmaker stake. The ROI denominator. */
  totalOutlayUsd: number;
}

/**
 * Base result for one settlement combination. `bookmakerPnlUsd` is the P&L of
 * the bookmaker leg alone; returned stake or a winning payout is NOT P&L and is
 * exposed separately where it applies.
 */
export interface FiftyFiftyOutcome {
  bookmakerPnlUsd: number;
  polyPayoutUsd: number;
  polyNetUsd: number;
  netPnlUsd: number;
  /** netPnlUsd / totalOutlayUsd * 100. */
  roiPercent: number;
}

export interface FiftyFiftyCancellationOutcome extends FiftyFiftyOutcome {
  /** The bookmaker's returned stake. This is cash returned, not profit. */
  bookmakerStakeReturnedUsd: number;
}

export interface FiftyFiftyBookmakerWinsOutcome extends FiftyFiftyOutcome {
  /** Winning bookmaker payout including the stake. */
  bookmakerPayoutUsd: number;
}

export interface FiftyFiftyScenario {
  contractSourceId: string;
  bookmakerSourceId: string;
  /** Canonical event review status, null when the event could not be loaded. */
  eventReviewStatus: CanonicalEvent['reviewStatus'] | null;
  eventConfirmed: boolean;
  /** Underlying opportunity has unverified fees/FX inputs. */
  preliminary: boolean;
  /** True when any warning applies: the scenario must be labelled an estimate. */
  estimate: boolean;
  warnings: FiftyFiftyWarningCode[];
  /** Cumulative shares actually filled at the selected bankroll. */
  filledShares: number;
  /** Contract cash cost of those shares, excluding fees. */
  polyStakeUsd: number;
  /** Cumulative taker fees for those shares. */
  polyFeesUsd: number;
  bookmakerStakeUsd: number;
  bookmakerOdds: number;
  /** Contract cost + fees + bookmaker stake. The single ROI denominator. */
  totalOutlayUsd: number;
  /** Machine-readable reminder of the ROI denominator. */
  roiBasis: 'total_committed_outlay';
  /**
   * Match cancelled/voided: bookmaker returns the stake, Polymarket pays 50c
   * per share. This is the primary scenario the card exists to show.
   */
  cancellation: FiftyFiftyCancellationOutcome;
  /** Polymarket still 50/50, but the bookmaker leg settles as a loss. */
  bookmakerLoses: FiftyFiftyOutcome;
  /** Polymarket still 50/50, but the bookmaker leg wins at its decimal odds. */
  bookmakerWins: FiftyFiftyBookmakerWinsOutcome;
  /** True when the full bankroll was executable; false means max size only. */
  depthSufficient: boolean;
  /** Operator-facing flag: the card describes the maximum executable size. */
  executableOnly: boolean;
  maxExecutableShares: number | null;
  maxExecutableBudgetUsd: number | null;
  budgetUsd: number;
}

export interface FiftyFiftyEvaluation {
  scenario: FiftyFiftyScenario | null;
  reason: FiftyFiftyUnsupportedReason | null;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function roiPercent(netPnlUsd: number, totalOutlayUsd: number): number {
  return totalOutlayUsd > 0 ? (netPnlUsd / totalOutlayUsd) * 100 : 0;
}

export function computeFiftyFiftyFormula(
  input: FiftyFiftyFormulaInput,
): FiftyFiftyFormulaResult | null {
  const { filledShares, polyStakeUsd, polyFeesUsd, bookmakerStakeUsd } = input;
  if (!finite(filledShares) || filledShares <= 0) return null;
  if (!finite(polyStakeUsd) || polyStakeUsd < 0) return null;
  if (!finite(polyFeesUsd) || polyFeesUsd < 0) return null;
  if (!finite(bookmakerStakeUsd) || bookmakerStakeUsd <= 0) return null;

  const payout50Usd = filledShares * 0.5;
  const polyNet50Usd = payout50Usd - polyStakeUsd - polyFeesUsd;
  const totalOutlayUsd = polyStakeUsd + polyFeesUsd + bookmakerStakeUsd;
  return { payout50Usd, polyNet50Usd, totalOutlayUsd };
}

/**
 * Conservative eligibility for the settlement math: only a supported
 * full-match/map market, exactly one Polymarket contract and one bookmaker
 * decimal leg, and only when the cumulative execution fields actually exist.
 *
 * Review status is deliberately NOT an eligibility gate. An unconfirmed event
 * or preliminary fee/FX input still produces the scenario, marked as an
 * estimate with warning codes. Only invalid legs/market/depth hide it.
 */
export function evaluateFiftyFifty(
  opportunity: ArbitrageOpportunity,
  event: CanonicalEvent | null | undefined,
): FiftyFiftyEvaluation {
  if (!SUPPORTED_MARKETS.has(opportunity.marketType)) {
    return { scenario: null, reason: 'unsupported_market' };
  }
  if (opportunity.legs.length !== 2) {
    return { scenario: null, reason: 'not_two_legs' };
  }
  const contracts = opportunity.legs.filter((leg) => leg.oddsType === 'contract_price');
  const bookmakers = opportunity.legs.filter((leg) => leg.oddsType === 'decimal');
  if (contracts.length !== 1) {
    return { scenario: null, reason: 'no_polymarket_contract' };
  }
  if (bookmakers.length !== 1) {
    return { scenario: null, reason: 'no_bookmaker_leg' };
  }
  const contract = contracts[0]!;
  const bookmaker = bookmakers[0]!;
  if (contract.sourceId !== 'polymarket' || bookmaker.sourceId === contract.sourceId) {
    return { scenario: null, reason: 'no_polymarket_contract' };
  }

  const check = opportunity.sizeCheck;
  if (!check || check.sourceId !== contract.sourceId) {
    return { scenario: null, reason: 'no_size_check' };
  }
  if (!finite(check.filledShares) || check.filledShares <= 0) {
    return { scenario: null, reason: 'no_executable_depth' };
  }
  if (!finite(check.contractCostUsd) || check.contractCostUsd < 0) {
    return { scenario: null, reason: 'no_executable_depth' };
  }
  if (!finite(check.feeUsd) || check.feeUsd < 0) {
    return { scenario: null, reason: 'no_executable_depth' };
  }
  if (!finite(check.otherStakePerShare) || check.otherStakePerShare <= 0) {
    return { scenario: null, reason: 'no_bookmaker_stake' };
  }
  const bookmakerOdds = bookmaker.decimalOdds ?? bookmaker.quote;
  if (!finite(bookmakerOdds) || bookmakerOdds <= 1) {
    return { scenario: null, reason: 'no_bookmaker_leg' };
  }

  const filledShares = check.filledShares;
  const bookmakerStakeUsd = filledShares * check.otherStakePerShare;
  const formula = computeFiftyFiftyFormula({
    filledShares,
    polyStakeUsd: check.contractCostUsd,
    polyFeesUsd: check.feeUsd,
    bookmakerStakeUsd,
  });
  if (!formula) return { scenario: null, reason: 'no_executable_depth' };

  const { payout50Usd, polyNet50Usd, totalOutlayUsd } = formula;
  const cancellationNetPnlUsd = polyNet50Usd;
  const losesNetPnlUsd = polyNet50Usd - bookmakerStakeUsd;
  const winsBookmakerPnlUsd = bookmakerStakeUsd * (bookmakerOdds - 1);
  const winsNetPnlUsd = polyNet50Usd + winsBookmakerPnlUsd;

  const eventConfirmed = event?.reviewStatus === 'confirmed';
  const preliminary = opportunity.isPreliminary;
  const warnings: FiftyFiftyWarningCode[] = [];
  if (!eventConfirmed) warnings.push('event_not_confirmed');
  if (preliminary) warnings.push('preliminary');

  const depthSufficient = check.depthSufficient !== false
    && check.liquiditySufficient !== false;
  return {
    scenario: {
      contractSourceId: contract.sourceId,
      bookmakerSourceId: bookmaker.sourceId,
      eventReviewStatus: event?.reviewStatus ?? null,
      eventConfirmed,
      preliminary,
      estimate: warnings.length > 0,
      warnings,
      filledShares,
      polyStakeUsd: check.contractCostUsd,
      polyFeesUsd: check.feeUsd,
      bookmakerStakeUsd,
      bookmakerOdds,
      totalOutlayUsd,
      roiBasis: 'total_committed_outlay',
      cancellation: {
        bookmakerStakeReturnedUsd: bookmakerStakeUsd,
        bookmakerPnlUsd: 0,
        polyPayoutUsd: payout50Usd,
        polyNetUsd: polyNet50Usd,
        netPnlUsd: cancellationNetPnlUsd,
        roiPercent: roiPercent(cancellationNetPnlUsd, totalOutlayUsd),
      },
      bookmakerLoses: {
        bookmakerPnlUsd: -bookmakerStakeUsd,
        polyPayoutUsd: payout50Usd,
        polyNetUsd: polyNet50Usd,
        netPnlUsd: losesNetPnlUsd,
        roiPercent: roiPercent(losesNetPnlUsd, totalOutlayUsd),
      },
      bookmakerWins: {
        bookmakerPayoutUsd: bookmakerStakeUsd * bookmakerOdds,
        bookmakerPnlUsd: winsBookmakerPnlUsd,
        polyPayoutUsd: payout50Usd,
        polyNetUsd: polyNet50Usd,
        netPnlUsd: winsNetPnlUsd,
        roiPercent: roiPercent(winsNetPnlUsd, totalOutlayUsd),
      },
      depthSufficient,
      executableOnly: !depthSufficient,
      maxExecutableShares: finite(check.maxExecutableShares)
        ? check.maxExecutableShares
        : null,
      maxExecutableBudgetUsd: finite(check.maxExecutableBudget)
        ? check.maxExecutableBudget
        : null,
      budgetUsd: finite(check.budgetUsd) ? check.budgetUsd : opportunity.budgetUsed,
    },
    reason: null,
  };
}

/** Convenience wrapper used by the detail endpoint. */
export function buildFiftyFiftyScenario(
  opportunity: ArbitrageOpportunity,
  event: CanonicalEvent | null | undefined,
): FiftyFiftyScenario | null {
  return evaluateFiftyFifty(opportunity, event).scenario;
}
