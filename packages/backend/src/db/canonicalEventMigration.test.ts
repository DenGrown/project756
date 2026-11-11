import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from './index.js';

let db: DatabaseSync | null = null;

function freshDb(): DatabaseSync {
  db = new DatabaseSync(':memory:');
  return db;
}

afterEach(() => {
  db?.close();
  db = null;
});

describe('migration 7: canonical_event registry', () => {
  it('creates the registry and the optional events link', () => {
    const database = freshDb();
    const applied = runMigrations(database);
    expect(applied).toBeGreaterThanOrEqual(7);

    const tables = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ).all() as Array<{ name: string }>;
    const names = tables.map((row) => row.name);
    expect(names).toContain('canonical_event');
    expect(names).toContain('canonical_event_ref');

    const canonicalColumns = database.prepare('PRAGMA table_info(canonical_event)').all() as Array<{ name: string }>;
    expect(canonicalColumns.map((row) => row.name)).toEqual(expect.arrayContaining([
      'id', 'sport', 'kind', 'title', 'league', 'scheduled_start_at',
      'status', 'status_source', 'status_updated_at', 'status_detail',
      'created_at', 'updated_at',
    ]));

    const refColumns = database.prepare('PRAGMA table_info(canonical_event_ref)').all() as Array<{ name: string }>;
    expect(refColumns.map((row) => row.name)).toEqual(expect.arrayContaining([
      'canonical_event_id', 'provider', 'external_event_id',
      'external_market_id', 'created_at',
    ]));

    const eventColumns = database.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>;
    expect(eventColumns.map((row) => row.name)).toContain('canonical_event_id');

    const indexes = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name",
    ).all() as Array<{ name: string }>;
    const indexNames = indexes.map((row) => row.name);
    expect(indexNames).toEqual(expect.arrayContaining([
      'idx_canonical_event_status',
      'idx_canonical_event_start',
      'idx_canonical_event_ref_identity',
      'idx_events_canonical',
    ]));
  });

  it('is idempotent: a second run applies nothing', () => {
    const database = freshDb();
    const first = runMigrations(database);
    expect(first).toBeGreaterThanOrEqual(7);

    const second = runMigrations(database);
    expect(second).toBe(0);

    const versions = database.prepare(
      'SELECT version FROM schema_migrations ORDER BY version',
    ).all() as Array<{ version: number }>;
    const numbers = versions.map((row) => row.version);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(numbers).toEqual(expect.arrayContaining([7]));
  });

  it('enforces the declared status and kind values', () => {
    const database = freshDb();
    runMigrations(database);

    expect(() => database.prepare(`
      INSERT INTO canonical_event
        (id, sport, kind, title, league, scheduled_start_at, status,
         status_source, status_updated_at, status_detail, created_at, updated_at)
      VALUES ('e1', 'esports', 'match', 'A vs B', NULL, NULL, 'not-a-status',
              NULL, NULL, NULL, '2026-11-05T00:00:00.000Z', '2026-11-05T00:00:00.000Z')
    `).run()).toThrow();

    expect(() => database.prepare(`
      INSERT INTO canonical_event
        (id, sport, kind, title, league, scheduled_start_at, status,
         status_source, status_updated_at, status_detail, created_at, updated_at)
      VALUES ('e1', 'esports', 'not-a-kind', 'A vs B', NULL, NULL, 'scheduled',
              NULL, NULL, NULL, '2026-11-05T00:00:00.000Z', '2026-11-05T00:00:00.000Z')
    `).run()).toThrow();
  });
});
