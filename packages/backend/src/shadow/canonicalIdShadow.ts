import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type {
  ArbitrageOpportunity,
  CanonicalEvent,
  OddsQuote,
  RawQuote,
  SourceId,
} from '../domain/types.js';
import { config } from '../config.js';
import { normalizeQuote, swapHomeAway } from '../normalization/normalize.js';
import { eligibleSportQuote, inferEsportsGame } from '../normalization/sports.js';
import { matchEvents, type MatchResult } from '../matching/eventMatcher.js';
import {
  matchEventsStable,
  type StableMatchResult,
} from '../matching/stableEventMatcher.js';
import {
  InMemoryAliasRegistry,
  type CanonicalAliasRegistry,
} from '../matching/canonicalAliases.js';
import {
  appendShadowJsonl,
  summarizeStableShadow,
} from '../matching/stableShadow.js';
import {
  normalizeTournament,
  stableFixtureKey,
} from '../matching/stableFixture.js';
import { runEngine } from '../engine/arbitrage.js';

/**
 * Read-only canonical-id shadow.
 *
 * It never opens the production database for writing, never runs migrations and
 * never calls the pipeline. It can:
 *
 *   1. replay the current prematch/live snapshots from a consistent copy;
 *   2. watch `live_snapshots` read-only for N seconds and compare ids across
 *      real cycles;
 *   3. analyse the historical `events` table for duplicate `evt-*` ids.
 *
 * Usage (from packages/backend):
 *   npx tsx src/shadow/canonicalIdShadow.ts --db <copy.db> --out <file-prefix>
 *   npx tsx src/shadow/canonicalIdShadow.ts --db <live.db> --watch-seconds 300
 */

interface Args {
  db: string;
  out: string;
  bucketMs: number;
  watchSeconds: number;
  intervalMs: number;
  tables: 'live' | 'prematch' | 'both';
}

interface Snapshot {
  name: 'prematch' | 'live';
  capturedAt: Date;
  quotes: OddsQuote[];
  sources: SourceId[];
  sourceRows: number;
  rawQuotes: number;
  freshnessMs: number;
}

interface OpportunityComparison {
  oldOpportunities: number;
  stableOpportunities: number;
  matchedSignatures: number;
  missing: number;
  extra: number;
  extraAcrossOldEvents: number;
  extraSuspicious: number;
  missingSamples: string[];
  extraSamples: string[];
}

interface AblationResult {
  sources: number;
  quotesChangedFresh: number;
  quotesChangedShared: number;
  sourcesWithFreshChanges: number;
  sourcesWithSharedChanges: number;
  returnedQuotesChanged: number;
  details: Array<{
    sourceId: string;
    remainingQuotes: number;
    changedFresh: number;
    changedShared: number;
    changedAfterReturn: number;
    samples: Array<{
      ref: string;
      baseId: string | null;
      freshId: string | null;
      sharedId: string | null;
      returnedId: string | null;
    }>;
  }>;
}

interface HistoryGroup {
  key: string;
  ids: string[];
  title: string;
  sport: string;
  startTime: string | null;
  league: string | null;
}

interface HistoryAnalysis {
  oldEvents: number;
  keyedOldEvents: number;
  untimedOldEvents: number;
  groups: number;
  duplicateGroups: number;
  excessIds: number;
  baseGroups: number;
  baseDuplicateGroups: number;
  baseExcessIds: number;
  top: HistoryGroup[];
}

interface SnapshotReport {
  name: string;
  capturedAt: string;
  sources: number;
  sourceRows: number;
  rawQuotes: number;
  quotes: number;
  oldEvents: number;
  stableEvents: number;
  oneToOne: number;
  manyToOne: number;
  oneToMany: number;
  manyToMany: number;
  duplicateOldIdsCollapsed: number;
  extraStableIdsSplit: number;
  conflicts: number;
  untimedEvents: number;
  mergedUnknownTournament: number;
  ambiguousUnknownTournament: number;
  opportunities: OpportunityComparison;
  ablation: AblationResult;
  examples: ReturnType<typeof summarizeStableShadow>['examples'];
  diagnostics: StableMatchResult['diagnostics'];
}

