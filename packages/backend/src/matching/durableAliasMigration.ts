import type { DatabaseSync } from 'node:sqlite';
import { splitParticipants } from '../normalization/normalize.js';
import { canonicalSport, inferEsportsGame } from '../normalization/sports.js';
import { ensureDurableAliasSchema } from '../db/durableAliasSchema.js';
import {
  stableFixtureId,
  stableFixtureKey,
  normalizeTournament,
} from './stableFixture.js';

/**
 * Read-only planner for the durable stable-id alias registry.
 *
 * It maps the current legacy registry (`canonical_event`, `canonical_event_ref`,
 * `event_aliases`, matcher `events`) into proposed `evt2-*` identities:
 *
 *   legacy evt-* -> stable evt2-*
 *   source ref  -> stable evt2-*
 *   stable key  -> stable evt2-*
 *
 * The default CLI command only produces a report. `--apply` persists the same
 * plan into the new `stable_canonical_*` tables; it does not touch any legacy
 * table.
 */

export interface LegacyRef {
  sourceId: string;
  externalEventId: string;
}

export interface LegacyEvent {
  id: string;
  sport: string;
  title: string;
  league: string | null;
  startTime: string | null;
  participants: string[];
  createdAt: string;
  refs: Map<string, LegacyRef>;
}

export interface DurableEventProposal {
  id: string;
  stableKey: string;
  baseKey: string;
  sport: string;
  game: string | null;
  participants: string[];
  tournament: string | null;
  startTime: string | null;
  createdAt: string;
}

export interface DurableRefProposal extends LegacyRef {
  canonicalEventId: string;
}

export interface DurableKeyProposal {
  key: string;
  canonicalEventId: string;
}

export interface DurableLegacyProposal {
  legacyId: string;
  canonicalEventId: string;
}

export interface DurableAliasConflict {
  kind: 'ref' | 'key' | 'legacy';
  alias: string;
  existingCanonicalEventId: string;
  attemptedCanonicalEventId: string;
  reason: string;
}

export interface DurableAliasPlan {
  generatedAt: string;
  bucketMs: number;
  oldEvents: number;
  eligibleOldEvents: number;
  stableEvents: number;
  duplicateGroups: number;
  collapsedOldIds: number;
  refs: number;
  refsConflicted: number;
  untimedOldEvents: number;
  unresolvedOldEvents: number;
  events: DurableEventProposal[];
  keys: DurableKeyProposal[];
  refsProposed: DurableRefProposal[];
  legacy: DurableLegacyProposal[];
  conflicts: DurableAliasConflict[];
  duplicateSamples: Array<{
    stableId: string;
    stableKey: string;
    title: string;
    oldIds: string[];
    sources: string[];
  }>;
  unresolvedSamples: Array<{ id: string; title: string; reason: string }>;
}

interface EventRow {
  id: string;
  sport: string;
  title: string;
  league: string | null;
  start_time: string | null;
  participants_json: string;
  created_at: string;
}

interface CanonicalRow {
  id: string;
  sport: string;
  title: string;
  league: string | null;
  scheduled_start_at: string | null;
  created_at: string;
}

interface AliasRow {
  canonical_event_id: string;
  source_id: string;
  external_event_id: string;
}

interface RefRow {
  canonical_event_id: string;
  provider: string;
  external_event_id: string;
}

interface DurableKeyRow {
  stable_key: string;
  canonical_event_id: string;
}

interface DurableLegacyRow {
  legacy_id: string;
  canonical_event_id: string;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  try {
    return Boolean(db.prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(name));
  } catch {
    return false;
  }
}

function asIso(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function parseParticipants(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(String).filter((name) => name.trim() !== '');
  } catch {
    return [];
  }
}

function addRef(event: LegacyEvent, sourceId: string, externalEventId: string): void {
  const source = sourceId.trim();
  const external = externalEventId.trim();
  if (!source || !external) return;
  event.refs.set(`${source}\u0000${external}`, { sourceId: source, externalEventId: external });
}

function createEvent(id: string, title: string, sport: string): LegacyEvent {
  return {
    id,
    sport,
    title,
    league: null,
    startTime: null,
    participants: [],
    createdAt: new Date(0).toISOString(),
    refs: new Map(),
  };
}

