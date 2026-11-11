import type { DatabaseSync } from 'node:sqlite';
import type { CanonicalEvent, OddsQuote } from '../domain/types.js';
import { getDb } from '../db/index.js';
import {
  validateCanonicalEventInput,
  validateCanonicalEventRefInput,
  validateCanonicalEventStatusInput,
  type CanonicalEventInput,
  type CanonicalEventRecord,
  type CanonicalEventRefInput,
  type CanonicalEventRefRecord,
  type CanonicalEventStatusInput,
} from './eventStatus.js';
import { canonicalRefsForPolymarketQuote } from './polymarketRefs.js';

/**
 * Durable canonical event registry (Phase 1).
 *
 * The matcher keeps producing its existing `CanonicalEvent` ids. This module
 * stores the same id in `canonical_event`, plus explicit provider refs, so a
 * future live-status layer can switch semantics without renaming anything the
 * API or a human review already uses.
 */

interface CanonicalEventRow {
  id: string;
  sport: string;
  kind: CanonicalEventRecord['kind'];
  title: string;
  league: string | null;
  scheduled_start_at: string | null;
  status: CanonicalEventRecord['status'];
  status_source: string | null;
  status_updated_at: string | null;
  status_detail: string | null;
  created_at: string;
  updated_at: string;
}

interface CanonicalEventRefRow {
  canonical_event_id: string;
  provider: string;
  external_event_id: string;
  external_market_id: string | null;
  created_at: string;
}

export interface CanonicalStatusUpdate {
  canonicalEventId: string;
  status: CanonicalEventRecord['status'];
  statusSource: string | null;
  statusUpdatedAt: string;
  statusDetail: string | null;
}