function argValue(name: string): string | null {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return null;
  return process.argv[index + 1] ?? null;
}

function parseArgs(): Args {
  const dbArg = argValue('db') ?? process.env.CANONICAL_ID_SHADOW_DB ?? '';
  if (!dbArg) {
    console.error(
      'Usage: npx tsx src/shadow/canonicalIdShadow.ts --db <sqlite-file> ' +
        '[--out <prefix>] [--watch-seconds N] [--interval-ms N] [--tables live|prematch|both]',
    );
    process.exit(1);
  }
  const out = argValue('out') ??
    join(tmpdir(), 'opencode', 'canonical-id-shadow', 'shadow');
  const bucketMinutes = Number(argValue('bucket-minutes') ?? '0');
  const bucketMs = Number.isFinite(bucketMinutes) && bucketMinutes > 0
    ? bucketMinutes * 60_000
    : config.matching.stableCanonicalIds.timeBucketMs;
  const watchSeconds = Number(argValue('watch-seconds') ?? '0');
  const intervalMs = Number(argValue('interval-ms') ?? '10000');
  const tablesRaw = argValue('tables') ?? 'both';
  const tables = tablesRaw === 'live' || tablesRaw === 'prematch' ? tablesRaw : 'both';
  return {
    db: resolve(dbArg),
    out: resolve(out),
    bucketMs,
    watchSeconds: Number.isFinite(watchSeconds) && watchSeconds > 0 ? watchSeconds : 0,
    intervalMs: Number.isFinite(intervalMs) && intervalMs >= 1000 ? intervalMs : 10_000,
    tables,
  };
}

function openReadOnly(path: string): DatabaseSync {
  return new DatabaseSync(path, { readOnly: true });
}

function readRawRows(
  db: DatabaseSync,
  table: 'collector_snapshots' | 'live_snapshots',
): Array<{ source_id: SourceId; captured_at: string; quotes_json: string }> {
  return db.prepare(
    `SELECT source_id, captured_at, quotes_json FROM ${table} ORDER BY source_id`,
  ).all() as unknown as Array<{
    source_id: SourceId;
    captured_at: string;
    quotes_json: string;
  }>;
}

const PREMATCH_MAX_AGE_MS = Math.min(
  config.collectors.maxSnapshotAgeMs,
  config.freshness.maxQuoteAgeMs,
);
const LIVE_MAX_AGE_MS = config.collectors.maxLiveSnapshotAgeMs;

function loadSnapshot(
  db: DatabaseSync,
  table: 'collector_snapshots' | 'live_snapshots',
  name: 'prematch' | 'live',
  maxAgeMs: number,
): Snapshot | null {
  const rows = readRawRows(db, table);
  const captured = rows
    .map((row) => Date.parse(row.captured_at))
    .filter(Number.isFinite);
  if (captured.length === 0) return null;
  const latestMs = Math.max(...captured);
  const now = new Date(latestMs);
  const quotes: OddsQuote[] = [];
  const sources = new Set<SourceId>();
  let sourceRows = 0;
  let rawQuotes = 0;

  for (const row of rows) {
    const at = Date.parse(row.captured_at);
    const age = latestMs - at;
    if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) continue;
    let raws: RawQuote[];
    try {
      const parsed: unknown = JSON.parse(row.quotes_json);
      if (!Array.isArray(parsed)) continue;
      raws = parsed as RawQuote[];
    } catch {
      continue;
    }
    sourceRows += 1;
    let acceptedForSource = 0;
    for (const raw of raws) {
      if (raw.sourceId !== row.source_id) continue;
      rawQuotes += 1;
      const candidate = name === 'live'
        ? { ...raw, metadata: { ...raw.metadata, isLive: true } }
        : raw;
      const accepted = eligibleSportQuote(candidate, now, config.sports.enabled);
      if (!accepted) continue;
      quotes.push(normalizeQuote(accepted, { observedAt: new Date(at) }));
      acceptedForSource += 1;
    }
    if (acceptedForSource > 0) sources.add(row.source_id);
  }

  if (quotes.length === 0) return null;
  return {
    name,
    capturedAt: now,
    quotes,
    sources: [...sources],
    sourceRows,
    rawQuotes,
    freshnessMs: maxAgeMs,
  };
}

