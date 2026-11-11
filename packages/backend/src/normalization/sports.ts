import type { RawQuote } from '../domain/types.js';

/** Explicit set of recognized sports; unrecognized slugs need review before use. */
const SPORTS: Readonly<Record<string, string>> = {
  soccer: 'soccer', football: 'soccer', 'association-football': 'soccer',
  // Many venues call their soccer product simply "football"; American football
  // is kept as a distinct slug so the two never collapse into one event pool.
  basketball: 'basketball', baseball: 'baseball', tennis: 'tennis',
  'table-tennis': 'table-tennis', tabletennis: 'table-tennis',
  hockey: 'ice-hockey', 'ice-hockey': 'ice-hockey', icehockey: 'ice-hockey',
  'american-football': 'american-football', americanfootball: 'american-football',
  cricket: 'cricket', rugby: 'rugby', 'rugby-union': 'rugby', 'rugby-league': 'rugby',
  volleyball: 'volleyball', handball: 'handball', badminton: 'badminton',
  darts: 'darts', boxing: 'boxing',
  'mixed-martial-arts': 'mixed-martial-arts', mma: 'mixed-martial-arts',
  ufc: 'mixed-martial-arts', bellator: 'mixed-martial-arts', pfl: 'mixed-martial-arts',
  snooker: 'snooker', billiards: 'snooker',
  cycling: 'cycling', 'formula-1': 'formula-1', f1: 'formula-1',
  motorsport: 'motorsport', golf: 'golf',
  waterpolo: 'waterpolo', 'water-polo': 'waterpolo', futsal: 'futsal',
  // Competitive esports. Individual titles resolve to the shared esports pool
  // so a LoL fixture on one venue can meet a LoL fixture on another.
  esports: 'esports', esport: 'esports', 'e-sports': 'esports',
  cs2: 'esports', csgo: 'esports', 'counter-strike': 'esports',
  'counter-strike-2': 'esports', 'esport-valorant': 'esports',
  lol: 'esports', 'league-of-legends': 'esports',
  dota: 'esports', dota2: 'esports', 'dota-2': 'esports', valorant: 'esports',
  crossfire: 'esports', 'rocket-league': 'esports', rocketleague: 'esports',
  'rainbow-six': 'esports', r6: 'esports', 'rainbow-six-siege': 'esports',
  mlbb: 'esports', 'mobile-legends': 'esports', overwatch: 'esports',
  'call-of-duty': 'esports', cod: 'esports', starcraft: 'esports',
  'starcraft-2': 'esports', pubg: 'esports',
};

/**
 * Normalize a venue's sport label to our canonical slug.
 *
 * Venues write "ice hockey", "ice_hockey" and "ice-hockey" for the same
 * product, so whitespace and underscores are treated as hyphens before lookup.
 */
export function canonicalSport(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase().replace(/[\s_]+/g, '-');
  return SPORTS[key] ?? null;
}

export function isVirtualSport(sport: unknown): boolean {
  return typeof sport === 'string' && /^(?:e-?soccer|e-?basketball|e-?cricket|efootball|fc-?\d+|virtual(?:-.*)?)$/i.test(sport.trim());
}

/**
 * Is this canonical sport inside the configured scope?
 *
 * An empty list or `all` keeps the legacy behaviour. Individual adapters use
 * the same predicate so they can avoid fetching an entire all-sports book when
 * the product only needs one discipline.
 */
export function sportEnabled(sport: unknown, enabled: readonly string[]): boolean {
  if (enabled.length === 0 || enabled.includes('all')) return true;
  const canonical = canonicalSport(sport);
  if (!canonical) return false;
  return enabled.some((value) => value === 'all' || canonicalSport(value) === canonical);
}

/** True when the configured scope contains esports and no other discipline. */
export function esportsOnly(enabled: readonly string[]): boolean {
  return enabled.length > 0 &&
    !enabled.includes('all') &&
    enabled.every((value) => canonicalSport(value) === 'esports');
}

/**
 * Which playable esports discipline a quote belongs to. This is deliberately
 * inferred from the venue's own game slug, league and title, because sources
 * expose the field in different places (BetBy metadata, Kalshi series,
 * Polymarket league, bookmaker tournament names).
 */
export function inferEsportsGame(...values: unknown[]): string | null {
  const text = values
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase();
  if (!text) return null;
  if (/\bcs2\b|counter[-_ ]?strike|csgo/.test(text)) return 'cs2';
  if (/\bdota(?:2|-2)?\b/.test(text)) return 'dota-2';
  if (/\blol\b|league[-_ ]of[-_ ]legends/.test(text)) return 'lol';
  if (/\bvalorant\b/.test(text)) return 'valorant';
  if (/\b(?:rocket[-_ ]?league|rainbow[-_ ]?six|\br6\b|mlbb|mobile[-_ ]legends|overwatch|\bcod\b|call[-_ ]of[-_ ]duty|crossfire)\b/.test(text)) {
    return 'other';
  }
  return null;
}

/** Require an explicit future start, so live and undated markets cannot leak into prematch. */
export function prematchSportQuote(quote: RawQuote, now: Date): RawQuote | null {
  const sport = canonicalSport(quote.metadata?.sport);
  const start = quote.metadata?.startTime;
  if (!sport || isVirtualSport(quote.metadata?.sport) || typeof start !== 'string') return null;
  const at = Date.parse(start);
  if (!Number.isFinite(at) || at <= now.getTime()) return null;
  return { ...quote, metadata: { ...quote.metadata, sport } };
}

/**
 * Prematch requires a future start; live is allowed for esports only.
 *
 * `enabled` is the deployment's sport scope. It is optional so pure
 * normalization tests can exercise the base rules, while the pipeline and
 * collector workers always pass the configured allowlist.
 */
export function eligibleSportQuote(
  quote: RawQuote,
  now: Date,
  enabled: readonly string[] = [],
): RawQuote | null {
  const sport = canonicalSport(quote.metadata?.sport);
  if (!sport || isVirtualSport(quote.metadata?.sport)) return null;
  if (!sportEnabled(sport, enabled)) return null;
  const isLive = quote.metadata?.isLive === true;
  if (isLive) {
    if (sport !== 'esports') return null;
    return { ...quote, metadata: { ...quote.metadata, sport } };
  }
  const start = quote.metadata?.startTime;
  if (typeof start !== 'string') return null;
  const at = Date.parse(start);
  if (!Number.isFinite(at) || at <= now.getTime()) return null;
  return { ...quote, metadata: { ...quote.metadata, sport } };
}

/**
 * Keep only prematch quotes.
 *
 * A venue's prematch page also ships the in-play chunk of its book, so a
 * prematch capture contains a handful of `isLive` quotes. Those are real
 * in-play prices but they are captured on the slow prematch cadence, and
 * comparing them against a fast live worker produces false live arbs. Live is
 * its own contour (`live-worker.ts`), so the prematch path drops them here.
 */
export function prematchOnly(quotes: readonly RawQuote[]): RawQuote[] {
  return quotes.filter((quote) => quote.metadata?.isLive !== true);
}
