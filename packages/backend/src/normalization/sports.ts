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
  'counter-strike-2': 'esports', lol: 'esports', 'league-of-legends': 'esports',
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

/** Require an explicit future start, so live and undated markets cannot leak into prematch. */
export function prematchSportQuote(quote: RawQuote, now: Date): RawQuote | null {
  const sport = canonicalSport(quote.metadata?.sport);
  const start = quote.metadata?.startTime;
  if (!sport || isVirtualSport(quote.metadata?.sport) || typeof start !== 'string') return null;
  const at = Date.parse(start);
  if (!Number.isFinite(at) || at <= now.getTime()) return null;
  return { ...quote, metadata: { ...quote.metadata, sport } };
}

/** Prematch requires a future start; live is allowed for esports only. */
export function eligibleSportQuote(quote: RawQuote, now: Date): RawQuote | null {  const sport = canonicalSport(quote.metadata?.sport);
  if (!sport || isVirtualSport(quote.metadata?.sport)) return null;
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