function loadSnapshots(db: DatabaseSync, tables: Args['tables']): Snapshot[] {
  const result: Snapshot[] = [];
  if (tables !== 'live') {
    const prematch = loadSnapshot(db, 'collector_snapshots', 'prematch', PREMATCH_MAX_AGE_MS);
    if (prematch) result.push(prematch);
  }
  if (tables !== 'prematch') {
    const live = loadSnapshot(db, 'live_snapshots', 'live', LIVE_MAX_AGE_MS);
    if (live) result.push(live);
  }
  return result;
}

function withAssignments(quotes: readonly OddsQuote[], matching: MatchResult): OddsQuote[] {
  return quotes.map((quote) => {
    let next: OddsQuote = {
      ...quote,
      raw: { ...quote.raw, metadata: quote.raw.metadata ? { ...quote.raw.metadata } : undefined },
    };
    const id = matching.assignment.get(quote.id);
    if (id) next.canonicalEventId = id;
    if (matching.reversedQuoteIds.has(quote.id)) next = swapHomeAway(next);
    return next;
  });
}

function runEngineSafe(
  quotes: readonly OddsQuote[],
  events: readonly CanonicalEvent[],
  now: Date,
): ArbitrageOpportunity[] {
  try {
    const reachable = new Set<SourceId>(quotes.map((quote) => quote.sourceId));
    return runEngine({
      quotes: [...quotes],
      events: [...events],
      reachableSources: reachable,
      now,
    }).opportunities;
  } catch (error) {
    console.warn('engine comparison failed:', error instanceof Error ? error.message : error);
    return [];
  }
}

function opportunitySignature(opportunity: ArbitrageOpportunity): string {
  const legs = opportunity.legs
    .map((leg) => `${leg.sourceId}:${leg.outcomeLabel.trim().toLowerCase()}:${leg.side}`)
    .sort()
    .join('|');
  return [
    opportunity.marketType,
    opportunity.line ?? '',
    opportunity.isLive ? 'live' : 'prematch',
    legs,
  ].join('~');
}

function eventInfoMap(events: readonly CanonicalEvent[]): Map<string, CanonicalEvent> {
  return new Map(events.map((event) => [event.id, event]));
}

function sameFixture(oldEvents: readonly CanonicalEvent[]): boolean {
  if (oldEvents.length < 2) return true;
  const first = oldEvents[0]!;
  const firstTeams = [...first.participants].map((name) => name.toLowerCase()).sort().join('|');
  const firstStart = first.startTime ? Date.parse(first.startTime) : Number.NaN;
  for (const event of oldEvents.slice(1)) {
    const teams = [...event.participants].map((name) => name.toLowerCase()).sort().join('|');
    if (teams !== firstTeams) return false;
    const start = event.startTime ? Date.parse(event.startTime) : Number.NaN;
    if (Number.isFinite(firstStart) && Number.isFinite(start) &&
        Math.abs(firstStart - start) > 2 * 60 * 60_000) {
      return false;
    }
  }
  return true;
}

