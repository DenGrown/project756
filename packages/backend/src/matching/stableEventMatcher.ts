import type { CanonicalEvent, OddsQuote } from '../domain/types.js';
import {
  canonicalName,
  nameMatchScore,
  splitParticipants,
} from '../normalization/normalize.js';
import { inferEsportsGame } from '../normalization/sports.js';
import { config } from '../config.js';
import type { MatchResult, MatchReviewDecision } from './eventMatcher.js';
import {
  InMemoryAliasRegistry,
  type CanonicalAliasRegistry,
} from './canonicalAliases.js';
import {
  DEFAULT_STABLE_TIME_BUCKET_MS,
  normalizeTournament,
  stableFixtureId,
  stableFixtureKey,
  type StableFixtureKey,
} from './stableFixture.js';

/**
 * Stable-id matcher (prototype).
 *
 * This function is intentionally NOT called by the production matching path:
 * `matchEvents` in `eventMatcher.ts` remains byte-identical for every caller
 * unless `CANONICAL_ID_STABLE` is explicitly enabled for a shadow/read-only
 * run. It produces the same `MatchResult` shape so a shadow runner can feed
 * both results through the existing engine without special cases.
 *
 * Resolution order (the hybrid from the plan):
 *   1. an already-known `source + externalEventId` ref;
 *   2. an already-known stable fixture key;
 *   3. a new `evt2-*` id from the stable key.
 *
 * A ref/key never silently changes owner. Conflicts are recorded, the
 * existing ref wins, and the event is marked for review; a real merge must call
 * `registry.merge()` explicitly with a survivor id.
 */

export interface StableMatchDiagnostics {
  quotes: number;
  events: number;
  resolvedByRef: number;
  resolvedByKey: number;
  created: number;
  conflicts: number;
  untimedEvents: number;
  mergedUnknownTournament: number;
  mergedFuzzyFixtures: number;
  /** Events whose tournament was unknown and could not be attached safely. */
  ambiguousUnknownTournament: number;
  bySource: Record<string, number>;
}

export interface StableMatchResult extends MatchResult {
  diagnostics: StableMatchDiagnostics;
  /** canonical id -> stable key that created it (or that the ref adopted). */
  eventKeys: Map<string, string>;
  /** canonical id -> whether the tournament discriminator was unknown. */
  unknownTournamentEventIds: string[];
  conflicts: Array<{
    sourceId: string;
    externalEventId: string;
    existingCanonicalEventId: string;
    attemptedCanonicalEventId: string;
    reason: string;
  }>;
}

export interface StableMatchOptions {
  registry?: CanonicalAliasRegistry;
  now?: Date;
  bucketMs?: number;
  reviews?: Map<string, MatchReviewDecision>;
}

interface QuoteEntry {
  quote: OddsQuote;
  keyInfo: StableFixtureKey;
  sport: string;
  game: string | null;
  participants: string[];
  startTime: string | null;
  league: string | null;
  tournament: string | null;
  canonicalEventId: string;
  resolvedBy: 'ref' | 'key' | 'new';
  conflict: boolean;
  untimed: boolean;
}

const PLACEHOLDER_PARTICIPANT =
  /^(?:home|away|team\s*[12]|tbd|tba|player\s*[12]|участник\s*[12]|хозяева|гости)$/i;

