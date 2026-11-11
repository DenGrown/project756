import { stableFixtureId } from './stableFixture.js';

/**
 * In-memory alias/survivor registry for the stable canonical id prototype.
 *
 * Two identities are tracked separately:
 *
 *  - source refs: `source + externalEventId -> canonical id`;
 *  - stable keys: `fixture key -> canonical id`.
 *
 * A ref is never silently re-pointed. `bindRef` reports a conflict instead, so
 * a caller can record it and require an explicit `merge` decision. A merge
 * never deletes the old id: it becomes an alias of the survivor, and every
 * lookup follows the alias chain. That is what lets pinned cards, history and
 * Polymarket status survive a merge without rewriting production tables.
 */

export type RefBindStatus = 'bound' | 'existing' | 'conflict';
export type KeyBindStatus = 'bound' | 'existing' | 'conflict';

export interface AliasConflict {
  at: string;
  sourceId: string;
  externalEventId: string;
  existingCanonicalEventId: string;
  attemptedCanonicalEventId: string;
  reason: string;
}

export interface AliasRef {
  sourceId: string;
  externalEventId: string;
}

export interface StableEventState {
  id: string;
  key: string;
  baseKey: string;
  sport: string;
  game: string | null;
  participants: string[];
  tournament: string | null;
  startTime: string | null;
  createdAt: string;
  /** Non-null once this event lost a merge. Lookups always follow it. */
  mergedInto: string | null;
  refs: AliasRef[];
}

export interface MergeDecision {
  at: string;
  survivorId: string;
  mergedId: string;
  reason: string;
}

export interface RefBindResult {
  status: RefBindStatus;
  canonicalEventId: string;
  conflict?: AliasConflict;
}

export interface KeyBindResult {
  status: KeyBindStatus;
  canonicalEventId: string;
  conflict?: AliasConflict;
}

export interface CanonicalAliasRegistry {
  resolveId(id: string): string;
  resolveRef(sourceId: string, externalEventId: string): string | null;
  bindRef(
    sourceId: string,
    externalEventId: string,
    canonicalEventId: string,
    at?: string,
  ): RefBindResult;
  bindKey(key: string, canonicalEventId: string, at?: string): KeyBindResult;
  findEventByKey(key: string): StableEventState | null;
  registerEvent(event: StableEventState): void;
  merge(survivorId: string, mergedId: string, reason: string, at?: string): MergeDecision | null;
  getEvent(id: string): StableEventState | null;
  allEvents(): StableEventState[];
  activeEvents(): StableEventState[];
  conflicts(): AliasConflict[];
  decisions(): MergeDecision[];
  refsFor(canonicalEventId: string): AliasRef[];
}

export interface AliasRegistrySnapshot {
  events: StableEventState[];
  refs: Array<[string, string]>;
  keys: Array<[string, string]>;
  merges: Array<[string, string]>;
  decisions: MergeDecision[];
  conflicts: AliasConflict[];
}

function refKey(sourceId: string, externalEventId: string): string {
  return `${sourceId}\u0000${externalEventId}`;
}

function nowIso(at?: string): string {
  return at ?? new Date().toISOString();
}

export class InMemoryAliasRegistry implements CanonicalAliasRegistry {
  private readonly events = new Map<string, StableEventState>();
  private readonly refs = new Map<string, string>();
  private readonly keys = new Map<string, string>();
  private readonly aliases = new Map<string, string>();
  private readonly mergeDecisions: MergeDecision[] = [];
  private readonly conflictLog: AliasConflict[] = [];

  resolveId(id: string): string {
    let current = id;
    const seen = new Set<string>();
    while (true) {
      const next = this.aliases.get(current);
      if (!next) return current;
      if (seen.has(next)) {
        throw new Error(`Alias cycle detected at ${next}`);
      }
      seen.add(current);
      current = next;
    }
  }

  resolveRef(sourceId: string, externalEventId: string): string | null {
    const target = this.refs.get(refKey(sourceId, externalEventId));
    return target ? this.resolveId(target) : null;
  }

  bindRef(
    sourceId: string,
    externalEventId: string,
    canonicalEventId: string,
    at?: string,
  ): RefBindResult {
    const key = refKey(sourceId, externalEventId);
    const target = this.resolveId(canonicalEventId);
    const existing = this.refs.get(key);
    if (existing !== undefined) {
      const resolved = this.resolveId(existing);
      if (resolved === target) {
        return { status: 'existing', canonicalEventId: resolved };
      }
      const conflict: AliasConflict = {
        at: nowIso(at),
        sourceId,
        externalEventId,
        existingCanonicalEventId: resolved,
        attemptedCanonicalEventId: target,
        reason: 'source ref is already bound to another canonical id',
      };
      this.conflictLog.push(conflict);
      return { status: 'conflict', canonicalEventId: resolved, conflict };
    }

    this.refs.set(key, target);
    this.addRefToEvent(target, { sourceId, externalEventId });
    return { status: 'bound', canonicalEventId: target };
  }

  bindKey(key: string, canonicalEventId: string, at?: string): KeyBindResult {
    const target = this.resolveId(canonicalEventId);
    const existing = this.keys.get(key);
    if (existing !== undefined) {
      const resolved = this.resolveId(existing);
      if (resolved === target) {
        return { status: 'existing', canonicalEventId: resolved };
      }
      const conflict: AliasConflict = {
        at: nowIso(at),
        sourceId: 'stable-key',
        externalEventId: key,
        existingCanonicalEventId: resolved,
        attemptedCanonicalEventId: target,
        reason: 'stable fixture key is already bound to another canonical id',
      };
      this.conflictLog.push(conflict);
      return { status: 'conflict', canonicalEventId: resolved, conflict };
    }
    this.keys.set(key, target);
    return { status: 'bound', canonicalEventId: target };
  }