function readLegacyEvents(db: DatabaseSync): Map<string, LegacyEvent> {
  const result = new Map<string, LegacyEvent>();

  if (tableExists(db, 'events')) {
    const rows = db.prepare(
      `SELECT id, sport, title, league, start_time, participants_json, created_at
         FROM events`,
    ).all() as unknown as EventRow[];
    for (const row of rows) {
      const event = result.get(row.id) ?? createEvent(row.id, row.title, row.sport);
      event.sport = row.sport || event.sport;
      event.title = row.title || event.title;
      event.league = row.league ?? event.league;
      event.startTime = asIso(row.start_time) ?? event.startTime;
      const participants = parseParticipants(row.participants_json);
      if (participants.length === 2) event.participants = participants;
      event.createdAt = asIso(row.created_at) ?? event.createdAt;
      result.set(event.id, event);
    }
  }

  if (tableExists(db, 'canonical_event')) {
    const rows = db.prepare(
      `SELECT id, sport, title, league, scheduled_start_at, created_at
         FROM canonical_event`,
    ).all() as unknown as CanonicalRow[];
    for (const row of rows) {
      const event = result.get(row.id) ?? createEvent(row.id, row.title, row.sport);
      event.sport = row.sport || event.sport;
      event.title = row.title || event.title;
      event.league = row.league ?? event.league;
      event.startTime = asIso(row.scheduled_start_at) ?? event.startTime;
      event.createdAt = asIso(row.created_at) ?? event.createdAt;
      if (event.participants.length !== 2) event.participants = splitParticipants(row.title);
      result.set(event.id, event);
    }
  }

  if (tableExists(db, 'event_aliases')) {
    const rows = db.prepare(
      `SELECT canonical_event_id, source_id, external_event_id
         FROM event_aliases`,
    ).all() as unknown as AliasRow[];
    for (const row of rows) {
      const event = result.get(row.canonical_event_id);
      if (event) addRef(event, row.source_id, row.external_event_id);
    }
  }

  if (tableExists(db, 'canonical_event_ref')) {
    const rows = db.prepare(
      `SELECT canonical_event_id, provider, external_event_id
         FROM canonical_event_ref`,
    ).all() as unknown as RefRow[];
    for (const row of rows) {
      const event = result.get(row.canonical_event_id);
      if (event) addRef(event, row.provider, row.external_event_id);
    }
  }

  return result;
}

function existingDurableKeys(db: DatabaseSync): Map<string, string> {
  const result = new Map<string, string>();
  if (!tableExists(db, 'stable_canonical_key')) return result;
  const rows = db.prepare(
    'SELECT stable_key, canonical_event_id FROM stable_canonical_key',
  ).all() as unknown as DurableKeyRow[];
  for (const row of rows) result.set(row.stable_key, row.canonical_event_id);
  return result;
}

function existingLegacyAliases(db: DatabaseSync): Map<string, string> {
  const result = new Map<string, string>();
  if (!tableExists(db, 'stable_canonical_legacy')) return result;
  const rows = db.prepare(
    'SELECT legacy_id, canonical_event_id FROM stable_canonical_legacy',
  ).all() as unknown as DurableLegacyRow[];
  for (const row of rows) result.set(row.legacy_id, row.canonical_event_id);
  return result;
}

function representative(events: readonly LegacyEvent[]): LegacyEvent {
  return [...events].sort((a, b) => {
    const start = (a.startTime ? Date.parse(a.startTime) : Number.POSITIVE_INFINITY)
      - (b.startTime ? Date.parse(b.startTime) : Number.POSITIVE_INFINITY);
    if (start !== 0) return start;
    const aLength = a.participants.join(' ').length + (a.league?.length ?? 0);
    const bLength = b.participants.join(' ').length + (b.league?.length ?? 0);
    return bLength - aLength || a.id.localeCompare(b.id);
  })[0]!;
}