function rowToEvent(row: CanonicalEventRow): CanonicalEventRecord {
  return {
    id: row.id,
    sport: row.sport,
    kind: row.kind,
    title: row.title,
    league: row.league,
    scheduledStartAt: row.scheduled_start_at,
    status: row.status,
    statusSource: row.status_source,
    statusUpdatedAt: row.status_updated_at,
    statusDetail: row.status_detail,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToRef(row: CanonicalEventRefRow): CanonicalEventRefRecord {
  return {
    canonicalEventId: row.canonical_event_id,
    provider: row.provider,
    externalEventId: row.external_event_id,
    externalMarketId: row.external_market_id,
    createdAt: row.created_at,
  };
}

/** Insert or update the descriptive shell without clobbering provider status. */
export function upsertCanonicalEvent(
  input: CanonicalEventInput,
  db: DatabaseSync = getDb(),
  now: Date = new Date(),
): CanonicalEventRecord {
  const value = validateCanonicalEventInput(input, now);

  const insertSql = `
    INSERT INTO canonical_event (
      id, sport, kind, title, league, scheduled_start_at,
      status, status_source, status_updated_at, status_detail,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      sport = excluded.sport,
      kind = excluded.kind,
      title = excluded.title,
      league = excluded.league,
      scheduled_start_at = excluded.scheduled_start_at,
      updated_at = excluded.updated_at
  `;
  const updateStatusSql = `
    INSERT INTO canonical_event (
      id, sport, kind, title, league, scheduled_start_at,
      status, status_source, status_updated_at, status_detail,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      sport = excluded.sport,
      kind = excluded.kind,
      title = excluded.title,
      league = excluded.league,
      scheduled_start_at = excluded.scheduled_start_at,
      status = excluded.status,
      status_source = excluded.status_source,
      status_updated_at = excluded.status_updated_at,
      status_detail = excluded.status_detail,
      updated_at = excluded.updated_at
  `;

  db.prepare(value.statusProvided ? updateStatusSql : insertSql).run(
    value.id,
    value.sport,
    value.kind,
    value.title,
    value.league,
    value.scheduledStartAt,
    value.status,
    value.statusSource,
    value.statusUpdatedAt,
    value.statusDetail,
    value.createdAt,
    value.updatedAt,
  );

  const stored = getCanonicalEvent(value.id, db);
  if (!stored) throw new Error(`Failed to store canonical event ${value.id}`);
  return stored;
}

/** Explicit provider/operator status transition with an audit source. */
export function updateCanonicalEventStatus(
  id: string,
  input: CanonicalEventStatusInput,
  db: DatabaseSync = getDb(),
  now: Date = new Date(),
): CanonicalEventRecord {
  const value = validateCanonicalEventStatusInput(input, now);
  const result = db.prepare(`
    UPDATE canonical_event
       SET status = ?,
           status_source = ?,
           status_updated_at = ?,
           status_detail = ?,
           updated_at = ?
     WHERE id = ?
  `).run(
    value.status,
    value.statusSource,
    value.statusUpdatedAt,
    value.statusDetail,
    now.toISOString(),
    id,
  );
  if (Number(result.changes ?? 0) === 0) {
    throw new Error(`Canonical event ${id} not found`);
  }
  const stored = getCanonicalEvent(id, db);
  if (!stored) throw new Error(`Canonical event ${id} disappeared after update`);
  return stored;
}

/**
 * Record a fresh provider observation without changing the status value.
 *
 * The sports push feed only sends score/status updates, and identical frames
 * are common. Refreshing `status_updated_at` on every matching observation is
 * what makes the Phase 3 freshness window meaningful: a quiet live match stays
 * fresh while the provider keeps reporting it, and becomes stale when the feed
 * stops.
 */
export function touchCanonicalEventStatusObservation(
  id: string,
  db: DatabaseSync = getDb(),
  now: Date = new Date(),
  statusDetail: string | null = null,
): boolean {
  const result = db.prepare(`
    UPDATE canonical_event
       SET status_updated_at = ?,
           status_detail = ?,
           updated_at = ?
     WHERE id = ?
       AND status_updated_at IS NOT NULL
  `).run(now.toISOString(), statusDetail, now.toISOString(), id);
  return Number(result.changes ?? 0) > 0;
}

/**
 * Idempotent ref upsert. The unique identity is
 * (provider, external_event_id, external_market_id-or-empty).
 */
export function upsertCanonicalEventRef(
  input: CanonicalEventRefInput,
  db: DatabaseSync = getDb(),
  now: Date = new Date(),
): CanonicalEventRefRecord {
  const value = validateCanonicalEventRefInput(input, now);
  if (!getCanonicalEvent(value.canonicalEventId, db)) {
    throw new Error(`Canonical event ${value.canonicalEventId} not found for ref`);
  }

  db.prepare(`
    INSERT INTO canonical_event_ref (
      canonical_event_id, provider, external_event_id, external_market_id, created_at
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET canonical_event_id = excluded.canonical_event_id
  `).run(
    value.canonicalEventId,
    value.provider,
    value.externalEventId,
    value.externalMarketId,
    value.createdAt,
  );

  const row = db.prepare(`
    SELECT canonical_event_id, provider, external_event_id, external_market_id, created_at
      FROM canonical_event_ref
     WHERE provider = ?
       AND external_event_id = ?
       AND COALESCE(external_market_id, '') = COALESCE(?, '')
  `).get(value.provider, value.externalEventId, value.externalMarketId) as
    | CanonicalEventRefRow
    | undefined;
  if (!row) throw new Error('Failed to store canonical event ref');
  return rowToRef(row);
}

export function getCanonicalEvent(
  id: string,
  db: DatabaseSync = getDb(),
): CanonicalEventRecord | null {
  const row = db.prepare('SELECT * FROM canonical_event WHERE id = ?')
    .get(id) as CanonicalEventRow | undefined;
  return row ? rowToEvent(row) : null;
}

export function findCanonicalEventByRef(
  provider: string,
  externalEventId: string,
  externalMarketId: string | null = null,
  db: DatabaseSync = getDb(),
): CanonicalEventRecord | null {
  const normalizedProvider = provider.trim().toLowerCase();
  const sql = externalMarketId === null
    ? `
      SELECT e.*
        FROM canonical_event_ref r
        JOIN canonical_event e ON e.id = r.canonical_event_id
       WHERE r.provider = ?
         AND r.external_event_id = ?
       ORDER BY (r.external_market_id IS NOT NULL), r.created_at ASC
       LIMIT 1
    `
    : `
      SELECT e.*
        FROM canonical_event_ref r
        JOIN canonical_event e ON e.id = r.canonical_event_id
       WHERE r.provider = ?
         AND r.external_event_id = ?
         AND r.external_market_id = ?
       LIMIT 1
    `;
  const params = externalMarketId === null
    ? [normalizedProvider, externalEventId]
    : [normalizedProvider, externalEventId, externalMarketId];
  const row = db.prepare(sql).get(...params) as CanonicalEventRow | undefined;
  return row ? rowToEvent(row) : null;
}

export function listCanonicalEvents(
  db: DatabaseSync = getDb(),
  limit = 5000,
): CanonicalEventRecord[] {
  const rows = db.prepare(`
    SELECT * FROM canonical_event
     ORDER BY (scheduled_start_at IS NULL), scheduled_start_at ASC, id ASC
     LIMIT ?
  `).all(limit) as unknown as CanonicalEventRow[];
  return rows.map(rowToEvent);
}

export function listCanonicalEventRefs(
  db: DatabaseSync = getDb(),
  canonicalEventId?: string,
): CanonicalEventRefRecord[] {
  const rows = canonicalEventId
    ? db.prepare(`
        SELECT canonical_event_id, provider, external_event_id, external_market_id, created_at
          FROM canonical_event_ref
         WHERE canonical_event_id = ?
         ORDER BY provider ASC, external_event_id ASC, external_market_id ASC
      `).all(canonicalEventId)
    : db.prepare(`
        SELECT canonical_event_id, provider, external_event_id, external_market_id, created_at
          FROM canonical_event_ref
         ORDER BY canonical_event_id ASC, provider ASC, external_event_id ASC, external_market_id ASC
      `).all();
  return (rows as unknown as CanonicalEventRefRow[]).map(rowToRef);
}

export function getLatestStatusUpdate(
  db: DatabaseSync = getDb(),
): CanonicalStatusUpdate | null {
  const row = db.prepare(`
    SELECT id, status, status_source, status_updated_at, status_detail
      FROM canonical_event
     WHERE status_updated_at IS NOT NULL
     ORDER BY status_updated_at DESC, id ASC
     LIMIT 1
  `).get() as
    | {
        id: string;
        status: CanonicalEventRecord['status'];
        status_source: string | null;
        status_updated_at: string;
        status_detail: string | null;
      }
    | undefined;
  if (!row) return null;
  return {
    canonicalEventId: row.id,
    status: row.status,
    statusSource: row.status_source,
    statusUpdatedAt: row.status_updated_at,
    statusDetail: row.status_detail,
  };
}

/**
 * Phase-1 write path from the matcher's current events/quotes.
 *
 * New registry rows start as `scheduled` with no status source: matching a
 * fixture is not proof that it is running. A provider-status writer must call
 * `updateCanonicalEventStatus` before the status API can report it live.
 */
export function syncCanonicalRegistry(
  events: readonly CanonicalEvent[],
  quotes: readonly OddsQuote[],
  now: Date = new Date(),
  db: DatabaseSync = getDb(),
): { events: number; refs: number } {
  let eventCount = 0;
  let refCount = 0;
  const knownEventIds = new Set(events.map((event) => event.id));
  const seenRefs = new Set<string>();

  /*
   * This used to run every upsert in its own autocommit transaction. With the
   * live feed that is ~750 SQLite commits plus reads per second, and it was
   * sitting in the publication hot path before the engine result was emitted.
   * Batch the descriptive shell/ref sync into one transaction; it changes no
   * matching, status or quote semantics, only durability batching.
   */
  let inTransaction = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    for (const event of events) {
      upsertCanonicalEvent({
        id: event.id,
        sport: event.sport,
        kind: event.participants.length === 2 ? 'match' : 'unknown',
        title: event.titles[0] ?? event.id,
        league: event.league,
        scheduledStartAt: event.startTime,
        createdAt: event.createdAt,
        updatedAt: event.updatedAt,
      }, db, now);
      eventCount += 1;
    }

    for (const quote of quotes) {
      if (!quote.canonicalEventId || !knownEventIds.has(quote.canonicalEventId)) continue;
      for (const ref of canonicalRefsForPolymarketQuote(quote.raw, quote.canonicalEventId)) {
        const key = `${ref.provider}\u0000${ref.externalEventId}\u0000${ref.externalMarketId ?? ''}`;
        if (seenRefs.has(key)) continue;
        seenRefs.add(key);
        upsertCanonicalEventRef(ref, db, now);
        refCount += 1;
      }
    }

    db.exec('COMMIT');
    inTransaction = false;
  } catch (error) {
    if (inTransaction) db.exec('ROLLBACK');
    throw error;
  }

  return { events: eventCount, refs: refCount };
}