function startTimeOf(quote: OddsQuote): string | null {
  const raw = quote.raw.metadata?.startTime;
  if (typeof raw !== 'string') return null;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

function sportOf(quote: OddsQuote): string {
  const raw = quote.raw.metadata?.sport;
  return typeof raw === 'string' && raw ? raw.toLowerCase() : 'unknown';
}

function leagueOf(quote: OddsQuote): string | null {
  const raw = quote.raw.metadata?.league;
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null;
}

function participantsOf(quote: OddsQuote): string[] {
  const title = quote.raw.rawEventTitle;
  const parts = splitParticipants(title);
  return parts.length === 2 ? parts.map(canonicalName) : [canonicalName(title)];
}

function refKey(sourceId: string, externalEventId: string): string {
  return `${sourceId}\u0000${externalEventId}`;
}

/**
 * Per-map markets often carry the map start, not the series start. Within one
 * source event, use the earliest start so Map 1/2/3 and the match winner share
 * one fixture key (Bo3/Bo5 = one canonical event).
 */
function seriesStartByRef(quotes: readonly OddsQuote[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const quote of quotes) {
    const start = startTimeOf(quote);
    if (!start) continue;
    const key = refKey(quote.sourceId, quote.raw.externalEventId);
    const current = result.get(key);
    if (!current || Date.parse(start) < Date.parse(current)) result.set(key, start);
  }
  return result;
}

function listsTeamsReversed(member: string[], canonical: string[]): boolean {
  if (member.length !== 2 || canonical.length !== 2) return false;
  const direct = Math.min(
    nameMatchScore(member[0]!, canonical[0]!),
    nameMatchScore(member[1]!, canonical[1]!),
  );
  const reversed = Math.min(
    nameMatchScore(member[0]!, canonical[1]!),
    nameMatchScore(member[1]!, canonical[0]!),
  );
  return reversed >= 0.7 && reversed > direct;
}

/** Tournament token overlap used only to reconcile candidate events. */
export function tournamentsCompatible(a: string | null, b: string | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const left = a.split(' ').filter(Boolean);
  const right = b.split(' ').filter(Boolean);
  if (left.length === 0 || right.length === 0) return false;
  const tokenMatches = (x: string, y: string): boolean => {
    if (x === y) return true;
    const [short, long] = x.length <= y.length ? [x, y] : [y, x];
    return short.length >= 4 && long.startsWith(short);
  };
  let coveredLeft = 0;
  for (const token of left) if (right.some((other) => tokenMatches(token, other))) coveredLeft += 1;
  let coveredRight = 0;
  for (const token of right) if (left.some((other) => tokenMatches(token, other))) coveredRight += 1;
  const union = left.length + right.length - Math.max(coveredLeft, coveredRight);
  const jaccard = union > 0 ? Math.max(coveredLeft, coveredRight) / union : 0;
  return coveredLeft === left.length || coveredRight === right.length || jaccard >= 0.6;
}

/** Age/gender/roster level marker from a league name. */
function leagueLevelMarker(league: string | null): string | null {
  if (!league) return null;
  const text = league.toLowerCase();
  const age = /\b(?:u|under)[\s-]?(\d{2})\b/.exec(text);
  if (age) return `u${age[1]}`;
  if (/\b(?:women|ladies|female|w)\b/.test(text)) return 'women';
  if (/\breserves?\b|\bii\b|\bb\b/.test(text)) return 'reserves';
  return null;
}

/** Roster markers that make two similar team names different squads. */
function teamRosterMarker(name: string): string {
  const text = name.toLowerCase();
  const markers: string[] = [];
  if (/\bacademy\b/.test(text)) markers.push('academy');
  if (/\b(?:youth|junior)\b/.test(text)) markers.push('youth');
  const age = /\bu\s*(\d{2})\b/.exec(text);
  if (age) markers.push(`u${age[1]}`);
  if (/\b(?:women|ladies|female)\b/.test(text)) markers.push('women');
  if (/\breserves?\b/.test(text)) markers.push('reserves');
  if (/^ex\s+/.test(text)) markers.push('ex');
  if (/\bii\b/.test(text)) markers.push('ii');
  return markers.sort().join(',');
}

/** Current matcher's orientation-safe participant comparison, reused here. */
export function participantsCompatible(a: string[], b: string[]): boolean {
  if (a.length !== 2 || b.length !== 2) return false;
  const direct = Math.min(nameMatchScore(a[0]!, b[0]!), nameMatchScore(a[1]!, b[1]!));
  const reversed = Math.min(nameMatchScore(a[0]!, b[1]!), nameMatchScore(a[1]!, b[0]!));
  const directLevel = teamRosterMarker(a[0]!) === teamRosterMarker(b[0]!) &&
    teamRosterMarker(a[1]!) === teamRosterMarker(b[1]!);
  const reversedLevel = teamRosterMarker(a[0]!) === teamRosterMarker(b[1]!) &&
    teamRosterMarker(a[1]!) === teamRosterMarker(b[0]!);
  const directOk = direct >= 0.7 && directLevel;
  const reversedOk = reversed >= 0.7 && reversedLevel;
  return directOk !== reversedOk;
}

function bestParticipants(entries: readonly QuoteEntry[]): string[] {
  let best: string[] = [];
  let bestLength = -1;
  for (const entry of entries) {
    const length = entry.participants.join(' ').length;
    if (length > bestLength) {
      best = entry.participants;
      bestLength = length;
    }
  }
  return best;
}

function earliestStart(entries: readonly QuoteEntry[]): string | null {
  let earliest: string | null = null;
  for (const entry of entries) {
    if (!entry.startTime) continue;
    if (earliest === null || Date.parse(entry.startTime) < Date.parse(earliest)) {
      earliest = entry.startTime;
    }
  }
  return earliest;
}

function pickLeague(entries: readonly QuoteEntry[], tournament: string | null): string | null {
  const exact = entries.find((entry) => entry.league && entry.tournament === tournament);
  return exact?.league ?? entries.find((entry) => entry.league)?.league ?? null;
}

function makeEvent(
  id: string,
  entries: readonly QuoteEntry[],
  options: {
    now: Date;
    reviews?: Map<string, MatchReviewDecision>;
    contractMergedUnknown: boolean;
    ambiguousUnknown: boolean;
    conflict: boolean;
  },
): { event: CanonicalEvent; reversedQuoteIds: Set<string>; needsReview: boolean } {
  const participants = bestParticipants(entries);
  const startTime = earliestStart(entries);
  const tournament = entries.find((entry) => entry.tournament)?.tournament ?? null;
  const league = pickLeague(entries, tournament);
  const titles = [...new Set(entries.map((entry) => entry.quote.raw.rawEventTitle))];
  const refs = new Map<string, { sourceId: string; externalEventId: string }>();
  for (const entry of entries) {
    refs.set(entry.quote.sourceId, {
      sourceId: entry.quote.sourceId,
      externalEventId: entry.quote.raw.externalEventId,
    });
  }

  const reversedQuoteIds = new Set<string>();
  let reversedMembers = 0;
  for (const entry of entries) {
    if (!listsTeamsReversed(entry.participants, participants)) continue;
    reversedMembers += 1;
    reversedQuoteIds.add(entry.quote.id);
  }

  const sourceCount = refs.size;
  const untimed = !startTime;
  const reasons: string[] = [];
  let confidence = participants.length === 2 ? 0.82 : 0.5;
  let reviewStatus: CanonicalEvent['reviewStatus'] = 'auto';
  let needsReview = false;

  if (participants.length === 2) {
    reasons.push(`Stable fixture participants "${participants.join('" vs "')}"`);
  } else {
    reasons.push('Could not split the title into two participants');
  }
  if (sourceCount >= 2) {
    confidence += Math.min(0.15, 0.05 * (sourceCount - 1));
    reasons.push(`corroborated by ${sourceCount} sources`);
  }
  if (startTime) {
    reasons.push(`start ${startTime}`);
  } else {
    reasons.push('no start time; isolated until a ref or human review confirms the fixture');
  }
  if (tournament) reasons.push(`tournament "${tournament}"`);
  if (entries.some((entry) => entry.resolvedBy === 'ref')) {
    reasons.push('resolved through an existing source ref/alias');
  }
  if (reversedMembers > 0) {
    reasons.push(`${reversedMembers} venue(s) list the teams in the opposite order`);
  }
  if (options.contractMergedUnknown) {
    confidence = Math.min(confidence, 0.86);
    reasons.push('unknown tournament attached to the only known tournament candidate; needs review');
    needsReview = true;
  }
  if (options.ambiguousUnknown) {
    confidence = Math.min(confidence, 0.84);
    reasons.push('tournament is unknown and several tournament candidates exist; needs review');
    needsReview = true;
  }
  if (options.conflict) {
    confidence = Math.min(confidence, 0.84);
    reasons.push('source ref and stable key disagree; ref kept, conflict recorded');
    needsReview = true;
  }
  if (untimed) {
    confidence = Math.min(confidence, 0.84);
    reasons.push('untimed fixture cannot auto-merge without a ref or review');
    needsReview = true;
  }

  confidence = Math.min(1, Number(confidence.toFixed(2)));
  const review = options.reviews?.get(id);
  if (review === 'confirmed') {
    confidence = 1;
    reviewStatus = 'confirmed';
    reasons.push('human review confirmed');
    needsReview = false;
  } else if (review === 'rejected') {
    reviewStatus = 'rejected';
    reasons.push('human review rejected');
    needsReview = false;
  } else if (needsReview || confidence < config.matching.autoAcceptConfidence) {
    reviewStatus = 'needs_review';
    needsReview = true;
  }

  const event: CanonicalEvent = {
    id,
    sport: entries[0]?.sport ?? 'unknown',
    participants,
    titles,
    startTime,
    league,
    externalRefs: [...refs.values()].map((ref) => ({
      sourceId: ref.sourceId as CanonicalEvent['externalRefs'][number]['sourceId'],
      externalEventId: ref.externalEventId,
    })),
    confidence,
    matchReason: reasons.join('; '),
    reviewStatus,
    createdAt: options.now.toISOString(),
    updatedAt: options.now.toISOString(),
  };
  return { event, reversedQuoteIds, needsReview };
}

/**
 * Match quotes with stable fixture ids. Pure: it never mutates `quotes` or the
 * production database. All state lives in the supplied registry.
 */
export function matchEventsStable(
  quotes: OddsQuote[],
  options: StableMatchOptions = {},
): StableMatchResult {
  const now = options.now ?? new Date();
  const registry = options.registry ?? new InMemoryAliasRegistry();
  const bucketMs = options.bucketMs ?? DEFAULT_STABLE_TIME_BUCKET_MS;
  const starts = seriesStartByRef(quotes);
  const entries: QuoteEntry[] = [];
  const diagnostics: StableMatchDiagnostics = {
    quotes: quotes.length,
    events: 0,
    resolvedByRef: 0,
    resolvedByKey: 0,
    created: 0,
    conflicts: 0,
    untimedEvents: 0,
    mergedUnknownTournament: 0,
    mergedFuzzyFixtures: 0,
    ambiguousUnknownTournament: 0,
    bySource: {},
  };
  const conflicts: StableMatchResult['conflicts'] = [];
  const conflictedIds = new Set<string>();
  const createdIds = new Set<string>();

  /**
   * Prefer an id that existed before this run as the survivor. Only when every
   * candidate is new does the earliest start (then lowest id) win. This keeps
   * an established `evt2-*` id stable when a later cycle discovers another
   * spelling/reference for the same fixture.
   */
  const pickSurvivor = (candidates: Array<{ id: string; startMs: number }>): string => {
    const existing = candidates.filter((candidate) => !createdIds.has(candidate.id));
    const pool = existing.length > 0 ? existing : candidates;
    pool.sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
    return pool[0]!.id;
  };

  for (const quote of quotes) {
    const sport = sportOf(quote);
    const game = inferEsportsGame(
      quote.raw.metadata?.esportsGame,
      quote.raw.metadata?.league,
      quote.raw.rawEventTitle,
      quote.raw.rawMarketTitle,
    );
    const participants = participantsOf(quote);
    const league = leagueOf(quote);
    const tournament = normalizeTournament(league);
    const ownStart = startTimeOf(quote);
    const startTime = starts.get(refKey(quote.sourceId, quote.raw.externalEventId)) ?? ownStart;
    const placeholder = participants.some((name) => PLACEHOLDER_PARTICIPANT.test(name));
    const keyInfo = stableFixtureKey({
      sourceId: quote.sourceId,
      externalEventId: quote.raw.externalEventId,
      sport,
      game,
      participants,
      startTime,
      tournament,
      placeholder,
    }, bucketMs);

    let canonicalEventId: string;
    let resolvedBy: QuoteEntry['resolvedBy'];
    let conflict = false;

    const refResolved = registry.resolveRef(quote.sourceId, quote.raw.externalEventId);
    if (refResolved) {
      canonicalEventId = refResolved;
      resolvedBy = 'ref';
      diagnostics.resolvedByRef += 1;
      const keyBind = registry.bindKey(keyInfo.key, canonicalEventId, now.toISOString());
      if (keyBind.status === 'conflict') {
        conflict = true;
        diagnostics.conflicts += 1;
        conflictedIds.add(canonicalEventId);
        if (keyBind.conflict) conflictedIds.add(keyBind.conflict.existingCanonicalEventId);
        conflicts.push({
          sourceId: quote.sourceId,
          externalEventId: quote.raw.externalEventId,
          existingCanonicalEventId: keyBind.canonicalEventId,
          attemptedCanonicalEventId: canonicalEventId,
          reason: keyBind.conflict?.reason ?? 'stable key conflict',
        });
      }
    } else {
      const byKey = registry.findEventByKey(keyInfo.key);
      if (byKey) {
        canonicalEventId = registry.resolveId(byKey.id);
        resolvedBy = 'key';
        diagnostics.resolvedByKey += 1;
      } else {
        canonicalEventId = stableFixtureId(keyInfo.key);
        resolvedBy = 'new';
        diagnostics.created += 1;
        createdIds.add(canonicalEventId);
        registry.registerEvent({
          id: canonicalEventId,
          key: keyInfo.key,
          baseKey: keyInfo.baseKey,
          sport,
          game,
          participants,
          tournament,
          startTime,
          createdAt: now.toISOString(),
          mergedInto: null,
          refs: [],
        });
        registry.bindKey(keyInfo.key, canonicalEventId, now.toISOString());
      }
      const bind = registry.bindRef(
        quote.sourceId,
        quote.raw.externalEventId,
        canonicalEventId,
        now.toISOString(),
      );
      if (bind.status === 'conflict') {
        canonicalEventId = bind.canonicalEventId;
        conflict = true;
        resolvedBy = 'ref';
        diagnostics.conflicts += 1;
        conflictedIds.add(canonicalEventId);
        if (bind.conflict) conflictedIds.add(bind.conflict.attemptedCanonicalEventId);
        conflicts.push({
          sourceId: quote.sourceId,
          externalEventId: quote.raw.externalEventId,
          existingCanonicalEventId: bind.canonicalEventId,
          attemptedCanonicalEventId: bind.conflict?.attemptedCanonicalEventId ?? canonicalEventId,
          reason: bind.conflict?.reason ?? 'source ref conflict',
        });
      } else if (bind.status === 'existing') {
        // The ref was bound by an earlier quote in this same batch.
        canonicalEventId = bind.canonicalEventId;
        resolvedBy = 'ref';
        diagnostics.resolvedByRef += 1;
        diagnostics.resolvedByKey = Math.max(0, diagnostics.resolvedByKey - 1);
      }
    }

    diagnostics.bySource[quote.sourceId] = (diagnostics.bySource[quote.sourceId] ?? 0) + 1;
    entries.push({
      quote,
      keyInfo,
      sport,
      game,
      participants,
      startTime,
      league,
      tournament,
      canonicalEventId,
      resolvedBy,
      conflict,
      untimed: !startTime,
    });
    registry.bindKey(keyInfo.key, canonicalEventId, now.toISOString());
  }

  /*
   * Candidate reconciliation.
   *
   * The first pass groups by exact stable key. Venues still write the same
   * fixture differently ("CCT Europe" vs "CCT Contenders European", "Ranked"
   * vs "Ranked ST", "Bilibili" vs "Bilibili Gaming"), and a start a few minutes
   * across an hour boundary lands in the next bucket. Those variants must not
   * become separate `evt2-*` ids in the first cycle.
   *
   * This pass only unions events that agree on sport/game, are within 30
   * minutes, and pass the same orientation-safe participant similarity the
   * current matcher uses. Tournaments must be equal or token-compatible; two
   * clearly different tournaments never merge. The earliest event (then lowest
   * id) survives; every other id becomes an alias. Untimed and conflicted
   * events never enter this pass.
   */
  const reconcileToleranceMs = 30 * 60_000;
  interface ReconcileMeta {
    id: string;
    sport: string;
    game: string | null;
    participants: string[];
    startTime: string;
    startMs: number;
    tournaments: Set<string>;
    tournament: string | null;
    levels: Set<string>;
  }
  const metaById = new Map<string, ReconcileMeta>();
  for (const entry of entries) {
    if (!entry.startTime) continue;
    const id = registry.resolveId(entry.canonicalEventId);
    const existing = metaById.get(id);
    if (!existing) {
      metaById.set(id, {
        id,
        sport: entry.sport,
        game: entry.game,
        participants: entry.participants,
        startTime: entry.startTime,
        startMs: Date.parse(entry.startTime),
        tournaments: new Set([entry.tournament ?? '']),
        tournament: entry.tournament,
        levels: new Set([leagueLevelMarker(entry.league) ?? '']),
      });
      continue;
    }
    existing.tournaments.add(entry.tournament ?? '');
    existing.levels.add(leagueLevelMarker(entry.league) ?? '');
    if (entry.participants.join(' ').length > existing.participants.join(' ').length) {
      existing.participants = entry.participants;
    }
    if (Date.parse(entry.startTime) < existing.startMs) {
      existing.startMs = Date.parse(entry.startTime);
      existing.startTime = entry.startTime;
    }
  }

  const reconcileMetas = [...metaById.values()]
    .filter((meta) =>
      Number.isFinite(meta.startMs) &&
      meta.tournaments.size === 1 &&
      meta.levels.size === 1 &&
      !conflictedIds.has(meta.id),
    )
    .map((meta) => ({
      ...meta,
      tournament: [...meta.tournaments][0] || null,
    }));

  const parent = new Map<string, string>(reconcileMetas.map((meta) => [meta.id, meta.id]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    while (parent.get(id) !== root) {
      const next = parent.get(id)!;
      parent.set(id, root);
      id = next;
    }
    return root;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (let i = 0; i < reconcileMetas.length; i += 1) {
    const a = reconcileMetas[i]!;
    for (let j = i + 1; j < reconcileMetas.length; j += 1) {
      const b = reconcileMetas[j]!;
      if (a.sport !== b.sport || a.game !== b.game) continue;
      if (Math.abs(a.startMs - b.startMs) > reconcileToleranceMs) continue;
      if (!createdIds.has(a.id) && !createdIds.has(b.id)) continue;
      if ([...a.levels][0] !== [...b.levels][0]) continue;
      if (!tournamentsCompatible(a.tournament, b.tournament)) continue;
      if (!participantsCompatible(a.participants, b.participants)) continue;
      union(a.id, b.id);
    }
  }

  const components = new Map<string, ReconcileMeta[]>();
  for (const meta of reconcileMetas) {
    const root = find(meta.id);
    const list = components.get(root) ?? [];
    list.push(meta);
    components.set(root, list);
  }
  for (const component of components.values()) {
    if (component.length < 2) continue;
    component.sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
    const survivor = pickSurvivor(component.map((meta) => ({
      id: meta.id,
      startMs: meta.startMs,
    })));
    for (const info of component) {
      if (info.id === survivor) continue;
      const decision = registry.merge(
        survivor,
        info.id,
        'same fixture within the 30-minute tournament/participant reconciliation window',
        now.toISOString(),
      );
      if (decision) {
        diagnostics.mergedFuzzyFixtures += 1;
        createdIds.add(survivor);
      }
    }
  }
  for (const entry of entries) {
    const resolved = registry.resolveId(entry.canonicalEventId);
    if (resolved !== entry.canonicalEventId) entry.canonicalEventId = resolved;
  }

  /*
   * Unknown-tournament reconciliation.
   *
   * A Polymarket/Kalshi league is often just "CS2" or "League of Legends",
   * which normalises to no tournament at all. If the same timed fixture has
   * exactly one known tournament candidate (allowing the same participant
   * spellings as reconciliation above), the unknown candidate can join it and
   * is marked for review. If several known tournaments are plausible, the
   * unknown source is ambiguous and stays separate: no silent guess.
   *
   * The known id is the survivor. The unknown event becomes an alias, so its
   * source refs keep resolving to the same id even if the known source later
   * disappears.
   */
  /*
   * First, the conservative exact-key pass: if an unknown-tournament quote has
   * exactly one known candidate with the same sport/game/teams/start bucket,
   * attach it. This is what covers "CS2" vs "BLAST Rivals" for the same exact
   * fixture spelling.
   */
  const baseGroups = new Map<string, QuoteEntry[]>();
  for (const entry of entries) {
    const list = baseGroups.get(entry.keyInfo.baseKey) ?? [];
    list.push(entry);
    baseGroups.set(entry.keyInfo.baseKey, list);
  }
  const mergedUnknown = new Set<string>();
  const ambiguousUnknown = new Set<string>();
  for (const group of baseGroups.values()) {
    if (group.some((entry) => !entry.startTime)) continue;
    const levels = new Set(group.map((entry) => leagueLevelMarker(entry.league) ?? ''));
    if (levels.size !== 1) continue;
    const knownIds = new Set<string>();
    const unknownIds = new Set<string>();
    const startById = new Map<string, number>();
    for (const entry of group) {
      const id = registry.resolveId(entry.canonicalEventId);
      if (entry.tournament) knownIds.add(id);
      else unknownIds.add(id);
      const startMs = entry.startTime ? Date.parse(entry.startTime) : Number.NaN;
      const current = startById.get(id);
      if (!current || startMs < current) startById.set(id, startMs);
    }
    if ([...knownIds, ...unknownIds].some((id) => conflictedIds.has(id))) continue;
    if (knownIds.size === 1 && unknownIds.size > 0) {
      const allIds = [...knownIds, ...unknownIds];
      const survivor = pickSurvivor(allIds.map((id) => ({
        id,
        startMs: startById.get(id) ?? Number.POSITIVE_INFINITY,
      })));
      for (const id of allIds) {
        if (id === survivor) continue;
        if (!createdIds.has(survivor) && !createdIds.has(id)) continue;
        const decision = registry.merge(
          survivor,
          id,
          'unknown tournament attached to the only known tournament candidate',
          now.toISOString(),
        );
        if (decision) {
          mergedUnknown.add(survivor);
          createdIds.add(survivor);
          diagnostics.mergedUnknownTournament += 1;
        }
      }
    } else if (knownIds.size > 1 && unknownIds.size > 0) {
      for (const id of unknownIds) ambiguousUnknown.add(id);
      diagnostics.ambiguousUnknownTournament += unknownIds.size;
    }
  }
  for (const entry of entries) {
    const resolved = registry.resolveId(entry.canonicalEventId);
    if (resolved !== entry.canonicalEventId) entry.canonicalEventId = resolved;
  }

  /*
   * Second, the fuzzy pass for the same unknown/known decision when the
   * participant spellings differ ("Bilibili" vs "Bilibili Gaming") or the
   * sources land in adjacent start buckets.
   */
  interface UnknownMeta {
    id: string;
    sport: string;
    game: string | null;
    participants: string[];
    startMs: number;
    tournaments: Set<string>;
    levels: Set<string>;
  }
  const unknownMetaById = new Map<string, UnknownMeta>();
  for (const entry of entries) {
    if (!entry.startTime) continue;
    const id = registry.resolveId(entry.canonicalEventId);
    const existing = unknownMetaById.get(id);
    if (!existing) {
      unknownMetaById.set(id, {
        id,
        sport: entry.sport,
        game: entry.game,
        participants: entry.participants,
        startMs: Date.parse(entry.startTime),
        tournaments: new Set([entry.tournament ?? '']),
        levels: new Set([leagueLevelMarker(entry.league) ?? '']),
      });
      continue;
    }
    existing.tournaments.add(entry.tournament ?? '');
    existing.levels.add(leagueLevelMarker(entry.league) ?? '');
    if (entry.participants.join(' ').length > existing.participants.join(' ').length) {
      existing.participants = entry.participants;
    }
    existing.startMs = Math.min(existing.startMs, Date.parse(entry.startTime));
  }

  const metaList = [...unknownMetaById.values()].filter(
    (meta) =>
      Number.isFinite(meta.startMs) &&
      meta.tournaments.size === 1 &&
      meta.levels.size === 1,
  );
  const knownMetas = metaList.filter((meta) => [...meta.tournaments][0] !== '');
  for (const unknown of metaList) {
    if ([...unknown.tournaments][0] !== '') continue;
    if (conflictedIds.has(unknown.id)) continue;
    const candidates = knownMetas.filter((known) =>
      !conflictedIds.has(known.id) &&
      known.sport === unknown.sport &&
      known.game === unknown.game &&
      Math.abs(known.startMs - unknown.startMs) <= reconcileToleranceMs &&
      [...known.levels][0] === [...unknown.levels][0] &&
      participantsCompatible(known.participants, unknown.participants),
    );
    if (candidates.length === 0) continue;
    const byTournament = new Map<string, UnknownMeta[]>();
    for (const candidate of candidates) {
      const tournament = [...candidate.tournaments][0]!;
      const list = byTournament.get(tournament) ?? [];
      list.push(candidate);
      byTournament.set(tournament, list);
    }
    if (byTournament.size !== 1) {
      ambiguousUnknown.add(unknown.id);
      diagnostics.ambiguousUnknownTournament += 1;
      continue;
    }
    const sameTournament = [...byTournament.values()][0]!;
    const candidatesPool = [
      { id: unknown.id, startMs: unknown.startMs },
      ...sameTournament.map((candidate) => ({
        id: candidate.id,
        startMs: candidate.startMs,
      })),
    ];
    const survivor = pickSurvivor(candidatesPool);
    if (!candidatesPool.some((candidate) => createdIds.has(candidate.id))) continue;
    for (const candidate of candidatesPool) {
      if (candidate.id === survivor) continue;
      const decision = registry.merge(
        survivor,
        candidate.id,
        'unknown tournament attached to the only known tournament candidate',
        now.toISOString(),
      );
      if (decision) {
        mergedUnknown.add(survivor);
        createdIds.add(survivor);
        diagnostics.mergedUnknownTournament += 1;
      }
    }
  }
  for (const entry of entries) {
    const resolved = registry.resolveId(entry.canonicalEventId);
    if (resolved !== entry.canonicalEventId) entry.canonicalEventId = resolved;
  }

  const byEvent = new Map<string, QuoteEntry[]>();
  for (const entry of entries) {
    const id = registry.resolveId(entry.canonicalEventId);
    entry.canonicalEventId = id;
    const list = byEvent.get(id) ?? [];
    list.push(entry);
    byEvent.set(id, list);
  }

  const assignment = new Map<string, string>();
  const reversedQuoteIds = new Set<string>();
  const eventKeys = new Map<string, string>();
  const unknownTournamentEventIds: string[] = [];
  const events: CanonicalEvent[] = [];
  let needsReview = 0;

  for (const [id, members] of byEvent) {
    const conflicted = members.some((entry) => entry.conflict);
    const created = makeEvent(id, members, {
      now,
      reviews: options.reviews,
      contractMergedUnknown: mergedUnknown.has(id),
      ambiguousUnknown: ambiguousUnknown.has(id) || members.some((entry) => ambiguousUnknown.has(entry.canonicalEventId)),
      conflict: conflicted,
    });
    events.push(created.event);
    if (created.needsReview || created.event.reviewStatus === 'needs_review') needsReview += 1;
    for (const quoteId of created.reversedQuoteIds) reversedQuoteIds.add(quoteId);
    for (const entry of members) assignment.set(entry.quote.id, id);
    const key = members.find((entry) => !entry.keyInfo.locked)?.keyInfo.key
      ?? members[0]!.keyInfo.key;
    eventKeys.set(id, key);
    if (!members.some((entry) => entry.tournament)) unknownTournamentEventIds.push(id);
  }

  diagnostics.events = events.length;
  diagnostics.untimedEvents = events.filter((event) => event.startTime === null).length;

  return {
    events,
    assignment,
    reversedQuoteIds,
    needsReview,
    diagnostics,
    eventKeys,
    unknownTournamentEventIds,
    conflicts,
  };
}
