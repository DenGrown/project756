/**
 * Market SCOPE guard: is this market about one match, or about a series?
 *
 * The two can be described with the same two team names and can start at the
 * same time, so nothing else in the pipeline separates them:
 *
 *   "Game 5: Tampa Bay vs Cleveland"                      <- one game
 *   "Tampa Bay vs Cleveland (best of 7 games)"             <- the whole series
 *
 * A series price is far wider than a single game, so pairing them produced a
 * fake double-digit arbitrage (seen live three times on MLB playoff matches).
 * The venue's own wording is the only reliable signal available, so every leg
 * of a comparison must pass this check.
 *
 * Deliberately worded narrowly: tournament names such as "CCT Europe Series
 * #11" or "VCT Game Changers Championship Playoffs" must NOT be excluded, and
 * an esports match winner written "(BO3)" is the match itself, not an
 * aggregate. Bare "champion" is caught, "championship" (a tournament) is not.
 */
import type { OddsQuote, RawQuote } from '../domain/types.js';

/** Phrases that describe a multi-match aggregate rather than one fixture. */
const AGGREGATE_SCOPE = new RegExp([
  'best\\s*of\\s*\\d',                     // "best of 7 games", "Best of 3"
  'best-of-\\d',
  'series\\s*winner',                       // "ALCS series winner"
  'win(?:s|ning)?\\s+the\\s+series',        // "Will X win the series?"
  'total\\s+games',                         // "ALCS Total Games Played"
  'number\\s+of\\s+games',
  'games\\s+played',
  '\\d+\\s*-?\\s*games?\\s+series',         // "7-game series"
  '\\bsweep\\b',
  '\\b(?:1st|2nd|3rd|first|second|third)\\s+leg\\b',  // two-legged ties
  '\\baggregate\\b',
  '\\bchampion\\b',                         // season futures ("Stanley Cup Champion")
  'win(?:s|ning)?\\s+the\\s+\\d{4}\\b',     // "win the 2027 NBA Finals"
].join('|'), 'i');

/**
 * "BO5"/"BO7" written in prose means a series for every sport except esports,
 * where "(BO3)" is the format of the match being priced.
 */
const BEST_OF_CODE = /\bbo\s*[3579]\b/i;

/** Every piece of venue wording we keep for a quote. */
export function scopeTextOf(quote: Pick<RawQuote, 'rawMarketTitle' | 'rawEventTitle' | 'metadata'>): string {
  const meta = quote.metadata ?? {};
  const stringOf = (value: unknown): string | null =>
    typeof value === 'string' && value.trim() !== '' ? value : null;
  return [
    quote.rawMarketTitle,
    quote.rawEventTitle,
    stringOf(meta.question),
    stringOf(meta.title),
    stringOf(meta.subTitle),
    stringOf(meta.yesSubTitle),
    stringOf(meta.noSubTitle),
    stringOf(meta.eventTitle),
    stringOf(meta.competition),
    // BetBy keeps the series wording in the tournament name, and the market's
    // own label in betbyMarketTitle ("Winner (incl. overtime)").
    stringOf(meta.league),
    stringOf(meta.betbyMarketTitle),
  ].filter((part): part is string => part !== null).join(' | ');
}

function sportOf(quote: Pick<RawQuote, 'metadata'>): string {
  const sport = quote.metadata?.sport;
  return typeof sport === 'string' ? sport.toLowerCase() : '';
}

/** True when the text is clearly about more than the single fixture. */
export function isAggregateScopeText(text: string, sport: string): boolean {
  if (AGGREGATE_SCOPE.test(text)) return true;
  // "(BO3)" is how esports writes the match format; elsewhere it means a series.
  return sport !== 'esports' && BEST_OF_CODE.test(text);
}

/**
 * Mandatory guard for one comparison. Returns the reason when any leg is not a
 * single-fixture market, or null when every leg is one.
 */
export function marketScopeProblem(legs: readonly OddsQuote[]): string | null {
  for (const leg of legs) {
    const text = scopeTextOf(leg.raw);
    if (!text) continue;
    if (!isAggregateScopeText(text, sportOf(leg.raw))) continue;
    const venue = leg.sourceId;
    return `${venue}: "${text.split(' | ')[0]}" looks like a series or aggregate market, not a single match.`;
  }
  return null;
}

/**
 * True when this quote's own wording describes a series/aggregate/season
 * market. The engine drops such quotes before grouping, so they can never take
 * a role in a single-fixture basket.
 */
export function isAggregateScopeQuote(quote: Pick<OddsQuote, 'raw'>): boolean {
  const text = scopeTextOf(quote.raw);
  return text !== '' && isAggregateScopeText(text, sportOf(quote.raw));
}
