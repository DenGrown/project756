import { canonicalName } from '../normalization/normalize.js';
import { stableId } from './eventMatcher.js';

/**
 * Stable fixture identity for the `CANONICAL_ID_STABLE` prototype.
 *
 * The current matcher derives `evt-*` from a *cluster* of source candidates.
 * Adding or losing one source can therefore change the key and the id. This
 * module derives a key from the fixture itself:
 *
 *   sport | game | sorted teams | start bucket | normalised tournament
 *
 * It is deliberately pure and source-set independent. The alias registry in
 * `canonicalAliases.ts` is the second half of the hybrid: once a source ref has
 * been seen, it keeps resolving to the same canonical id even if the other
 * sources (or their exact tournament spelling/start bucket) change.
 *
 * The prototype uses the `evt2-` prefix so old and new ids can never collide
 * and a shadow run can tell them apart without a schema change.
 */

export const STABLE_ID_PREFIX = 'evt2';

/** Default start-time bucket. The plan discusses 30/60/90 minutes. */
export const DEFAULT_STABLE_TIME_BUCKET_MS = 60 * 60_000;

export interface StableFixtureInput {
  sourceId: string;
  externalEventId: string;
  sport: string;
  game: string | null;
  participants: string[];
  startTime: string | null;
  tournament: string | null;
  placeholder?: boolean;
}

export interface StableFixtureKey {
  /** Identity without the tournament discriminator. */
  baseKey: string;
  /** Full key used for the `evt2-*` hash. */
  key: string;
  sport: string;
  game: string | null;
  teams: string[];
  startBucket: string;
  startTime: string | null;
  tournament: string | null;
  hasStartTime: boolean;
  /** A key that must never be merged automatically (untimed/placeholder). */
  locked: boolean;
}

