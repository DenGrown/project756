import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/index.js';
import {
  findCanonicalEventByRef,
  touchCanonicalEventStatusObservation,
  updateCanonicalEventStatus,
} from './canonicalRegistry.js';
import {
  mapPolymarketSportsStatus,
  polymarketSportsStatusDetail,
  polymarketSportsStatusSource,
  type PolymarketSportsFrame,
} from './polymarketSports.js';

export interface PolymarketSportsApplyResult {
  updated: number;
  unchanged: number;
  unmatched: number;
  nonMatch: number;
}

/**
 * Persist provider observations for gameIds already mapped to a canonical
 * fixture. Unmatched frames are counted, never used to create an event: Gamma
 * is the catalogue authority and the schedule must not invent a match.
 */
export function applyPolymarketSportsFrames(
  frames: readonly PolymarketSportsFrame[],
  db: DatabaseSync = getDb(),
  now: Date = new Date(),
): PolymarketSportsApplyResult {
  const result: PolymarketSportsApplyResult = {
    updated: 0,
    unchanged: 0,
    unmatched: 0,
    nonMatch: 0,
  };
  const source = polymarketSportsStatusSource();

  for (const frame of frames) {
    const status = mapPolymarketSportsStatus(frame);
    if (status === null) {
      result.unmatched += 1;
      continue;
    }

    const event = findCanonicalEventByRef('polymarket', frame.gameId, null, db);
    if (!event) {
      result.unmatched += 1;
      continue;
    }
    if (event.kind !== 'match') {
      result.nonMatch += 1;
      continue;
    }

    const detail = polymarketSportsStatusDetail(frame);
    if (event.status === status && event.statusSource === source && event.statusDetail === detail) {
      // Same status value, but this frame is still a fresh provider
      // observation. Refresh the timestamp so the Phase 3 freshness gate does
      // not discard a quiet live match.
      touchCanonicalEventStatusObservation(event.id, db, now, detail);
      result.unchanged += 1;
      continue;
    }

    updateCanonicalEventStatus(event.id, {
      status,
      statusSource: source,
      statusUpdatedAt: now.toISOString(),
      statusDetail: detail,
    }, db, now);
    result.updated += 1;
  }

  return result;
}
