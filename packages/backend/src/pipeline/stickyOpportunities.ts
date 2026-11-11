import type { ArbitrageOpportunity } from '../domain/types.js';

/**
 * How long an opportunity stays in the tracking set after it was last built.
 *
 * A row that is still produced by the engine (even below the reporting floor)
 * is refreshed every cycle, so an active negative row never expires. The TTL
 * only removes ids that can no longer be rebuilt, for example after an event
 * or one of its quotes disappeared.
 */
export const STICKY_OPPORTUNITY_TTL_MS = 10 * 60_000;

/**
 * Return the ids that should be rebuilt even when their ROI is below the
 * normal reporting floor, and drop the ones that have been unbuildable for too
 * long. Mutates `seen` so the caller's tracking set stays small.
 */
export function activeStickyIds(
  seen: Map<string, number>,
  now: Date,
  ttlMs: number = STICKY_OPPORTUNITY_TTL_MS,
): string[] {
  const nowMs = now.getTime();
  const ids: string[] = [];
  for (const [id, seenAt] of seen) {
    if (nowMs - seenAt > ttlMs) {
      seen.delete(id);
    } else {
      ids.push(id);
    }
  }
  return ids;
}

/**
 * Update the rolling "was visible" set and return the rows that must stay in
 * the public feed despite falling below the normal ROI floor.
 *
 * `visible` is the engine's normal positive result, `tracked` contains rows
 * the engine rebuilt only because they were requested. A tracked row is
 * re-exposed only when it was previously visible; a purely pinned row must not
 * leak into the general list.
 */
export function collectStickyOpportunities(
  seen: Map<string, number>,
  visible: readonly ArbitrageOpportunity[],
  tracked: readonly ArbitrageOpportunity[],
  now: Date,
  ttlMs: number = STICKY_OPPORTUNITY_TTL_MS,
): ArbitrageOpportunity[] {
  const nowMs = now.getTime();

  for (const opportunity of visible) {
    seen.set(opportunity.id, nowMs);
  }

  const sticky: ArbitrageOpportunity[] = [];
  for (const opportunity of tracked) {
    if (!seen.has(opportunity.id)) continue;
    // The row is still being built, so keep it alive even if it stays
    // negative for longer than the cleanup TTL.
    seen.set(opportunity.id, nowMs);
    sticky.push({ ...opportunity, sticky: true });
  }

  for (const [id, seenAt] of seen) {
    if (nowMs - seenAt > ttlMs) seen.delete(id);
  }

  return sticky;
}
