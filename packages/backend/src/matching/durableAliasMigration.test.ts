import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  applyDurableAliasPlan,
  buildDurableAliasPlan,
} from './durableAliasMigration.js';
import { dropDurableAliasSchema, ensureDurableAliasSchema } from '../db/durableAliasSchema.js';
import { DurableAliasRegistry } from './durableAliasRegistry.js';

function createLegacyDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE events (
      id TEXT PRIMARY KEY,
      sport TEXT NOT NULL,
      league TEXT,
      title TEXT NOT NULL,
      start_time TEXT,
      participants_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE event_aliases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      canonical_event_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      external_event_id TEXT NOT NULL,
      raw_title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (source_id, external_event_id)
    );
  `);
  const insert = db.prepare(`
    INSERT INTO events (id, sport, league, title, start_time, participants_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run(
    'evt-old-1', 'esports', 'CS2. BLAST Rivals', 'Alpha vs Beta',
    '2026-11-11T02:00:00.000Z', JSON.stringify(['Alpha', 'Beta']), '2026-11-10T10:00:00.000Z',
  );
  insert.run(
    'evt-old-2', 'esports', 'Counter-Strike. BLAST Rivals', 'Beta vs Alpha',
    '2026-11-11T02:03:00.000Z', JSON.stringify(['Beta', 'Alpha']), '2026-11-10T11:00:00.000Z',
  );
  insert.run(
    'evt-old-3', 'esports', 'Dota 2. DreamLeague', 'Gamma vs Delta',
    '2026-11-11T03:00:00.000Z', JSON.stringify(['Gamma', 'Delta']), '2026-11-10T12:00:00.000Z',
  );
  insert.run(
    'evt-old-bad', 'esports', 'CS2', 'A one-team title',
    '2026-11-11T04:00:00.000Z', JSON.stringify(['Only One']), '2026-11-10T13:00:00.000Z',
  );
  const alias = db.prepare(`
    INSERT INTO event_aliases (canonical_event_id, source_id, external_event_id, raw_title, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  alias.run('evt-old-1', 'riobet', 'ref-1', 'Alpha vs Beta', '2026-11-10T10:00:00.000Z');
  alias.run('evt-old-2', 'duel', 'ref-2', 'Beta vs Alpha', '2026-11-10T11:00:00.000Z');
  alias.run('evt-old-3', 'bcgame', 'ref-3', 'Gamma vs Delta', '2026-11-10T12:00:00.000Z');
  alias.run('evt-old-bad', 'kalshi', 'ref-bad', 'Only One', '2026-11-10T13:00:00.000Z');
  return db;
}

describe('durable alias migration planner', () => {
  it('collapses duplicate old ids, reports unresolved rows and keeps refs safe', () => {
    const db = createLegacyDb();
    try {
      const plan = buildDurableAliasPlan(db, { bucketMs: 60 * 60_000 });
      expect(plan.oldEvents).toBe(4);
      expect(plan.unresolvedOldEvents).toBe(1);
      expect(plan.unresolvedSamples[0]?.id).toBe('evt-old-bad');
      expect(plan.stableEvents).toBe(2);
      expect(plan.duplicateGroups).toBe(1);
      expect(plan.collapsedOldIds).toBe(1);
      expect(plan.refs).toBe(3);
      expect(plan.conflicts).toHaveLength(0);
      expect(plan.legacy).toHaveLength(3);
      expect(plan.events.find((event) => event.id === plan.legacy.find((x) => x.legacyId === 'evt-old-1')?.canonicalEventId)).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it('applies only new tables and reloads through the durable registry', () => {
    const db = createLegacyDb();
    try {
      const plan = buildDurableAliasPlan(db);
      const applied = applyDurableAliasPlan(db, plan);
      expect(applied.events).toBe(2);
      expect(applied.refs).toBe(3);
      expect(applied.legacy).toBe(3);

      const registry = new DurableAliasRegistry(db);
      expect(registry.resolveRef('riobet', 'ref-1')).toBe(registry.resolveRef('duel', 'ref-2'));
      expect(registry.resolveRef('bcgame', 'ref-3')).not.toBe(registry.resolveRef('riobet', 'ref-1'));

      applyDurableAliasPlan(db, plan);
      expect((db.prepare('SELECT COUNT(*) AS c FROM stable_canonical_event').get() as { c: number }).c).toBe(2);
    } finally {
      db.close();
    }
  });

  it('rolls the new registry back without touching legacy tables', () => {
    const db = createLegacyDb();
    try {
      ensureDurableAliasSchema(db);
      dropDurableAliasSchema(db);
      const names = (db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'stable_canonical_%'",
      ).all() as unknown as Array<{ name: string }>).map((row) => row.name);
      expect(names).toHaveLength(0);
      expect((db.prepare('SELECT COUNT(*) AS c FROM events').get() as { c: number }).c).toBe(4);
    } finally {
      db.close();
    }
  });
});
