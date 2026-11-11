import type { DatabaseSync } from 'node:sqlite';
import {
  InMemoryAliasRegistry,
  type AliasConflict,
  type AliasRef,
  type CanonicalAliasRegistry,
  type KeyBindResult,
  type MergeDecision,
  type RefBindResult,
  type StableEventState,
} from './canonicalAliases.js';

interface EventRow {
  id: string;
  stable_key: string;
  base_key: string;
  sport: string;
  game: string | null;
  participants_json: string;
  tournament: string | null;
  start_time: string | null;
  created_at: string;
  updated_at: string;
}

interface RefRow {
  canonical_event_id: string;
  source_id: string;
  external_event_id: string;
  created_at: string;
}

interface KeyRow {
  stable_key: string;
  canonical_event_id: string;
  created_at: string;
}

interface MergeRow {
  merged_id: string;
  survivor_id: string;
  reason: string;
  created_at: string;
}

function hasDurableSchema(db: DatabaseSync): boolean {
  try {
    const row = db.prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'stable_canonical_event'",
    ).get() as { present?: number } | undefined;
    return row?.present === 1;
  } catch {
    return false;
  }
}

function parseParticipants(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * Durable extension of the in-memory stable-id registry.
 *
 * The in-memory registry remains the hot lookup structure. Mutations are
 * buffered and flushed in one small transaction at the end of a shadow cycle;
 * a normal (flag-off) process never constructs this class.
 *
 * It uses only the new `stable_canonical_*` tables. It never writes to
 * `canonical_event`, `canonical_event_ref`, `event_aliases`, quotes,
 * opportunities or pinned details.
 */
export class DurableAliasRegistry implements CanonicalAliasRegistry {
  readonly inner: InMemoryAliasRegistry;
  readonly enabled: boolean;
  private readonly db: DatabaseSync;
  private readonly pendingEvents = new Map<string, StableEventState>();
  private readonly pendingRefs = new Map<string, AliasRef>();
  private readonly pendingKeys = new Map<string, string>();
  private readonly pendingMerges = new Map<string, MergeDecision>();
  private loading = false;

  constructor(db: DatabaseSync, inner: InMemoryAliasRegistry = new InMemoryAliasRegistry()) {
    this.db = db;
    this.inner = inner;
    this.enabled = hasDurableSchema(db);
    if (this.enabled) this.load();
  }

  resolveId(id: string): string {
    return this.inner.resolveId(id);
  }

  resolveRef(sourceId: string, externalEventId: string): string | null {
    return this.inner.resolveRef(sourceId, externalEventId);
  }

  findEventByKey(key: string): StableEventState | null {
    return this.inner.findEventByKey(key);
  }

  getEvent(id: string): StableEventState | null {
    return this.inner.getEvent(id);
  }

  allEvents(): StableEventState[] {
    return this.inner.allEvents();
  }

  activeEvents(): StableEventState[] {
    return this.inner.activeEvents();
  }

  conflicts(): AliasConflict[] {
    return this.inner.conflicts();
  }

  decisions(): MergeDecision[] {
    return this.inner.decisions();
  }

  refsFor(canonicalEventId: string): AliasRef[] {
    return this.inner.refsFor(canonicalEventId);
  }

  registerEvent(event: StableEventState): void {
    const existed = this.inner.getEvent(event.id) !== null;
    this.inner.registerEvent(event);
    if (!existed && this.enabled && !this.loading) {
      const stored = this.inner.getEvent(event.id);
      if (stored) {
        this.pendingEvents.set(stored.id, { ...stored, refs: [...stored.refs] });
        // InMemoryAliasRegistry registers the event's key as part of
        // registerEvent, so bindKey() later reports "existing". Queue the key
        // here or the durable table would lose it.
        const owner = this.inner.findEventByKey(stored.key);
        if (owner && this.inner.resolveId(owner.id) === this.inner.resolveId(stored.id)) {
          this.pendingKeys.set(stored.key, stored.id);
        }
      }
    }
  }

  bindRef(
    sourceId: string,
    externalEventId: string,
    canonicalEventId: string,
    at?: string,
  ): RefBindResult {
    const result = this.inner.bindRef(sourceId, externalEventId, canonicalEventId, at);
    if (result.status === 'bound' && this.enabled) {
      this.pendingRefs.set(`${sourceId}\u0000${externalEventId}`, { sourceId, externalEventId });
    }
    return result;
  }

  bindKey(key: string, canonicalEventId: string, at?: string): KeyBindResult {
    const result = this.inner.bindKey(key, canonicalEventId, at);
    if (result.status === 'bound' && this.enabled) {
      this.pendingKeys.set(key, result.canonicalEventId);
    }
    return result;
  }

  merge(
    survivorId: string,
    mergedId: string,
    reason: string,
    at?: string,
  ): MergeDecision | null {
    const decision = this.inner.merge(survivorId, mergedId, reason, at);
    if (decision && this.enabled) {
      this.pendingMerges.set(decision.mergedId, decision);
    }
    return decision;
  }

  /** Persist buffered mutations. A rollback/disabled registry is a no-op. */
  flush(): { events: number; refs: number; keys: number; merges: number } {
    const counts = {
      events: this.pendingEvents.size,
      refs: this.pendingRefs.size,
      keys: this.pendingKeys.size,
      merges: this.pendingMerges.size,
    };
    if (!this.enabled || (counts.events + counts.refs + counts.keys + counts.merges) === 0) {
      return counts;
    }

    let inTransaction = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      inTransaction = true;

      const eventStmt = this.db.prepare(`
        INSERT INTO stable_canonical_event (
          id, stable_key, base_key, sport, game, participants_json,
          tournament, start_time, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          stable_key = excluded.stable_key,
          base_key = excluded.base_key,
          sport = excluded.sport,
          game = excluded.game,
          participants_json = excluded.participants_json,
          tournament = excluded.tournament,
          start_time = excluded.start_time,
          updated_at = excluded.updated_at
      `);
      for (const event of this.pendingEvents.values()) {
        eventStmt.run(
          event.id,
          event.key,
          event.baseKey,
          event.sport,
          event.game,
          JSON.stringify(event.participants),
          event.tournament,
          event.startTime,
          event.createdAt,
          new Date().toISOString(),
        );
      }

      const refStmt = this.db.prepare(`
        INSERT INTO stable_canonical_ref (
          canonical_event_id, source_id, external_event_id, created_at
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(source_id, external_event_id) DO UPDATE SET
          canonical_event_id = excluded.canonical_event_id
      `);
      const now = new Date().toISOString();
      for (const ref of this.pendingRefs.values()) {
        const target = this.inner.resolveRef(ref.sourceId, ref.externalEventId);
        if (!target) continue;
        refStmt.run(target, ref.sourceId, ref.externalEventId, now);
      }

      const keyStmt = this.db.prepare(`
        INSERT INTO stable_canonical_key (stable_key, canonical_event_id, created_at)
        VALUES (?, ?, ?)
        ON CONFLICT(stable_key) DO UPDATE SET
          canonical_event_id = excluded.canonical_event_id
      `);
      for (const [key, target] of this.pendingKeys) {
        keyStmt.run(key, this.inner.resolveId(target), now);
      }

      const mergeStmt = this.db.prepare(`
        INSERT INTO stable_canonical_merge (merged_id, survivor_id, reason, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(merged_id) DO UPDATE SET
          survivor_id = excluded.survivor_id,
          reason = excluded.reason
      `);
      for (const decision of this.pendingMerges.values()) {
        mergeStmt.run(decision.mergedId, decision.survivorId, decision.reason, decision.at);
      }

      this.db.exec('COMMIT');
      inTransaction = false;
      this.pendingEvents.clear();
      this.pendingRefs.clear();
      this.pendingKeys.clear();
      this.pendingMerges.clear();
      return counts;
    } catch (error) {
      if (inTransaction) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Preserve the original error.
        }
      }
      throw error;
    }
  }

  private load(): void {
    this.loading = true;
    try {
      this.loadRows();
    } finally {
      this.loading = false;
    }
  }

  private loadRows(): void {
    const events = this.db.prepare(
      `SELECT id, stable_key, base_key, sport, game, participants_json,
              tournament, start_time, created_at, updated_at
         FROM stable_canonical_event
        ORDER BY created_at ASC, id ASC`,
    ).all() as unknown as EventRow[];
    for (const row of events) {
      this.inner.registerEvent({
        id: row.id,
        key: row.stable_key,
        baseKey: row.base_key,
        sport: row.sport,
        game: row.game,
        participants: parseParticipants(row.participants_json),
        tournament: row.tournament,
        startTime: row.start_time,
        createdAt: row.created_at,
        mergedInto: null,
        refs: [],
      });
    }

    const keys = this.db.prepare(
      'SELECT stable_key, canonical_event_id, created_at FROM stable_canonical_key ORDER BY created_at ASC',
    ).all() as unknown as KeyRow[];
    for (const row of keys) {
      this.inner.bindKey(row.stable_key, row.canonical_event_id, row.created_at);
    }

    const refs = this.db.prepare(
      `SELECT canonical_event_id, source_id, external_event_id, created_at
         FROM stable_canonical_ref
        ORDER BY created_at ASC, source_id ASC, external_event_id ASC`,
    ).all() as unknown as RefRow[];
    for (const row of refs) {
      this.inner.bindRef(row.source_id, row.external_event_id, row.canonical_event_id, row.created_at);
    }

    const merges = this.db.prepare(
      `SELECT merged_id, survivor_id, reason, created_at
         FROM stable_canonical_merge
        ORDER BY created_at ASC, merged_id ASC`,
    ).all() as unknown as MergeRow[];
    for (const row of merges) {
      this.inner.merge(row.survivor_id, row.merged_id, row.reason, row.created_at);
    }
  }
}