function compareOpportunities(
  oldOpps: readonly ArbitrageOpportunity[],
  stableOpps: readonly ArbitrageOpportunity[],
  oldMatching: MatchResult,
  stableMatching: StableMatchResult,
  quotes: readonly OddsQuote[],
): OpportunityComparison {
  const oldBySig = new Map<string, ArbitrageOpportunity[]>();
  for (const opp of oldOpps) {
    const sig = opportunitySignature(opp);
    const list = oldBySig.get(sig) ?? [];
    list.push(opp);
    oldBySig.set(sig, list);
  }
  const newBySig = new Map<string, ArbitrageOpportunity[]>();
  for (const opp of stableOpps) {
    const sig = opportunitySignature(opp);
    const list = newBySig.get(sig) ?? [];
    list.push(opp);
    newBySig.set(sig, list);
  }

  let matched = 0;
  let missing = 0;
  let extra = 0;
  const missingSamples: string[] = [];
  const extraSamples: string[] = [];

  for (const [sig, oldList] of oldBySig) {
    const newList = newBySig.get(sig) ?? [];
    const common = Math.min(oldList.length, newList.length);
    matched += common;
    missing += Math.max(0, oldList.length - newList.length);
    if (oldList.length > newList.length && missingSamples.length < 5) {
      missingSamples.push(`${oldList[0]!.eventTitle} :: ${sig}`);
    }
  }

  const oldEventById = eventInfoMap(oldMatching.events);
  const oldIdByQuote = oldMatching.assignment;
  const oldIdByOutcome = new Map<string, string>();
  for (const quote of quotes) {
    const oldId = oldIdByQuote.get(quote.id);
    if (oldId) oldIdByOutcome.set(`${quote.sourceId}:${quote.outcomeId}`, oldId);
  }

  let extraAcrossOldEvents = 0;
  let extraSuspicious = 0;
  for (const [sig, newList] of newBySig) {
    const oldList = oldBySig.get(sig) ?? [];
    const extraHere = Math.max(0, newList.length - oldList.length);
    if (extraHere === 0) continue;
    extra += extraHere;
    for (const opp of newList.slice(oldList.length)) {
      const oldIds = new Set<string>();
      for (const leg of opp.legs) {
        const oldId = oldIdByOutcome.get(`${leg.sourceId}:${leg.outcomeId}`);
        if (oldId) oldIds.add(oldId);
      }
      if (oldIds.size > 1) {
        extraAcrossOldEvents += 1;
        const events = [...oldIds]
          .map((id) => oldEventById.get(id))
          .filter((event): event is CanonicalEvent => Boolean(event));
        if (!sameFixture(events)) {
          extraSuspicious += 1;
          if (extraSamples.length < 5) {
            extraSamples.push(
              `SUSPICIOUS ${opp.eventTitle} :: ${[...oldIds].join(',')} :: ${sig}`,
            );
          }
        } else if (extraSamples.length < 5) {
          extraSamples.push(`duplicate-merge ${opp.eventTitle} :: ${[...oldIds].join(',')} :: ${sig}`);
        }
      } else if (extraSamples.length < 5) {
        extraSamples.push(`extra ${opp.eventTitle} :: ${sig}`);
      }
    }
  }

  return {
    oldOpportunities: oldOpps.length,
    stableOpportunities: stableOpps.length,
    matchedSignatures: matched,
    missing,
    extra,
    extraAcrossOldEvents,
    extraSuspicious,
    missingSamples,
    extraSamples,
  };
}

function assignmentMap(matching: MatchResult): Map<string, string> {
  return new Map(matching.assignment);
}

