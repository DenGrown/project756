import type { CanonicalEvent, OddsQuote } from '../domain/types.js';
import {
  canonicalName,
  nameMatchScore,
  normalizeName,
  splitParticipants,
} from '../normalization/normalize.js';
import { config } from '../config.js';

/**
 * Cross-venue fixture merging thresholds.
 *
 * MERGE_MIN_SIMILARITY accepts an exact participant and a single distinctive
 * token ("Salzburg" vs "Red Bull Salzburg" scores 0.7) but rejects two
 * different clubs that merely share a city token ("Manchester United" vs
 * "Manchester City" scores 0).
 *
 * MERGE_MAX_TIME_DIFF_MS refuses to merge starts more than 30 minutes apart,
 * so a second match between the same teams does not create false arbitrage.
 */
const MERGE_MIN_SIMILARITY = 0.7;
/**
 * Two venues rarely disagree by more than a few minutes; the old 30-minute
 * window was wide enough to merge a senior fixture with its U19 game that
 * kicked off half an hour earlier (same teams, same city), and the best prices
 * of two different matches then added up to a fake +35%.
 */
const MERGE_MAX_TIME_DIFF_MS = 15 * 60_000;

/**
 * Cross-venue event matching.
 *
 * We deliberately do NOT rely on title similarity alone. An event is identified
 * by the pair of canonical participant names plus the start time window; the
 * sport must also agree. Similarity is only a tie-breaker, and every match
 * carries a confidence and a reason so a human can review the doubtful ones.
 */

export interface MatchResult {
  events: CanonicalEvent[];
  /** Quote id -> canonical event id. */
  assignment: Map<string, string>;
  /**
   * Quotes whose venue lists the two teams in the opposite order to the
   * canonical event. Their home/away roles must be swapped before the engine
   * pairs them, or the same team would be covered twice.
   */
  reversedQuoteIds: Set<string>;
  needsReview: number;
}

export type MatchReviewDecision = 'confirmed' | 'rejected';

/**
 * Load persistent human review decisions.
 *
 * Reviews are keyed by canonical event id. The database module is imported
 * lazily so pure matching unit tests never touch SQLite. Missing tables (for
 * example a partially initialized runtime database) degrade to "no overrides"
 * instead of failing the cycle.
 */
export async function loadMatchReviews(): Promise<Map<string, MatchReviewDecision>> {
  const reviews = new Map<string, MatchReviewDecision>();
  try {
    const { getDb } = await import('../db/index.js');
    const rows = getDb()
      .prepare(
        'SELECT canonical_event_id, decision FROM event_match_reviews ORDER BY created_at ASC, id ASC',
      )
      .all() as Array<{ canonical_event_id: string; decision: string }>;
    for (const row of rows) {
      if (row.decision === 'confirmed' || row.decision === 'rejected') {
        reviews.set(row.canonical_event_id, row.decision);
      }
    }
  } catch {
    // The table does not exist yet (or the DB is not initialized).
  }
  return reviews;
}

/** Stable, deterministic id from a key string. */
export function stableId(prefix: string, key: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < key.length; i++) {
    const ch = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  const a = (h2 >>> 0).toString(16).padStart(8, '0');
  const b = (h1 >>> 0).toString(16).padStart(8, '0');
  return `${prefix}-${a}${b}`;
}

interface Candidate {
  key: string;
  sport: string;
  participants: string[];
  startTime: string | null;
  league: string | null;
  titles: Set<string>;
  refs: Map<string, { sourceId: string; externalEventId: string }>;
  quotes: OddsQuote[];
}

