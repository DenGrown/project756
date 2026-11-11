import type { DatabaseSync } from 'node:sqlite';
import { getDb } from '../db/index.js';
import {
  OpportunityHistoryRecorder,
  rowToHistoryPoint,
  type OpportunityHistoryPoint,
  type StoredHistoryRow,
} from './opportunityHistory.js';

/**
 * Database-facing part of opportunity history. It is separate from the pure
 * de-duplication/downsampling functions so tests (and any future consumer) can
 * use those without opening SQLite.
 */

/** Load the newest point for every opportunity so a restart does not duplicate it. */
export function loadLatestHistoryPoints(
  db: DatabaseSync = getDb(),
): Map<string, OpportunityHistoryPoint> {
  const rows = db.prepare(`
    SELECT h.id, h.opportunity_id, h.captured_at, h.gross_roi_percent,
           h.net_roi_percent, h.legs_json, h.source_initiator, h.bankroll
      FROM arbitrage_history h
      JOIN (
        SELECT opportunity_id, MAX(id) AS max_id
          FROM arbitrage_history
         GROUP BY opportunity_id
      ) latest ON latest.max_id = h.id
  `).all() as unknown as StoredHistoryRow[];
  const result = new Map<string, OpportunityHistoryPoint>();
  for (const row of rows) result.set(row.opportunity_id, rowToHistoryPoint(row));
  return result;
}

/** Create the durable recorder used by the pipeline. */
export function createOpportunityHistoryRecorder(
  db: DatabaseSync = getDb(),
): OpportunityHistoryRecorder {
  const insert = db.prepare(`
    INSERT INTO arbitrage_history (
      opportunity_id, captured_at, gross_roi_percent, net_roi_percent,
      legs_json, source_initiator, bankroll
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  return new OpportunityHistoryRecorder((opportunityId, point) => {
    insert.run(
      opportunityId,
      point.at,
      point.grossRoiPercent,
      point.netRoiPercent,
      JSON.stringify(point.legs),
      point.sourceInitiator,
      point.bankroll,
    );
  }, loadLatestHistoryPoints(db));
}

/** Read one opportunity's durable series, oldest first. Never crosses ids. */
export function queryOpportunityHistory(
  opportunityId: string,
  since: Date | null,
  db: DatabaseSync = getDb(),
): OpportunityHistoryPoint[] {
  const where = since === null
    ? 'opportunity_id = ?'
    : 'opportunity_id = ? AND captured_at >= ?';
  const params: string[] = since === null
    ? [opportunityId]
    : [opportunityId, since.toISOString()];
  const rows = db.prepare(`
    SELECT id, opportunity_id, captured_at, gross_roi_percent,
           net_roi_percent, legs_json, source_initiator, bankroll
      FROM arbitrage_history
     WHERE ${where}
     ORDER BY captured_at ASC, id ASC
  `).all(...params) as unknown as StoredHistoryRow[];
  return rows.map(rowToHistoryPoint);
}