function runAblation(
  snapshot: Snapshot,
  baseline: StableMatchResult,
  registry: CanonicalAliasRegistry,
  bucketMs: number,
): AblationResult {
  const baselineAssignment = assignmentMap(baseline);
  let quotesChangedFresh = 0;
  let quotesChangedShared = 0;
  let sourcesWithFreshChanges = 0;
  let sourcesWithSharedChanges = 0;
  let returnedQuotesChanged = 0;
  const details: AblationResult['details'] = [];

  for (const sourceId of snapshot.sources) {
    const remaining = snapshot.quotes.filter((quote) => quote.sourceId !== sourceId);
    if (remaining.length === 0) continue;

    const fresh = matchEventsStable(remaining, {
      registry: new InMemoryAliasRegistry(),
      now: snapshot.capturedAt,
      bucketMs,
    });
    const shared = matchEventsStable(remaining, {
      registry,
      now: snapshot.capturedAt,
      bucketMs,
    });
    const returned = matchEventsStable(snapshot.quotes, {
      registry,
      now: snapshot.capturedAt,
      bucketMs,
    });

    let changedFresh = 0;
    let changedShared = 0;
    let changedAfterReturn = 0;
    const samples: AblationResult['details'][number]['samples'] = [];
    for (const quote of remaining) {
      const base = baselineAssignment.get(quote.id);
      const freshId = fresh.assignment.get(quote.id);
      const sharedId = shared.assignment.get(quote.id);
      const returnedId = returned.assignment.get(quote.id);
      if (base && freshId && base !== freshId) changedFresh += 1;
      if (base && sharedId && base !== sharedId) changedShared += 1;
      if (base && returnedId && base !== returnedId) changedAfterReturn += 1;
      if (samples.length < 5 && ((base && sharedId && base !== sharedId) ||
          (base && freshId && base !== freshId))) {
        samples.push({
          ref: `${quote.sourceId}:${quote.raw.externalEventId}`,
          baseId: base ?? null,
          freshId: freshId ?? null,
          sharedId: sharedId ?? null,
          returnedId: returnedId ?? null,
        });
      }
    }

    quotesChangedFresh += changedFresh;
    quotesChangedShared += changedShared;
    returnedQuotesChanged += changedAfterReturn;
    if (changedFresh > 0) sourcesWithFreshChanges += 1;
    if (changedShared > 0) sourcesWithSharedChanges += 1;
    details.push({
      sourceId,
      remainingQuotes: remaining.length,
      changedFresh,
      changedShared,
      changedAfterReturn,
      samples,
    });
  }

  return {
    sources: snapshot.sources.length,
    quotesChangedFresh,
    quotesChangedShared,
    sourcesWithFreshChanges,
    sourcesWithSharedChanges,
    returnedQuotesChanged,
    details,
  };
}

function analyzeHistory(db: DatabaseSync): HistoryAnalysis {
  const rows = db.prepare(
    `SELECT id, sport, league, start_time, participants_json
       FROM events
      WHERE id LIKE 'evt-%'
      ORDER BY start_time ASC, id ASC`,
  ).all() as unknown as Array<{
    id: string;
    sport: string;
    league: string | null;
    start_time: string | null;
    participants_json: string;
  }>;

  const byKey = new Map<string, { ids: Set<string>; row: HistoryGroup }>();
  const byBase = new Map<string, Set<string>>();
  let untimed = 0;
  let keyed = 0;

  for (const row of rows) {
    let participants: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.participants_json);
      if (Array.isArray(parsed)) participants = parsed.map(String);
    } catch {
      continue;
    }
    if (participants.length !== 2) continue;
    if (!row.start_time) {
      untimed += 1;
      continue;
    }
    const game = inferEsportsGame(row.league, participants.join(' '));
    const tournament = normalizeTournament(row.league);
    const keyInfo = stableFixtureKey({
      sourceId: 'history',
      externalEventId: row.id,
      sport: row.sport,
      game,
      participants,
      startTime: row.start_time,
      tournament,
    });
    keyed += 1;
    const group = byKey.get(keyInfo.key) ?? {
      ids: new Set<string>(),
      row: {
        key: keyInfo.key,
        ids: [],
        title: participants.join(' vs '),
        sport: row.sport,
        startTime: row.start_time,
        league: row.league,
      },
    };
    group.ids.add(row.id);
    byKey.set(keyInfo.key, group);

    const baseSet = byBase.get(keyInfo.baseKey) ?? new Set<string>();
    baseSet.add(row.id);
    byBase.set(keyInfo.baseKey, baseSet);
  }

  const groups: HistoryGroup[] = [...byKey.values()].map((group) => ({
    ...group.row,
    ids: [...group.ids],
  }));
  const duplicateGroups = groups.filter((group) => group.ids.length > 1);
  const baseGroups = [...byBase.values()];
  const baseDuplicateGroups = baseGroups.filter((ids) => ids.size > 1);
  const excessIds = duplicateGroups.reduce((sum, group) => sum + group.ids.length - 1, 0);
  const baseExcessIds = baseDuplicateGroups.reduce((sum, ids) => sum + ids.size - 1, 0);

  return {
    oldEvents: rows.length,
    keyedOldEvents: keyed,
    untimedOldEvents: untimed,
    groups: groups.length,
    duplicateGroups: duplicateGroups.length,
    excessIds,
    baseGroups: baseGroups.length,
    baseDuplicateGroups: baseDuplicateGroups.length,
    baseExcessIds,
    top: [...duplicateGroups]
      .sort((a, b) => b.ids.length - a.ids.length)
      .slice(0, 8)
      .map((group) => ({ ...group, ids: group.ids.slice(0, 12) })),
  };
}