  findEventByKey(key: string): StableEventState | null {
    const owner = this.keys.get(key);
    if (owner !== undefined) {
      const id = this.resolveId(owner);
      return this.events.get(id) ?? null;
    }
    // Fall back to the descriptive key stored on a registered event.
    for (const event of this.events.values()) {
      if (this.resolveId(event.id) !== event.id) continue;
      if (event.key === key) return event;
    }
    return null;
  }

  registerEvent(event: StableEventState): void {
    const id = this.resolveId(event.id);
    if (id !== event.id) {
      // The requested id already lost a merge; keep the survivor intact.
      return;
    }
    const existing = this.events.get(id);
    if (existing) {
      // Descriptive refresh only; do not resurrect a merged event's own state.
      if (existing.mergedInto === null) {
        existing.sport = event.sport || existing.sport;
        existing.game = event.game ?? existing.game;
        existing.participants = event.participants.length > 0
          ? event.participants
          : existing.participants;
        existing.tournament = event.tournament ?? existing.tournament;
        existing.startTime = event.startTime ?? existing.startTime;
      }
    } else {
      this.events.set(id, { ...event, id, mergedInto: null, refs: [...event.refs] });
    }
    if (!this.keys.has(event.key)) this.keys.set(event.key, id);
  }

  merge(survivorId: string, mergedId: string, reason: string, at?: string): MergeDecision | null {
    const survivor = this.resolveId(survivorId);
    const merged = this.resolveId(mergedId);
    if (survivor === merged) return null;

    const survivorState = this.events.get(survivor);
    const mergedState = this.events.get(merged);
    if (mergedState) mergedState.mergedInto = survivor;
    if (survivorState && mergedState) {
      // Descriptive metadata moves to the survivor, but the old state remains
      // addressable through the alias chain for audit/history.
      survivorState.refs = [...new Set([
        ...survivorState.refs.map((ref) => refKey(ref.sourceId, ref.externalEventId)),
        ...mergedState.refs.map((ref) => refKey(ref.sourceId, ref.externalEventId)),
      ])].map((key) => {
        const [sourceId, externalEventId] = key.split('\u0000');
        return { sourceId: sourceId!, externalEventId: externalEventId! };
      });
    }
    this.aliases.set(merged, survivor);
    const decision: MergeDecision = {
      at: nowIso(at),
      survivorId: survivor,
      mergedId: merged,
      reason,
    };
    this.mergeDecisions.push(decision);
    return decision;
  }

  getEvent(id: string): StableEventState | null {
    return this.events.get(this.resolveId(id)) ?? null;
  }

  allEvents(): StableEventState[] {
    return [...this.events.values()];
  }

  activeEvents(): StableEventState[] {
    return [...this.events.values()].filter((event) => event.mergedInto === null);
  }

  conflicts(): AliasConflict[] {
    return [...this.conflictLog];
  }

  decisions(): MergeDecision[] {
    return [...this.mergeDecisions];
  }

  refsFor(canonicalEventId: string): AliasRef[] {
    const id = this.resolveId(canonicalEventId);
    return this.events.get(id)?.refs ?? [];
  }

  private addRefToEvent(id: string, ref: AliasRef): void {
    const event = this.events.get(id);
    if (!event) return;
    const exists = event.refs.some(
      (entry) => entry.sourceId === ref.sourceId && entry.externalEventId === ref.externalEventId,
    );
    if (!exists) event.refs.push(ref);
  }

  snapshot(): AliasRegistrySnapshot {
    return {
      events: this.allEvents().map((event) => ({
        ...event,
        participants: [...event.participants],
        refs: event.refs.map((ref) => ({ ...ref })),
      })),
      refs: [...this.refs.entries()],
      keys: [...this.keys.entries()],
      merges: [...this.aliases.entries()],
      decisions: this.decisions(),
      conflicts: this.conflicts(),
    };
  }
}

export interface SurvivorCandidate {
  id: string;
  hasProviderRef: boolean;
  refCount: number;
  createdAt: string;
}

/**
 * Deterministic survivor policy for a *confirmed* merge, used by the future
 * migration. It never runs implicitly inside matching: a merge is always an
 * explicit call with an operator/migration decision.
 *
 * Priority:
 *   1. a live provider ref/status (pinned cards and status stay correct);
 *   2. more refs / attached history;
 *   3. the older stable id;
 *   4. lexicographic id as the final tie-break.
 */
export function selectCanonicalSurvivor(
  candidates: readonly SurvivorCandidate[],
): SurvivorCandidate | null {
  if (candidates.length === 0) return null;
  return [...candidates].sort((a, b) => {
    if (a.hasProviderRef !== b.hasProviderRef) return a.hasProviderRef ? -1 : 1;
    if (a.refCount !== b.refCount) return b.refCount - a.refCount;
    const at = a.createdAt.localeCompare(b.createdAt);
    if (at !== 0) return at;
    return a.id.localeCompare(b.id);
  })[0] ?? null;
}

/** Convenience for a migration dry-run: resolve every old id through aliases. */
export function resolveAliasMap(
  ids: readonly string[],
  registry: CanonicalAliasRegistry,
): Map<string, string> {
  const result = new Map<string, string>();
  for (const id of ids) result.set(id, registry.resolveId(id));
  return result;
}

/** Build a stable id without importing the matcher (kept for callers/tests). */
export function stableFixtureIdFor(key: string): string {
  return stableFixtureId(key);
}