/** Extract a start time from quote metadata if the venue supplied one. */
function startTimeOf(quote: OddsQuote): string | null {
  const raw = quote.raw.metadata?.startTime;
  if (typeof raw === 'string') {
    const t = Date.parse(raw);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return null;
}

function sportOf(quote: OddsQuote): string {
  const raw = quote.raw.metadata?.sport;
  return typeof raw === 'string' && raw ? raw.toLowerCase() : 'unknown';
}

/**
 * Similarity in [0,1] between two participant name sets, irrespective of
 * order. Used only for display/diagnostics; the merge pass is stricter because
 * a swapped pair's home/away betting roles must not be treated as identical.
 */
export function participantSimilarity(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const bs = new Set(b.map(normalizeName));
  let matched = 0;
  for (const name of a) {
    if (bs.has(normalizeName(name))) matched += 1;
  }
  return matched / Math.max(a.length, b.length);
}

/**
 * Build canonical events and assign every quote to one.
 *
 * `reviews` carries persistent human decisions (confirmed/rejected) keyed by
 * canonical event id. When omitted, matching is purely automatic.
 */
export function matchEvents(
  quotes: OddsQuote[],
  reviews?: Map<string, MatchReviewDecision>,
): MatchResult {
  const candidates = new Map<string, Candidate>();

  for (const quote of quotes) {
    const sport = sportOf(quote);
    const title = quote.raw.rawEventTitle;

    // Prefer explicit participants from the venue; fall back to the title.
    const parts = splitParticipants(title);
    const participants =
      parts.length === 2 ? parts.map(canonicalName) : [canonicalName(title)];

    const startTime = startTimeOf(quote);
    const leagueRaw = quote.raw.metadata?.league;
    const league = typeof leagueRaw === 'string' ? leagueRaw : null;

    // A half-hour bucket avoids collapsing consecutive games from one team;
    // adjacent buckets can still be joined in the explicit merge pass below.
    const bucket = startTime ? Math.floor(Date.parse(startTime) / MERGE_MAX_TIME_DIFF_MS) : 'na';
    /*
     * A placeholder bracket ("Home - Away") must never share a candidate with
     * another placeholder from a different venue or competition: the engine
     * would otherwise compare two unrelated unfinished ties. The source's own
     * event id keeps each one isolated while staying stable across cycles.
     */
    const placeholder = participants.some((name) => PLACEHOLDER_PARTICIPANT.test(name));
    const key = placeholder
      ? `${sport}|${participants.join('~')}|${bucket}|${quote.sourceId}:${quote.raw.externalEventId}`
      : `${sport}|${participants.join('~')}|${bucket}`;

    let candidate = candidates.get(key);
    if (!candidate) {
      candidate = {
        key,
        sport,
        participants,
        startTime,
        league,
        titles: new Set<string>(),
        refs: new Map(),
        quotes: [],
      };
      candidates.set(key, candidate);
    }

    if (!candidate.startTime && startTime) candidate.startTime = startTime;
    if (!candidate.league && league) candidate.league = league;
    candidate.titles.add(title);
    candidate.refs.set(quote.sourceId, {
      sourceId: quote.sourceId,
      externalEventId: quote.raw.externalEventId,
    });
    candidate.quotes.push(quote);
  }

  const assignment = new Map<string, string>();
  const reversedQuoteIds = new Set<string>();
  const events: CanonicalEvent[] = [];
  let needsReview = 0;
  const nowIso = new Date().toISOString();

  /*
   * Merge pass.
   *
   * Bucketing by the exact participant key is too strict for cross-venue work:
   * the same fixture is written "Lyon vs Crystal Palace" on one venue and
   * "Olympique Lyonnais vs. Crystal Palace FC" on another. We union candidates
   * whose participant pairs clearly describe the same fixture (same sport, a
   * close start time and a high name similarity), then treat each cluster as
   * one canonical event.
   */
  const list = [...candidates.values()];
  const parent = list.map((_, i) => i);
  const find = (x: number): number => {
    let root = x;
    while (parent[root] !== root) root = parent[root]!;
    while (parent[x] !== root) {
      const next = parent[x]!;
      parent[x] = root;
      x = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  /*
   * Candidates can only merge within the same sport, so group indices by sport
   * first. This keeps the pairwise pass O(sum of n_s^2) instead of O(N^2) when
   * the pipeline carries many football fixtures plus a smaller set of
   * basketball/tennis/esports books.
   */
  const bySport = new Map<string, number[]>();
  list.forEach((candidate, index) => {
    const bucket = bySport.get(candidate.sport) ?? [];
    bucket.push(index);
    bySport.set(candidate.sport, bucket);
  });

  for (const indices of bySport.values()) {
    /*
     * Two-pointer window over start time. A pair more than
     * MERGE_MAX_TIME_SHIFT_MS apart can never merge, so there is no reason to
     * run name similarity on it. Without this, a few thousand fixtures produce
     * millions of pointless comparisons and block the whole process.
     */
    const timed = indices
      .filter((index) => list[index]!.startTime)
      .sort((a, b) => Date.parse(list[a]!.startTime!) - Date.parse(list[b]!.startTime!));
    const untimed = indices.filter((index) => !list[index]!.startTime);

    for (let a = 0; a < timed.length; a += 1) {
      const i = timed[a]!;
      const startI = Date.parse(list[i]!.startTime!);
      for (let b = a + 1; b < timed.length; b += 1) {
        const j = timed[b]!;
        const startJ = Date.parse(list[j]!.startTime!);
        if (startJ - startI > MERGE_MAX_TIME_DIFF_MS) break;
        if (eventPairSimilarity(list[i]!, list[j]!) >= MERGE_MIN_SIMILARITY) {
          union(i, j);
        }
      }
    }

    // Candidates without a start time can only match each other (the matcher
    // refuses to merge a timed with an untimed fixture), so keep that tiny
    // quadratic pass separate.
    for (let a = 0; a < untimed.length; a += 1) {
      for (let b = a + 1; b < untimed.length; b += 1) {
        const i = untimed[a]!;
        const j = untimed[b]!;
        if (eventPairSimilarity(list[i]!, list[j]!) >= MERGE_MIN_SIMILARITY) {
          union(i, j);
        }
      }
    }
  }
  const clusters = new Map<number, Candidate[]>();
  list.forEach((candidate, index) => {
    const root = find(index);
    const bucket = clusters.get(root) ?? [];
    bucket.push(candidate);
    clusters.set(root, bucket);
  });

  for (const members of clusters.values()) {
    const merged = mergeCandidates(members);
    const id = stableId('evt', merged.key);
    const sourceCount = merged.refs.size;

    /*
     * A member can list the same two teams in the opposite order ("G2 HEL vs
     * Rising Bees" against "Vitality Rising Bees vs G2 HEL"). The engine can
     * pair such a venue safely because every leg carries the real team name,
     * but only after its home/away roles are swapped to the canonical order;
     * the swap is recorded here and applied by the pipeline.
     */
    let reversedMembers = 0;
    for (const member of members) {
      if (!listsTeamsReversed(member.participants, merged.participants)) continue;
      reversedMembers += 1;
      for (const quote of member.quotes) reversedQuoteIds.add(quote.id);
    }

    // A cluster is "fuzzy" when any two of its members matched on less than an
    // exact name (e.g. "Salzburg" vs "Red Bull Salzburg"). Such a match is
    // plausible but never auto-accepted.
    let isFuzzy = false;
    if (members.length > 1) {
      for (let a = 0; a < members.length && !isFuzzy; a += 1) {
        for (let b = a + 1; b < members.length; b += 1) {
          if (eventPairSimilarity(members[a]!, members[b]!) < 0.85) {
            isFuzzy = true;
            break;
          }
        }
      }
    }

    // Confidence model:
    //   - two resolvable participants: strong
    //   - one or both unresolved: weak, must be reviewed
    //   - multi-source corroboration: bonus
    let confidence: number;
    let reason: string;

    if (merged.participants.length === 2) {
      confidence = 0.82;
      reason = `Participants resolved to "${merged.participants.join('" vs "')}"`;
    } else {
      confidence = 0.5;
      reason = 'Could not split the title into two participants; matched on the full title';
    }

    if (sourceCount >= 2) {
      confidence += Math.min(0.15, 0.05 * (sourceCount - 1));
      reason += `; corroborated by ${sourceCount} sources`;
    }
    if (members.length > 1) {
      reason += `; merged ${members.length} participant spellings`;
    }
    if (reversedMembers > 0) {
      reason += `; ${reversedMembers} venue(s) list the teams in the opposite order`;
    }
    if (isFuzzy) {
      // A single-token match ("Salzburg" vs "Red Bull Salzburg") is plausible
      // but not certain, so it can never auto-accept.
      confidence = Math.min(confidence, 0.84);
      reason += '; fuzzy participant match, needs review';
    }
    if (merged.startTime) {
      reason += `; start ${merged.startTime}`;
    }
    confidence = Math.min(1, Number(confidence.toFixed(2)));

    let reviewStatus: CanonicalEvent['reviewStatus'];
    const review = reviews?.get(id);
    if (review === 'confirmed') {
      // A human confirmed the pairing: trust it fully, regardless of how the
      // automatic confidence model scored the name similarity.
      confidence = 1;
      reviewStatus = 'confirmed';
      reason += '; human review confirmed';
    } else if (review === 'rejected') {
      reviewStatus = 'rejected';
      reason += '; human review rejected';
    } else if (confidence >= config.matching.autoAcceptConfidence) {
      reviewStatus = 'auto';
    } else {
      reviewStatus = 'needs_review';
      needsReview += 1;
    }

    const event: CanonicalEvent = {
      id,
      sport: merged.sport,
      participants: merged.participants,
      titles: [...merged.titles],
      startTime: merged.startTime,
      league: merged.league,
      externalRefs: [...merged.refs.values()].map((r) => ({
        sourceId: r.sourceId as CanonicalEvent['externalRefs'][number]['sourceId'],
        externalEventId: r.externalEventId,
      })),
      confidence,
      matchReason: reason,
      reviewStatus,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    events.push(event);
    for (const quote of merged.quotes) assignment.set(quote.id, id);
  }

  return { events, assignment, reversedQuoteIds, needsReview };
}

/**
 * How confidently two candidate events describe the same fixture, in [0,1].
 * Requires the same sport, two resolvable participants, a close start time and
 * a strong name similarity. Zero means "do not merge".
 */
/**
 * Age/gender level markers that make two fixtures with the same team names
 * different competitions: "Eyupspor - Kasimpasa" (senior) and the same clubs in
 * "U19 Elit Ligi A" are not the same match, even at the same kickoff.
 * Only an explicit level on one side and a different one on the other blocks a
 * merge; differing league spellings alone are handled by the time window.
 */
function levelMarker(league: string | null): string | null {
  if (!league) return null;
  const text = league.toLowerCase();
  const age = /\b(?:u|under)[\s-]?(\d{2})\b/.exec(text);
  if (age) return `u${age[1]}`;
  if (/\b(?:women|ladies|female|w)\b/.test(text)) return 'women';
  if (/\breserves?\b|\bii\b|\bb\b/.test(text)) return 'reserves';
  return null;
}

function levelsDiffer(a: string | null, b: string | null): boolean {
  const left = levelMarker(a);
  const right = levelMarker(b);
  /*
   * A missing level is not evidence that the fixtures are the same. Adult
   * "Liiga" vs "U20 SM-sarja" are different games even when the teams and the
   * 15-minute window match; merging them mixed adult P1 with junior P1 and
   * produced a fake 11% hockey arb.
   */
  if (left === null && right === null) return false;
  return left !== right;
}

/**
 * Team-statistics "events" that some books publish next to the fixture with the
 * same clubs and kickoff ("Yellow Cards A - Yellow Cards B", "A (corners) - B
 * (corners)"). They are a different market and must never merge with the match.
 */
const STAT_MARKER =
  /\((?:corners?|fouls?|throw-?ins?|shots?(?: on target)?|offsides?|cards?|yellow|red|saves?|goals?|post|crossbar|possession)\)|^(?:yellow cards?|corners?|fouls?|throw-?ins?|shots?|offsides?|cards?|saves?)\b/i;

function isStatisticsCandidate(candidate: Candidate): boolean {
  if (candidate.league && /statistic|статистик/i.test(candidate.league)) return true;
  for (const title of candidate.titles) {
    if (STAT_MARKER.test(title)) return true;
  }
  return false;
}

/** "Home - Away", "Team 1 - TBD": an unfinished bracket, not a fixture. */
const PLACEHOLDER_PARTICIPANT = /^(?:home|away|team\s*[12]|tbd|tba|player\s*[12]|участник\s*[12]|хозяева|гости)$/i;

function isPlaceholderCandidate(candidate: Candidate): boolean {
  return candidate.participants.some((name) => PLACEHOLDER_PARTICIPANT.test(name));
}

function eventPairSimilarity(a: Candidate, b: Candidate): number {
  if (a.sport !== b.sport) return 0;
  if (a.participants.length !== 2 || b.participants.length !== 2) return 0;
  if (levelsDiffer(a.league, b.league)) return 0;
  if (isStatisticsCandidate(a) !== isStatisticsCandidate(b)) return 0;
  if (isPlaceholderCandidate(a) || isPlaceholderCandidate(b)) return 0;

  const direct = Math.min(
    nameMatchScore(a.participants[0]!, b.participants[0]!),
    nameMatchScore(a.participants[1]!, b.participants[1]!),
  );
  const reversed = Math.min(
    nameMatchScore(a.participants[0]!, b.participants[1]!),
    nameMatchScore(a.participants[1]!, b.participants[0]!),
  );

  /*
   * Venues disagree on home/away order for the same fixture ("G2 HEL vs Rising
   * Bees" is "Vitality Rising Bees vs G2 HEL" on another book). Both orders
   * matching means the two names are similar enough to fit either way, so the
   * orientation is ambiguous and no merge is safe. Exactly one orientation
   * matching is a normal merge, in that order.
   */
  const directOk = direct >= MERGE_MIN_SIMILARITY;
  const reversedOk = reversed >= MERGE_MIN_SIMILARITY;
  if (directOk === reversedOk) return 0;
  const similarity = directOk ? direct : reversed;

  if (a.startTime && b.startTime) {
    const diff = Math.abs(Date.parse(a.startTime) - Date.parse(b.startTime));
    if (!Number.isFinite(diff) || diff > MERGE_MAX_TIME_DIFF_MS) return 0;
    return similarity;
  }

  // Without a start time on both sides only an exact match is safe, and
  // those already share a bucket; never fuse a fuzzy pair on no evidence.
  return 0;
}

/**
 * Does a member list the same two teams in the opposite order to the canonical
 * event? Used to decide which quotes need their home/away roles swapped.
 */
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
  return reversed >= MERGE_MIN_SIMILARITY && reversed > direct;
}

/** Fuse a cluster of candidates into one, preferring the most specific names. */
function mergeCandidates(members: Candidate[]): Candidate {
  if (members.length === 1) return members[0]!;

  let best = members[0]!;
  let bestLength = best.participants.join(' ').length;
  for (const member of members) {
    const length = member.participants.join(' ').length;
    if (length > bestLength) {
      best = member;
      bestLength = length;
    }
  }

  const titles = new Set<string>();
  const refs = new Map<string, { sourceId: string; externalEventId: string }>();
  const quotes: OddsQuote[] = [];
  for (const member of members) {
    for (const title of member.titles) titles.add(title);
    for (const [key, value] of member.refs) if (!refs.has(key)) refs.set(key, value);
    quotes.push(...member.quotes);
  }

  return {
    // Deterministic and unique per cluster; a single-member cluster keeps its
    // original key, so existing event ids are unchanged.
    key: members.map((m) => m.key).sort().join('#'),
    sport: best.sport,
    participants: best.participants,
    startTime: members.find((m) => m.startTime)?.startTime ?? null,
    league: members.find((m) => m.league)?.league ?? null,
    titles,
    refs,
    quotes,
  };
}