function reportSnapshot(
  snapshot: Snapshot,
  bucketMs: number,
): {
  report: SnapshotReport;
  stable: StableMatchResult;
  oldMatching: MatchResult;
  registry: CanonicalAliasRegistry;
} {
  const oldMatching = matchEvents(snapshot.quotes, new Map());
  const registry = new InMemoryAliasRegistry();
  const stable = matchEventsStable(snapshot.quotes, {
    registry,
    now: snapshot.capturedAt,
    bucketMs,
  });
  const base = summarizeStableShadow(oldMatching, stable, snapshot.quotes, snapshot.capturedAt);

  const oldQuotes = withAssignments(snapshot.quotes, oldMatching);
  const stableQuotes = withAssignments(snapshot.quotes, stable);
  const oldOpps = runEngineSafe(oldQuotes, oldMatching.events, snapshot.capturedAt);
  const stableOpps = runEngineSafe(stableQuotes, stable.events, snapshot.capturedAt);
  const opportunities = compareOpportunities(
    oldOpps,
    stableOpps,
    oldMatching,
    stable,
    snapshot.quotes,
  );
  const ablation = runAblation(snapshot, stable, registry, bucketMs);

  return {
    registry,
    stable,
    oldMatching,
    report: {
      name: snapshot.name,
      capturedAt: snapshot.capturedAt.toISOString(),
      sources: snapshot.sources.length,
      sourceRows: snapshot.sourceRows,
      rawQuotes: snapshot.rawQuotes,
      quotes: snapshot.quotes.length,
      oldEvents: base.oldEvents,
      stableEvents: base.stableEvents,
      oneToOne: base.oneToOne,
      manyToOne: base.manyToOne,
      oneToMany: base.oneToMany,
      manyToMany: base.manyToMany,
      duplicateOldIdsCollapsed: base.duplicateOldIdsCollapsed,
      extraStableIdsSplit: base.extraStableIdsSplit,
      conflicts: base.conflicts,
      untimedEvents: base.untimedEvents,
      mergedUnknownTournament: base.mergedUnknownTournament,
      ambiguousUnknownTournament: base.ambiguousUnknownTournament,
      opportunities,
      ablation,
      examples: base.examples,
      diagnostics: base.diagnostics,
    },
  };
}