export function buildDurableAliasPlan(
  db: DatabaseSync,
  options: { bucketMs?: number; now?: Date } = {},
): DurableAliasPlan {
  const bucketMs = Number.isFinite(options.bucketMs) && (options.bucketMs ?? 0) > 0
    ? options.bucketMs!
    : 60 * 60_000;
  const now = options.now ?? new Date();
  const legacy = readLegacyEvents(db);
  const existingKeys = existingDurableKeys(db);
  const existingLegacy = existingLegacyAliases(db);
  const groups = new Map<string, {
    keyInfo: ReturnType<typeof stableFixtureKey>;
    events: LegacyEvent[];
  }>();
  const unresolvedSamples: DurableAliasPlan['unresolvedSamples'] = [];
  let untimedOldEvents = 0;
  let unresolvedOldEvents = 0;

  for (const event of legacy.values()) {
    const participants = event.participants.length === 2
      ? event.participants
      : splitParticipants(event.title);
    if (participants.length !== 2) {
      unresolvedOldEvents += 1;
      if (unresolvedSamples.length < 12) {
        unresolvedSamples.push({ id: event.id, title: event.title, reason: 'not a two-team fixture' });
      }
      continue;
    }
    if (!event.startTime) untimedOldEvents += 1;
    const sport = canonicalSport(event.sport) ?? (event.sport || 'unknown').toLowerCase();
    const game = inferEsportsGame(event.league, event.title, participants.join(' '));
    const tournament = normalizeTournament(event.league);
    const keyInfo = stableFixtureKey({
      sourceId: 'legacy',
      externalEventId: event.id,
      sport,
      game,
      participants,
      startTime: event.startTime,
      tournament,
    }, bucketMs);
    const group = groups.get(keyInfo.key) ?? { keyInfo, events: [] };
    group.events.push({ ...event, participants });
    groups.set(keyInfo.key, group);
  }

  const events: DurableEventProposal[] = [];
  const keys: DurableKeyProposal[] = [];
  const legacyProposals: DurableLegacyProposal[] = [];
  const refTargets = new Map<string, { ref: LegacyRef; canonicalEventId: string }>();
  const refConflicts = new Set<string>();
  const conflicts: DurableAliasConflict[] = [];
  const duplicateSamples: DurableAliasPlan['duplicateSamples'] = [];
  let duplicateGroups = 0;
  let collapsedOldIds = 0;

  for (const [stableKey, group] of groups) {
    const stableId = existingKeys.get(stableKey) ?? stableFixtureId(stableKey);
    const lead = representative(group.events);
    const participants = group.events
      .map((event) => event.participants)
      .sort((a, b) => b.join(' ').length - a.join(' ').length)[0] ?? lead.participants;
    const startTime = group.events
      .map((event) => event.startTime)
      .filter((value): value is string => Boolean(value))
      .sort()[0] ?? null;
    const createdAt = group.events
      .map((event) => event.createdAt)
      .filter((value) => Number.isFinite(Date.parse(value)))
      .sort()[0] ?? now.toISOString();
    events.push({
      id: stableId,
      stableKey,
      baseKey: group.keyInfo.baseKey,
      sport: lead.sport,
      game: group.keyInfo.game,
      participants,
      tournament: group.keyInfo.tournament,
      startTime,
      createdAt,
    });
    keys.push({ key: stableKey, canonicalEventId: stableId });

    for (const event of group.events) {
      const previous = existingLegacy.get(event.id);
      if (previous && previous !== stableId) {
        conflicts.push({
          kind: 'legacy',
          alias: event.id,
          existingCanonicalEventId: previous,
          attemptedCanonicalEventId: stableId,
          reason: 'legacy id is already bound to another stable id',
        });
      } else {
        legacyProposals.push({ legacyId: event.id, canonicalEventId: stableId });
      }
      for (const ref of event.refs.values()) {
        const refKey = `${ref.sourceId}\u0000${ref.externalEventId}`;
        const existing = refTargets.get(refKey);
        if (existing && existing.canonicalEventId !== stableId) {
          refConflicts.add(refKey);
          conflicts.push({
            kind: 'ref',
            alias: refKey,
            existingCanonicalEventId: existing.canonicalEventId,
            attemptedCanonicalEventId: stableId,
            reason: 'source ref appears in two stable fixture keys',
          });
          continue;
        }
        refTargets.set(refKey, { ref, canonicalEventId: stableId });
      }
    }

    if (group.events.length > 1) {
      duplicateGroups += 1;
      collapsedOldIds += group.events.length - 1;
      if (duplicateSamples.length < 12) {
        duplicateSamples.push({
          stableId,
          stableKey,
          title: participants.join(' vs '),
          oldIds: group.events.map((event) => event.id).sort(),
          sources: [...new Set(group.events.flatMap((event) =>
            [...event.refs.values()].map((ref) => ref.sourceId)))].sort(),
        });
      }
    }
  }

  // A conflicting ref must be excluded completely. Keeping the first target
  // would silently bind it to one of two contesting fixtures.
  const refsProposed: DurableRefProposal[] = [...refTargets.entries()]
    .filter(([refKey]) => !refConflicts.has(refKey))
    .map(([, { ref, canonicalEventId }]) => ({ ...ref, canonicalEventId }))
    .sort((a, b) => a.sourceId.localeCompare(b.sourceId)
      || a.externalEventId.localeCompare(b.externalEventId));

  return {
    generatedAt: now.toISOString(),
    bucketMs,
    oldEvents: legacy.size,
    eligibleOldEvents: [...groups.values()].reduce((sum, group) => sum + group.events.length, 0),
    stableEvents: groups.size,
    duplicateGroups,
    collapsedOldIds,
    refs: refsProposed.length,
    refsConflicted: refConflicts.size,
    untimedOldEvents,
    unresolvedOldEvents,
    events: events.sort((a, b) => a.id.localeCompare(b.id)),
    keys: keys.sort((a, b) => a.key.localeCompare(b.key)),
    refsProposed,
    legacy: legacyProposals.sort((a, b) => a.legacyId.localeCompare(b.legacyId)),
    conflicts,
    duplicateSamples,
    unresolvedSamples,
  };
}

