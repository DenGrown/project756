import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { ensureDurableAliasSchema } from '../db/durableAliasSchema.js';
import { DurableAliasRegistry } from './durableAliasRegistry.js';
import type { StableEventState } from './canonicalAliases.js';

function event(id: string, key: string, refs: Array<{ sourceId: string; externalEventId: string }> = []): StableEventState {
  return {
    id,
    key,
    baseKey: key.split('|tournament=')[0]!,
    sport: 'esports',
    game: 'cs2',
    participants: ['Alpha', 'Beta'],
    tournament: 'blast rivals',
    startTime: '2026-11-11T02:00:00.000Z',
    createdAt: '2026-11-10T12:00:00.000Z',
    mergedInto: null,
    refs,
  };
}

describe('durable alias registry', () => {
  it('persists refs, keys and events and reloads them after a restart', () => {
    const db = new DatabaseSync(':memory:');
    try {
      ensureDurableAliasSchema(db);
      const first = new DurableAliasRegistry(db);
      const a = event('evt2-a', 'fixture|...|tournament=blast rivals');
      first.registerEvent(a);
      // registerEvent already registers the event's key, so this is existing;
      // the key must still be queued for durable persistence.
      expect(first.bindKey(a.key, a.id).status).toBe('existing');
      expect(first.bindRef('riobet', 'riobet-ref', a.id).status).toBe('bound');
      expect(first.flush()).toMatchObject({ events: 1, refs: 1, keys: 1 });

      const second = new DurableAliasRegistry(db);
      expect(second.enabled).toBe(true);
      expect(second.resolveRef('riobet', 'riobet-ref')).toBe('evt2-a');
      expect(second.findEventByKey(a.key)?.id).toBe('evt2-a');
    } finally {
      db.close();
    }
  });

  it('persists an explicit merge and resolves the old alias to the survivor', () => {
    const db = new DatabaseSync(':memory:');
    try {
      ensureDurableAliasSchema(db);
      const first = new DurableAliasRegistry(db);
      const a = event('evt2-a', 'fixture|...|tournament=a');
      const b = event('evt2-b', 'fixture|...|tournament=b');
      first.registerEvent(a);
      first.registerEvent(b);
      first.bindRef('riobet', 'ref-a', a.id);
      first.bindRef('duel', 'ref-b', b.id);
      first.flush();
      first.merge('evt2-a', 'evt2-b', 'operator confirmed duplicate');
      first.flush();

      const second = new DurableAliasRegistry(db);
      expect(second.resolveId('evt2-b')).toBe('evt2-a');
      expect(second.resolveRef('duel', 'ref-b')).toBe('evt2-a');
      expect(second.decisions()).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