function writeSummary(
  out: string,
  payload: {
    generatedAt: string;
    db: string;
    bucketMs: number;
    snapshots: SnapshotReport[];
    history: HistoryAnalysis;
    watch?: unknown;
  },
): void {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(`${out}.json`, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function runReplay(args: Args): void {
  const db = openReadOnly(args.db);
  try {
    const snapshots = loadSnapshots(db, args.tables);
    if (snapshots.length === 0) {
      console.error('No fresh snapshots found in', args.db);
      process.exitCode = 2;
      return;
    }
    const reports: SnapshotReport[] = [];
    const jsonl = `${args.out}.jsonl`;
    mkdirSync(dirname(args.out), { recursive: true });
    // A replay run is an isolated experiment; do not append to an old run.
    writeFileSync(jsonl, '', 'utf8');

    for (const snapshot of snapshots) {
      const { report, stable, oldMatching } = reportSnapshot(snapshot, args.bucketMs);
      reports.push(report);
      appendShadowJsonl(jsonl, { kind: 'snapshot', ...report });
      for (const [stableId, key] of stable.eventKeys) {
        const oldIds = new Set<string>();
        for (const quote of snapshot.quotes) {
          if (stable.assignment.get(quote.id) !== stableId) continue;
          const oldId = oldMatching.assignment.get(quote.id);
          if (oldId) oldIds.add(oldId);
        }
        appendShadowJsonl(jsonl, {
          kind: 'fixture',
          snapshot: snapshot.name,
          stableId,
          key,
          oldEventIds: [...oldIds].slice(0, 12),
        });
      }
      console.log(
        `${snapshot.name}: sources=${report.sources} quotes=${report.quotes} ` +
          `oldEvents=${report.oldEvents} stableEvents=${report.stableEvents} ` +
          `manyToOne=${report.manyToOne} oneToMany=${report.oneToMany} ` +
          `conflicts=${report.conflicts} ` +
          `opps old/stable=${report.opportunities.oldOpportunities}/${report.opportunities.stableOpportunities} ` +
          `missing/extra=${report.opportunities.missing}/${report.opportunities.extra}`,
      );
    }

    const history = analyzeHistory(db);
    for (const group of history.top) {
      appendShadowJsonl(jsonl, { kind: 'history-group', ...group });
    }
    writeSummary(args.out, {
      generatedAt: new Date().toISOString(),
      db: args.db,
      bucketMs: args.bucketMs,
      snapshots: reports,
      history,
    });
    console.log(
      `history: oldEvents=${history.oldEvents} keyed=${history.keyedOldEvents} ` +
        `duplicateGroups=${history.duplicateGroups} excessIds=${history.excessIds} ` +
        `baseDuplicateGroups=${history.baseDuplicateGroups} baseExcessIds=${history.baseExcessIds}`,
    );
    console.log('wrote', `${args.out}.json`, 'and', jsonl);
  } finally {
    db.close();
  }
}

function runWatch(args: Args): Promise<void> {
  return new Promise((resolvePromise) => {
    const db = openReadOnly(args.db);
    const jsonl = `${args.out}.jsonl`;
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(jsonl, '', 'utf8');
    const started = Date.now();
    const end = started + args.watchSeconds * 1000;
    const runners = new Map<string, { runner: ReturnType<typeof newRunner>; previous: Map<string, string> }>();
    const aggregate = {
      cycles: 0,
      errors: 0,
      quotes: 0,
      oldEvents: 0,
      stableEvents: 0,
      refChanges: 0,
      refChangesBySource: {} as Record<string, number>,
      refsSeen: 0,
      refsDisappeared: 0,
      sourcePresenceChanges: 0,
      samples: [] as Array<Record<string, unknown>>,
    };
    let previousSources = new Set<string>();

    function newRunner(bucketMs: number) {
      return {
        registry: new InMemoryAliasRegistry(),
        bucketMs,
      };
    }

    const finish = (): void => {
      try {
        writeSummary(args.out, {
          generatedAt: new Date().toISOString(),
          db: args.db,
          bucketMs: args.bucketMs,
          snapshots: [],
          history: {
            oldEvents: 0,
            keyedOldEvents: 0,
            untimedOldEvents: 0,
            groups: 0,
            duplicateGroups: 0,
            excessIds: 0,
            baseGroups: 0,
            baseDuplicateGroups: 0,
            baseExcessIds: 0,
            top: [],
          },
          watch: aggregate,
        });
        console.log('watch summary', JSON.stringify(aggregate, null, 2));
        console.log('wrote', `${args.out}.json`, 'and', jsonl);
      } finally {
        db.close();
        resolvePromise();
      }
    };

    const cycle = (): void => {
      const cycleStarted = Date.now();
      try {
        const snapshots = loadSnapshots(db, 'live');
        if (snapshots.length === 0) {
          console.log('watch: no fresh live snapshots yet');
        }
        for (const snapshot of snapshots) {
          let state = runners.get('live');
          if (!state) {
            state = { runner: newRunner(args.bucketMs), previous: new Map() };
            runners.set('live', state);
          }
          const oldMatching = matchEvents(snapshot.quotes, new Map());
          const stable = matchEventsStable(snapshot.quotes, {
            registry: state.runner.registry,
            now: snapshot.capturedAt,
            bucketMs: args.bucketMs,
          });
          const summary = summarizeStableShadow(
            oldMatching,
            stable,
            snapshot.quotes,
            snapshot.capturedAt,
          );
          const currentRefs = new Map<string, string>();
          for (const quote of snapshot.quotes) {
            const id = stable.assignment.get(quote.id);
            if (!id) continue;
            currentRefs.set(`${quote.sourceId}:${quote.raw.externalEventId}`, id);
          }
          let refChanges = 0;
          for (const [ref, id] of currentRefs) {
            const previous = state.previous.get(ref);
            if (previous && previous !== id) {
              refChanges += 1;
              const source = ref.split(':')[0] ?? 'unknown';
              aggregate.refChangesBySource[source] =
                (aggregate.refChangesBySource[source] ?? 0) + 1;
              if (aggregate.samples.length < 20) {
                aggregate.samples.push({
                  cycle: aggregate.cycles + 1,
                  ref,
                  previous,
                  current: id,
                });
              }
            }
          }
          let disappeared = 0;
          for (const ref of state.previous.keys()) {
            if (!currentRefs.has(ref)) disappeared += 1;
          }
          const currentSources = new Set(snapshot.sources as string[]);
          const sourceChanges =
            [...currentSources].filter((source) => !previousSources.has(source)).length +
            [...previousSources].filter((source) => !currentSources.has(source)).length;
          previousSources = currentSources;
          state.previous = currentRefs;

          aggregate.cycles += 1;
          aggregate.quotes += snapshot.quotes.length;
          aggregate.oldEvents += summary.oldEvents;
          aggregate.stableEvents += summary.stableEvents;
          aggregate.refChanges += refChanges;
          aggregate.refsSeen += currentRefs.size;
          aggregate.refsDisappeared += disappeared;
          aggregate.sourcePresenceChanges += sourceChanges;
          appendShadowJsonl(jsonl, {
            kind: 'watch-cycle',
            at: snapshot.capturedAt.toISOString(),
            cycle: aggregate.cycles,
            sources: snapshot.sources.length,
            quotes: snapshot.quotes.length,
            oldEvents: summary.oldEvents,
            stableEvents: summary.stableEvents,
            manyToOne: summary.manyToOne,
            oneToMany: summary.oneToMany,
            refChanges,
            disappeared,
            sourceChanges,
          });
          console.log(
            `watch cycle ${aggregate.cycles}: sources=${snapshot.sources.length} ` +
              `quotes=${snapshot.quotes.length} oldEvents=${summary.oldEvents} ` +
              `stableEvents=${summary.stableEvents} refChanges=${refChanges} disappeared=${disappeared}`,
          );
        }
      } catch (error) {
        aggregate.errors += 1;
        console.warn('watch cycle failed:', error instanceof Error ? error.message : error);
      }
      const elapsed = Date.now() - cycleStarted;
      const wait = Math.max(0, args.intervalMs - elapsed);
      if (Date.now() + wait >= end) {
        finish();
        return;
      }
      setTimeout(cycle, wait);
    };

    cycle();
  });
}

async function main(): Promise<void> {
  const args = parseArgs();
  if (args.watchSeconds > 0) await runWatch(args);
  else runReplay(args);
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