/** Persist a reviewed plan into the new tables. No legacy table is modified. */
export function applyDurableAliasPlan(
  db: DatabaseSync,
  plan: DurableAliasPlan,
): { events: number; keys: number; refs: number; legacy: number } {
  ensureDurableAliasSchema(db);
  let events = 0;
  let keys = 0;
  let refs = 0;
  let legacy = 0;
  let inTransaction = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;

    const eventStmt = db.prepare(`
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
    for (const event of plan.events) {
      eventStmt.run(
        event.id,
        event.stableKey,
        event.baseKey,
        event.sport,
        event.game,
        JSON.stringify(event.participants),
        event.tournament,
        event.startTime,
        event.createdAt,
        plan.generatedAt,
      );
      events += 1;
    }

    const keyStmt = db.prepare(`
      INSERT INTO stable_canonical_key (stable_key, canonical_event_id, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(stable_key) DO UPDATE SET
        canonical_event_id = excluded.canonical_event_id
    `);
    for (const key of plan.keys) {
      keyStmt.run(key.key, key.canonicalEventId, plan.generatedAt);
      keys += 1;
    }

    const refStmt = db.prepare(`
      INSERT INTO stable_canonical_ref (
        canonical_event_id, source_id, external_event_id, created_at
      ) VALUES (?, ?, ?, ?)
      ON CONFLICT(source_id, external_event_id) DO UPDATE SET
        canonical_event_id = excluded.canonical_event_id
    `);
    for (const ref of plan.refsProposed) {
      refStmt.run(ref.canonicalEventId, ref.sourceId, ref.externalEventId, plan.generatedAt);
      refs += 1;
    }

    const legacyStmt = db.prepare(`
      INSERT INTO stable_canonical_legacy (legacy_id, canonical_event_id, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(legacy_id) DO UPDATE SET
        canonical_event_id = excluded.canonical_event_id
    `);
    for (const alias of plan.legacy) {
      legacyStmt.run(alias.legacyId, alias.canonicalEventId, plan.generatedAt);
      legacy += 1;
    }

    db.exec('COMMIT');
    inTransaction = false;
    return { events, keys, refs, legacy };
  } catch (error) {
    if (inTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Keep the original error.
      }
    }
    throw error;
  }
}