function stripDiacritics(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/** Generic tournament/stage noise that must not split one fixture. */
const TOURNAMENT_NOISE: RegExp[] = [
  /\bbest\s*of\s*\d+\b/g,
  /\bbo\s*\d+\b/g,
  /\b(?:map|game|match)\s*\d+\b/g,
  /\bgroup\s*stage\b/g,
  /\bstage\b/g,
  /\bgroup(?:\s+[a-z0-9]+)?\b/g,
  /\b(?:upper|lower)\s+bracket\b/g,
  /\bbracket\b/g,
  /\bplay[\s-]?in\b/g,
  /\bplayoffs?\b/g,
  /\b(?:semi|quarter)[\s-]?finals?\b/g,
  /\bgrand\s+finals?\b/g,
  /\bfinals?\b/g,
  /\bregular\s+season\b/g,
  /\bseason\b/g,
  /\bsplit\b/g,
  /\b(?:week|day|round)\s*\d+\b/g,
  /\bseries(?:\s*#?\s*\d+)?\b/g,
  /\bepisode\s*\d+\b/g,
  /\bs\s*\d+\b/g,
  /\b(?:fall|spring|summer|winter)\b/g,
  /\b(?:tier|t)\s*[1-3]\b/g,
  /\b(?:19|20)\d{2}\b/g,
  /\b(?:i|ii|iii|iv|v|vi|vii|viii|ix|x)\b/g,
  /\besports?\b/g,
  /\bcyber(?:sport)?\b/g,
];

const GAME_NAME =
  /\b(?:counter[\s-]?strike(?:\s*2)?|cs\s*2|cs\s*go|dota(?:\s*2|-2)?|league\s+of\s+legends|lol|valorant|rainbow\s+six|r6|overwatch)\b/g;

/** BetBy-style category prefix, e.g. "international-3 / blast-rivals". */
const CATEGORY_PREFIX = /^international[\s-]*\d+\s+/;

/**
 * Curated spellings where the generic cleaner still leaves two tokens. Keep
 * this list short and observable; anything not covered simply stays a separate
 * candidate until an alias/review decision exists.
 */
const TOURNAMENT_ALIASES: Record<string, string> = {
  'world championship': 'worlds',
  'world championship finals': 'worlds',
  worlds: 'worlds',
  'the international': 'the international',
  '1w essence': 'essence',
  essence: 'essence',
};

function normalizeTournamentTokens(text: string): string {
  const tokens = text
    .replace(/\bdiv\b/g, 'division')
    .replace(/\beu\b/g, 'europe')
    .replace(/\bsa\b/g, 'south america')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  // A trailing edition number is noise ("Asgard Championship 2",
  // "Elisa Open Suomi 14") unless it belongs to a division/tier.
  if (tokens.length > 1) {
    const last = tokens[tokens.length - 1]!;
    const previous = tokens[tokens.length - 2]!;
    if (/^\d+$/.test(last) && !['division', 'tier', 'stage', 'group'].includes(previous)) {
      tokens.pop();
    }
  }
  return tokens.sort().join(' ');
}

/**
 * Normalise a tournament/league into a stable discriminator.
 *
 * The same event is written as "CS 2. BLAST Rivals. Group Stage. Bo3",
 * "BLAST Rivals Fall 2026" and "international-3 / blast-rivals-fall-2026-t1".
 * Game names, stage words, format words, split names and editions are removed;
 * meaningful tournament words (BLAST, Rivals, DreamLeague, Division 2) stay.
 *
 * Null/empty means "the venue did not name a tournament". The matcher treats
 * that as unknown, not as a tournament that matches everything.
 */
export function normalizeTournament(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  let text = stripDiacritics(value).toLowerCase();
  text = text.replace(/&/g, ' and ');
  text = text.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  text = text.replace(CATEGORY_PREFIX, ' ');
  text = text.replace(GAME_NAME, ' ');
  for (const pattern of TOURNAMENT_NOISE) text = text.replace(pattern, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  const alias = TOURNAMENT_ALIASES[text];
  if (alias) return alias;
  text = normalizeTournamentTokens(text);
  if (!text) return null;
  return TOURNAMENT_ALIASES[text] ?? text;
}

/**
 * Team token used only in the *stable* key. The existing matcher keeps its own
 * fuzzy rules; this is intentionally stricter and deterministic.
 *
 * A leading "Team" is generic noise across books ("Team Falcons" vs "Falcons").
 */
export function stableTeamName(value: string): string {
  return canonicalName(value)
    .replace(/^team\s+/, '')
    .replace(/\s+gaming$/, '')
    .trim();
}

export function stableFixtureTimeBucket(
  startTime: string | null,
  bucketMs: number = DEFAULT_STABLE_TIME_BUCKET_MS,
): { bucket: string; hasStartTime: boolean } {
  if (!startTime) return { bucket: 'na', hasStartTime: false };
  const ms = Date.parse(startTime);
  if (!Number.isFinite(ms)) return { bucket: 'na', hasStartTime: false };
  const width = Number.isFinite(bucketMs) && bucketMs > 0
    ? bucketMs
    : DEFAULT_STABLE_TIME_BUCKET_MS;
  return { bucket: String(Math.floor(ms / width)), hasStartTime: true };
}

/**
 * Build the source-set-independent fixture key.
 *
 * `locked` keys (untimed or placeholder participants) carry the source ref, so
 * two venues are never auto-merged on a missing start time. A ref/alias or a
 * human review is required to join them.
 */
export function stableFixtureKey(
  input: StableFixtureInput,
  bucketMs: number = DEFAULT_STABLE_TIME_BUCKET_MS,
): StableFixtureKey {
  const teams = input.participants
    .map(stableTeamName)
    .filter(Boolean)
    .sort();
  const { bucket, hasStartTime } = stableFixtureTimeBucket(input.startTime, bucketMs);
  const placeholder = input.placeholder === true;
  const unresolved = teams.length !== 2;
  const locked = placeholder || unresolved || !hasStartTime;

  const baseKey = [
    'fixture',
    `sport=${input.sport || 'unknown'}`,
    `game=${input.game ?? 'unknown'}`,
    `teams=${teams.join('~') || 'unknown'}`,
    `start=${bucket}`,
  ].join('|');

  const key = locked
    ? `${baseKey}|lock=${input.sourceId}:${input.externalEventId}`
    : `${baseKey}|tournament=${input.tournament ?? 'unknown'}`;

  return {
    baseKey,
    key,
    sport: input.sport || 'unknown',
    game: input.game,
    teams,
    startBucket: bucket,
    startTime: input.startTime,
    tournament: input.tournament,
    hasStartTime,
    locked,
  };
}

/** Deterministic canonical id for a stable key. */
export function stableFixtureId(key: string): string {
  return stableId(STABLE_ID_PREFIX, key);
}
