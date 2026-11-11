import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CanonicalEvent, OddsQuote } from '../domain/types.js';
import type { MatchResult } from './eventMatcher.js';
import { InMemoryAliasRegistry, type CanonicalAliasRegistry } from './canonicalAliases.js';
import { matchEventsStable, type StableMatchResult } from './stableEventMatcher.js';

/**
 * Read-only shadow comparison between the current matcher and the stable-id
 * prototype. It never assigns ids to the quotes it receives and never writes to
 * SQLite: the caller keeps using the current `MatchResult` for the engine/API.
 */

export interface StableShadowExample {
  stableEventId: string;
  oldEventIds: string[];
  title: string;
  sources: string[];
}

export interface StableShadowSummary {
  at: string;
  quotes: number;
  oldEvents: number;
  stableEvents: number;
  /** One old id <-> one stable id. */
  oneToOne: number;
  /** Several old duplicate ids collapsed into one stable id. */
  manyToOne: number;
  /** One old cluster split into several stable ids. */
  oneToMany: number;
  manyToMany: number;
  /** How many old ids are duplicates of a stable fixture (sum of extra ids). */
  duplicateOldIdsCollapsed: number;
  /** How many extra stable ids were produced from one old cluster. */
  extraStableIdsSplit: number;
  unresolvedQuotes: number;
  conflicts: number;
  untimedEvents: number;
  mergedUnknownTournament: number;
  ambiguousUnknownTournament: number;
  examples: StableShadowExample[];
  diagnostics: StableMatchResult['diagnostics'];
}

export interface StableShadowRun {
  result: StableMatchResult;
  summary: StableShadowSummary;
}

function eventById(events: readonly CanonicalEvent[]): Map<string, CanonicalEvent> {
  return new Map(events.map((event) => [event.id, event]));
}

/**
 * Compare assignments without relying on ids being equal. A quote is the join
 * between the two matchings; an old event that carries several stable ids is a
 * split, and a stable event that carries several old ids is a deduplication.
 */
export function summarizeStableShadow(
  oldMatching: MatchResult,
  stableMatching: StableMatchResult,
  quotes: readonly OddsQuote[],
  now: Date = new Date(),
): StableShadowSummary {
  const oldByNew = new Map<string, Set<string>>();
  const newByOld = new Map<string, Set<string>>();
  let unresolved = 0;

  for (const quote of quotes) {
    const oldId = oldMatching.assignment.get(quote.id);
    const newId = stableMatching.assignment.get(quote.id);
    if (!oldId || !newId) {
      unresolved += 1;
      continue;
    }
    const olds = oldByNew.get(newId) ?? new Set<string>();
    olds.add(oldId);
    oldByNew.set(newId, olds);

    const news = newByOld.get(oldId) ?? new Set<string>();
    news.add(newId);
    newByOld.set(oldId, news);
  }

  let oneToOne = 0;
  let manyToOne = 0;
  let oneToMany = 0;
  let manyToMany = 0;
  let duplicateOldIdsCollapsed = 0;
  let extraStableIdsSplit = 0;

  for (const oldIds of oldByNew.values()) {
    if (oldIds.size > 1) duplicateOldIdsCollapsed += oldIds.size - 1;
  }
  for (const newIds of newByOld.values()) {
    if (newIds.size > 1) extraStableIdsSplit += newIds.size - 1;
  }
  for (const [newId, oldIds] of oldByNew) {
    if (oldIds.size === 1) {
      const news = newByOld.get([...oldIds][0]!);
      if (news && news.size === 1) oneToOne += 1;
      else oneToMany += 1;
    } else {
      const onlyOld = [...oldIds][0]!;
      const news = newByOld.get(onlyOld);
      if (news && news.size === 1) manyToOne += 1;
      else manyToMany += 1;
    }
    // Silence the unused variable in strict builds while keeping the loop
    // shape explicit for future diagnostics.
    void newId;
  }

  const oldEvents = eventById(oldMatching.events);
  const examples: StableShadowExample[] = [];
  for (const [stableId, oldIds] of oldByNew) {
    if (oldIds.size < 2 || examples.length >= 8) continue;
    const oldExamples = [...oldIds]
      .map((id) => oldEvents.get(id))
      .filter((event): event is CanonicalEvent => Boolean(event));
    examples.push({
      stableEventId: stableId,
      oldEventIds: [...oldIds],
      title: oldExamples[0]?.titles[0] ?? oldExamples[0]?.participants.join(' vs ') ?? stableId,
      sources: [...new Set(oldExamples.flatMap((event) => event.externalRefs.map((ref) => ref.sourceId)))],
    });
  }

  return {
    at: now.toISOString(),
    quotes: quotes.length,
    oldEvents: oldMatching.events.length,
    stableEvents: stableMatching.events.length,
    oneToOne,
    manyToOne,
    oneToMany,
    manyToMany,
    duplicateOldIdsCollapsed,
    extraStableIdsSplit,
    unresolvedQuotes: unresolved,
    conflicts: stableMatching.diagnostics.conflicts,
    untimedEvents: stableMatching.diagnostics.untimedEvents,
    mergedUnknownTournament: stableMatching.diagnostics.mergedUnknownTournament,
    ambiguousUnknownTournament: stableMatching.diagnostics.ambiguousUnknownTournament,
    examples,
    diagnostics: stableMatching.diagnostics,
  };
}

/**
 * Stateful shadow runner. A single instance keeps refs/key aliases across
 * cycles, which is exactly what the production migration would persist. It is
 * still memory-only and off unless `CANONICAL_ID_STABLE` is enabled.
 */
export class StableShadowRunner {
  readonly registry: CanonicalAliasRegistry;
  private readonly bucketMs: number;

  constructor(options: { registry?: CanonicalAliasRegistry; bucketMs?: number } = {}) {
    this.registry = options.registry ?? new InMemoryAliasRegistry();
    this.bucketMs = options.bucketMs ?? 60 * 60_000;
  }

  run(
    quotes: OddsQuote[],
    oldMatching: MatchResult,
    now: Date = new Date(),
  ): StableShadowRun {
    const result = matchEventsStable(quotes, {
      registry: this.registry,
      now,
      bucketMs: this.bucketMs,
    });
    return {
      result,
      summary: summarizeStableShadow(oldMatching, result, quotes, now),
    };
  }
}

/** Append one JSON object as a JSONL line. Parent directories are created. */
export function appendShadowJsonl(path: string, record: unknown): void {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8');
}
