import type { ArbitrageLeg, ArbitrageOpportunity, CanonicalEvent } from '../domain/types.js';

/**
 * A pinned detail is allowed to stay open while a source is stale, but not
 * forever after the event itself has finished. There is no settlement feed, so
 * the start time plus a generous grace window is the only honest signal.
 */
export const DETAIL_EVENT_GRACE_MS = Number(process.env.DETAIL_EVENT_GRACE_MS ?? 12 * 3_600_000);

export interface PinnedOpportunitySnapshot {
  opportunity: ArbitrageOpportunity;
  /** Last event snapshot, kept when the live matching list no longer has it. */
  event: CanonicalEvent | null;
  pinnedAt: string;
  updatedAt: string;
  /** No fresh engine result this cycle: keep the last prices, mark them stale. */
  stale: boolean;
  /** The event's grace window has passed; the UI may close the detail. */
  eventFinished: boolean;
}

/** True when the event is long past its start and the detail may be closed. */
export function isEventFinished(
  event: Pick<CanonicalEvent, 'startTime'> | null | undefined,
  opportunity: Pick<ArbitrageOpportunity, 'startTime'> | null | undefined,
  now: Date,
): boolean {
  const start = event?.startTime ?? opportunity?.startTime ?? null;
  if (!start) return false;
  const startMs = Date.parse(start);
  if (!Number.isFinite(startMs)) return false;
  return now.getTime() - startMs > DETAIL_EVENT_GRACE_MS;
}

function effectiveRoi(opportunity: ArbitrageOpportunity): number {
  return opportunity.netRoiPercent ?? opportunity.grossRoiPercent;
}

/**
 * Stable identity of the bets in a pinned row. Prices and ROI change, but the
 * actual tickets must not silently move to another bookmaker or to the other
 * side of a prediction market. The signature deliberately excludes odds and
 * stakes for that reason.
 */
export function legSignatureOf(legs: readonly ArbitrageLeg[]): string {
  return JSON.stringify(
    legs
      .map((leg) => [leg.sourceId, leg.outcomeId, leg.side])
      .sort((a, b) => {
        const left = a.join('\0');
        const right = b.join('\0');
        return left < right ? -1 : left > right ? 1 : 0;
      }),
  );
}

export interface PinnedIdentity {
  marketKey?: string;
  /** Legs from the original open row. Preferred over a client-supplied value. */
  legs?: readonly ArbitrageLeg[];
  /** Used only when a client re-pins after a backend restart. */
  legSignature?: string | null;
}

function pinnedSignature(pinned: PinnedIdentity): string | null {
  if (pinned.legs) return legSignatureOf(pinned.legs);
  const supplied = pinned.legSignature?.trim();
  return supplied ? supplied : null;
}

function samePinnedLegs(
  opportunity: ArbitrageOpportunity,
  signature: string | null,
): boolean {
  return signature === null || legSignatureOf(opportunity.legs) === signature;
}

/**
 * Pick the current engine row that belongs to an open detail.
 *
 * The exact id wins while that exact bet is still present. If the engine now
 * produces the same market with a different venue pair, we must NOT follow that
 * row: the operator pinned specific bookmakers/outcomes. Keep the original
 * ticket signature; if it is absent, the caller can only keep the last
 * snapshot and mark it stale.
 */
export function pickPinnedOpportunity(
  pinnedId: string,
  pinned: PinnedIdentity,
  candidates: readonly ArbitrageOpportunity[],
): ArbitrageOpportunity | null {
  const signature = pinnedSignature(pinned);
  const exact = candidates.find(
    (opportunity) => opportunity.id === pinnedId && samePinnedLegs(opportunity, signature),
  );
  if (exact) return exact;

  const marketKey = pinned.marketKey;
  if (!marketKey) return null;

  let best: ArbitrageOpportunity | null = null;
  for (const opportunity of candidates) {
    if (opportunity.marketKey !== marketKey) continue;
    if (!samePinnedLegs(opportunity, signature)) continue;
    if (!best || effectiveRoi(opportunity) > effectiveRoi(best)) best = opportunity;
  }
  return best;
}

/**
 * Refresh one open detail from the current engine output. A real current row
 * (even a negative one) clears `stale`; no row at all keeps the last values but
 * marks them stale so the API/UI cannot present them as a live result.
 */
export function refreshPinnedSnapshot(
  snapshot: PinnedOpportunitySnapshot,
  candidates: readonly ArbitrageOpportunity[],
  events: readonly CanonicalEvent[],
  now: Date,
): void {
  const current = pickPinnedOpportunity(snapshot.opportunity.id, snapshot.opportunity, candidates);
  if (current) {
    snapshot.opportunity = current;
    snapshot.updatedAt = now.toISOString();
    snapshot.stale = false;
  } else {
    snapshot.stale = true;
  }

  const event = events.find(
    (candidate) => candidate.id === snapshot.opportunity.canonicalEventId,
  );
  if (event) snapshot.event = event;
  snapshot.eventFinished = isEventFinished(
    event ?? snapshot.event,
    snapshot.opportunity,
    now,
  );
}
