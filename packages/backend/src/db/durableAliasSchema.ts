import type { DatabaseSync } from 'node:sqlite';

/**
 * Schema for the durable stable-canonical alias registry.
 *
 * This is deliberately separate from `canonical_event` / `canonical_event_ref`:
 * the existing registry is still the Phase-1 source of truth for current
 * public `evt-*` ids. The tables below are only read/written by the
 * `CANONICAL_ID_STABLE_DURABLE` shadow path and by the migration CLI.
 *
 * Dropping these tables is a complete rollback for the new registry; no
 * existing matcher, quote, opportunity, pin or status row is touched.
 */
export const DURABLE_ALIAS_SCHEMA_VERSION = 8;

export const DURABLE_ALIAS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS stable_canonical_event (
    id                TEXT PRIMARY KEY,
    stable_key        TEXT NOT NULL UNIQUE,
    base_key          TEXT NOT NULL,
    sport             TEXT NOT NULL,
    game              TEXT,
    participants_json TEXT NOT NULL,
    tournament        TEXT,
    start_time        TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_stable_canonical_event_base
    ON stable_canonical_event(base_key);
  CREATE INDEX IF NOT EXISTS idx_stable_canonical_event_start
    ON stable_canonical_event(start_time);

  CREATE TABLE IF NOT EXISTS stable_canonical_ref (
    canonical_event_id TEXT NOT NULL REFERENCES stable_canonical_event(id) ON DELETE CASCADE,
    source_id          TEXT NOT NULL,
    external_event_id  TEXT NOT NULL,
    created_at         TEXT NOT NULL,
    PRIMARY KEY (source_id, external_event_id)
  );
  CREATE INDEX IF NOT EXISTS idx_stable_canonical_ref_event
    ON stable_canonical_ref(canonical_event_id);

  CREATE TABLE IF NOT EXISTS stable_canonical_key (
    stable_key        TEXT PRIMARY KEY,
    canonical_event_id TEXT NOT NULL REFERENCES stable_canonical_event(id) ON DELETE CASCADE,
    created_at        TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_stable_canonical_key_event
    ON stable_canonical_key(canonical_event_id);

  CREATE TABLE IF NOT EXISTS stable_canonical_merge (
    merged_id       TEXT PRIMARY KEY,
    survivor_id     TEXT NOT NULL REFERENCES stable_canonical_event(id) ON DELETE CASCADE,
    reason          TEXT NOT NULL,
    created_at      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_stable_canonical_merge_survivor
    ON stable_canonical_merge(survivor_id);

  CREATE TABLE IF NOT EXISTS stable_canonical_legacy (
    legacy_id        TEXT PRIMARY KEY,
    canonical_event_id TEXT NOT NULL REFERENCES stable_canonical_event(id) ON DELETE CASCADE,
    created_at       TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_stable_canonical_legacy_event
    ON stable_canonical_legacy(canonical_event_id);
`;

export function ensureDurableAliasSchema(db: DatabaseSync): void {
  db.exec(DURABLE_ALIAS_SCHEMA_SQL);
}

/**
 * Drop only the new tables. Used by the migration CLI's explicit rollback.
 *
 * The schema_migrations row is also removed so a later normal backend start
 * can recreate the empty schema if the feature is ever used again. This never
 * touches the public canonical_event/ref/alias tables.
 */
export function dropDurableAliasSchema(db: DatabaseSync): void {
  db.exec(`
    DROP TABLE IF EXISTS stable_canonical_legacy;
    DROP TABLE IF EXISTS stable_canonical_merge;
    DROP TABLE IF EXISTS stable_canonical_key;
    DROP TABLE IF EXISTS stable_canonical_ref;
    DROP TABLE IF EXISTS stable_canonical_event;
  `);
  try {
    db.prepare('DELETE FROM schema_migrations WHERE version = ?')
      .run(DURABLE_ALIAS_SCHEMA_VERSION);
  } catch {
    // schema_migrations may not exist on a standalone copy.
  }
}
