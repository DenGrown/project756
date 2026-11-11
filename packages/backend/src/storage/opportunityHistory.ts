import type { ArbitrageLeg, ArbitrageOpportunity, SizeCheck } from '../domain/types.js';

/**
 * Durable ROI series for one opportunity id.
 *
 * The engine republishes the same stable id every cycle while a pair lasts, so
 * the history must never be keyed by anything looser: mixing two opportunities
 * would draw a chart that never existed. A point is appended only when the
 * prices or the ROI actually move; an unchanged tick is a no-op.
 */

export interface OpportunityHistoryLeg {
  sourceId: string;
  /**
   * Decimal odds used for the comparison line. For a contract this is the
   * all-in effective price converted to odds (1 / effectivePrice), so it is
   * comparable with the bookmaker leg.
   */
  odds: number | null;
  /** Raw contract price in 0..1; null for a decimal bookmaker leg. */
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

export interface StoredHistoryRow {
  id: number;
  opportunity_id: string;
  captured_at: string;
  gross_roi_percent: number;
  net_roi_percent: number | null;
  legs_json: string;
  source_initiator: string | null;
  bankroll: number;
}

const EPSILON = 1e-9;

function finite(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function historyLegOf(leg: ArbitrageLeg, sizeCheck?: SizeCheck | null): OpportunityHistoryLeg {
  if (leg.oddsType === 'contract_price') {
    const price = finite(leg.contractPrice) ? leg.contractPrice : finite(leg.quote) ? leg.quote : null;
    const effective = finite(leg.effectivePrice) && leg.effectivePrice > 0 ? leg.effectivePrice : null;
    /*
     * The series should show what the operator would actually pay at the
     * selected bankroll: the cumulative ladder average with fees, not only the
     * top ask. Fall back to the quoted all-in price when no execution plan was
     * published.
     */
    const bankrollPrice = sizeCheck && sizeCheck.sourceId === leg.sourceId
      && finite(sizeCheck.allInAveragePrice) && sizeCheck.allInAveragePrice > 0
      ? sizeCheck.allInAveragePrice
      : null;
    const odds = bankrollPrice !== null
      ? 1 / bankrollPrice
      : effective !== null
        ? 1 / effective
        : price !== null && price > 0
          ? 1 / price
          : null;
    return { sourceId: leg.sourceId, odds: odds === null ? null : Number(odds.toFixed(6)), price };
  }
  const odds = finite(leg.decimalOdds) && leg.decimalOdds > 1
    ? leg.decimalOdds
    : finite(leg.quote) && leg.quote > 1
      ? leg.quote
      : null;
  return { sourceId: leg.sourceId, odds, price: null };
}

/** Worst-case leg age used by the history guard, in ms. */
export function historyFreshnessLimitMs(isLive: boolean): number {
  return isLive ? 10_000 : 180_000;
}

/**
 * History must not record a snapshot whose own observedAt is outside the
 * freshness window. The engine normally removes those already, but the guard
 * is repeated here so a future engine path cannot leak a stale point.
 */
export function historyLegsFresh(
  opportunity: Pick<ArbitrageOpportunity, 'legs' | 'isLive'>,
  now: Date,
  maxAgeMs = historyFreshnessLimitMs(opportunity.isLive),
): boolean {
  const nowMs = now.getTime();
  return opportunity.legs.every((leg) => {
    const observed = Date.parse(leg.observedAt);
    return Number.isFinite(observed) && nowMs - observed <= maxAgeMs + 1;
  });
}

function sameLeg(a: OpportunityHistoryLeg, b: OpportunityHistoryLeg): boolean {
  const oddsEqual = a.odds === null && b.odds === null
    ? true
    : a.odds !== null && b.odds !== null && Math.abs(a.odds - b.odds) <= EPSILON;
  const priceEqual = a.price === null && b.price === null
    ? true
    : a.price !== null && b.price !== null && Math.abs(a.price - b.price) <= EPSILON;
  return a.sourceId === b.sourceId && oddsEqual && priceEqual;
}

/** The source whose price moved between two points, if exactly one can be named. */
export function historyInitiator(
  previous: OpportunityHistoryPoint | null,
  next: OpportunityHistoryPoint,
): string | null {
  if (!previous) return null;
  const before = new Map(previous.legs.map((leg) => [leg.sourceId, leg]));
  const changed = next.legs.filter((leg) => {
    const old = before.get(leg.sourceId);
    return !old || !sameLeg(old, leg);
  });
  return changed.length > 0 ? changed[0]!.sourceId : null;
}

export function historyPointChanged(
  previous: OpportunityHistoryPoint,
  next: OpportunityHistoryPoint,
): boolean {
  if (Math.abs(previous.roiPercent - next.roiPercent) > EPSILON) return true;
  if (Math.abs(previous.grossRoiPercent - next.grossRoiPercent) > EPSILON) return true;
  const previousNet = previous.netRoiPercent;
  const nextNet = next.netRoiPercent;
  if (previousNet === null && nextNet === null) {
    // fall through to the leg comparison
  } else if (previousNet === null || nextNet === null) {
    return true;
  } else if (Math.abs(previousNet - nextNet) > EPSILON) {
    return true;
  }
  if (previous.legs.length !== next.legs.length) return true;
  for (let i = 0; i < previous.legs.length; i += 1) {
    if (!sameLeg(previous.legs[i]!, next.legs[i]!)) return true;
  }
  return false;
}

export function buildHistoryPoint(
  opportunity: ArbitrageOpportunity,
  capturedAt: Date,
  sourceInitiator: string | null = null,
): OpportunityHistoryPoint {
  const net = finite(opportunity.netRoiPercent) ? opportunity.netRoiPercent : null;
  const roiPercent = net ?? opportunity.grossRoiPercent;
  return {
    at: capturedAt.toISOString(),
    roiPercent,
    grossRoiPercent: opportunity.grossRoiPercent,
    netRoiPercent: net,
    legs: opportunity.legs.map((leg) => historyLegOf(leg, opportunity.sizeCheck)),
    sourceInitiator,
    bankroll: finite(opportunity.sizeCheck?.budgetUsd)
      ? opportunity.sizeCheck.budgetUsd
      : opportunity.budgetUsed,
  };
}

/**
 * In-memory de-duplicator with an injectable append function. Keeping this
 * pure makes the "only on change" rule testable without a database.
 */
export class OpportunityHistoryRecorder {
  private readonly last = new Map<string, OpportunityHistoryPoint>();

  constructor(
    private readonly append: (opportunityId: string, point: OpportunityHistoryPoint) => void,
    initial: Iterable<readonly [string, OpportunityHistoryPoint]> = [],
  ) {
    for (const [id, point] of initial) this.last.set(id, point);
  }

  record(opportunity: ArbitrageOpportunity, capturedAt: Date): boolean {
    const point = buildHistoryPoint(opportunity, capturedAt);
    const previous = this.last.get(opportunity.id) ?? null;
    if (previous && !historyPointChanged(previous, point)) return false;
    point.sourceInitiator = historyInitiator(previous, point);
    this.append(opportunity.id, point);
    this.last.set(opportunity.id, point);
    return true;
  }

  lastPoint(opportunityId: string): OpportunityHistoryPoint | null {
    return this.last.get(opportunityId) ?? null;
  }
}

export function rowToHistoryPoint(row: StoredHistoryRow): OpportunityHistoryPoint {
  let legs: OpportunityHistoryLeg[] = [];
  try {
    const parsed: unknown = JSON.parse(row.legs_json);
    if (Array.isArray(parsed)) {
      legs = parsed.filter((entry): entry is OpportunityHistoryLeg =>
        Boolean(entry) && typeof entry === 'object'
        && typeof (entry as OpportunityHistoryLeg).sourceId === 'string');
    }
  } catch {
    legs = [];
  }
  return {
    at: row.captured_at,
    roiPercent: row.net_roi_percent ?? row.gross_roi_percent,
    grossRoiPercent: row.gross_roi_percent,
    netRoiPercent: row.net_roi_percent,
    legs,
    sourceInitiator: row.source_initiator,
    bankroll: row.bankroll,
  };
}

/**
 * Keep a graph readable without changing its shape: first, last, minimum and
 * maximum are always retained, and the remaining budget is spread evenly over
 * the original indexes. Order is preserved and no point is synthesised.
 */
export function downsampleHistory(
  points: readonly OpportunityHistoryPoint[],
  maxPoints = 300,
): OpportunityHistoryPoint[] {
  if (maxPoints <= 0) return [];
  if (points.length <= maxPoints) return [...points];
  if (maxPoints === 1) return [points[points.length - 1]!];

  let minIndex = 0;
  let maxIndex = 0;
  for (let i = 1; i < points.length; i += 1) {
    if (points[i]!.roiPercent < points[minIndex]!.roiPercent) minIndex = i;
    if (points[i]!.roiPercent > points[maxIndex]!.roiPercent) maxIndex = i;
  }
  if (maxPoints === 2) return [points[0]!, points[points.length - 1]!];
  if (maxPoints === 3) {
    const middle = minIndex !== 0 && minIndex !== points.length - 1
      ? minIndex
      : maxIndex !== 0 && maxIndex !== points.length - 1
        ? maxIndex
        : Math.floor(points.length / 2);
    return [...new Set([0, middle, points.length - 1])]
      .sort((a, b) => a - b)
      .map((index) => points[index]!);
  }

  const keep = new Set<number>([0, points.length - 1, minIndex, maxIndex]);
  const remaining = maxPoints - keep.size;
  if (remaining > 0) {
    const step = (points.length - 1) / (remaining + 1);
    for (let i = 1; i <= remaining; i += 1) {
      keep.add(Math.round(i * step));
    }
  }
  return [...keep]
    .sort((a, b) => a - b)
    .slice(0, maxPoints)
    .map((index) => points[index]!);
}
