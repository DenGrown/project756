import { describe, expect, it } from 'vitest';
import { isAggregateScopeText } from './marketScope.js';

/**
 * The wording that caused the false arbitrage: a market about the whole series
 * paired with one game of it. Both sides are worded as real venue text.
 */
const AGGREGATE_CASES: Array<[string, string]> = [
  ['Tampa Bay Rays vs Cleveland Guardians (best of 7 games)', 'baseball'],
  ['Guardians vs Rays - Best Of 7', 'baseball'],
  ['Will the Cleveland Guardians win the series?', 'baseball'],
  ['2026 ALCS Series Winner', 'baseball'],
  ['2026 ALCS Total Games Played: 7 games', 'baseball'],
  ['ALCS: number of games 6 or more', 'baseball'],
  ['MLB - 7-game series winner', 'baseball'],
  ['Will the Yankees sweep the ALDS?', 'baseball'],
  ['UCL: Real Madrid vs Man City 1st leg', 'soccer'],
  ['Will Atlanta Dream win the 2026 WNBA Finals', 'basketball'],
  ['USA · WNBA Series Results (Best of 7 games)', 'basketball'],
  ['MLB Series Results (Best of 7 games)', 'baseball'],
  ['Will the Anaheim Ducks be named the 2026-27 NHL Stanley Cup Champion', 'hockey'],
  // "BO5" in prose is a series anywhere outside esports.
  ['Lakers vs Celtics BO5', 'basketball'],
];

/**
 * Wording that must stay usable: an esports match winner IS its series, and
 * tournament names contain the word "series" without meaning a series market.
 */
const MATCH_CASES: Array<[string, string]> = [
  ['Counter-Strike: Karmine Corp vs MVK Esports (BO5) - Worlds Play-In', 'esports'],
  ['Counter-Strike: FURIA vs BetBoom Team (BO5) - Thunderpick Playoffs', 'esports'],
  ['Valorant: Team Liquid Brazil vs Gentle Mates GC (BO3) - VCT Game Changers Championship Playoffs', 'esports'],
  ['Counter-Strike: FORZE Reload vs BakS eSports (BO3) - CCT Europe Series #11 Group Stage', 'esports'],
  ['Counter-Strike: maybe vs Saint Sinners (BO3) - CCT Europe Closed Qualifier: Series #12 Group B', 'esports'],
  ['Match Winner (12)', 'soccer'],
  ['Lyon vs Crystal Palace', 'soccer'],
  ['Manchester City - AEK Athens', 'soccer'],
  ['Game 5: Tampa Bay vs Cleveland', 'baseball'],
];

describe('market scope guard', () => {
  it.each(AGGREGATE_CASES)('rejects a series/aggregate market: %s', (text, sport) => {
    expect(isAggregateScopeText(text, sport)).toBe(true);
  });

  it.each(MATCH_CASES)('keeps a single-fixture market: %s', (text, sport) => {
    expect(isAggregateScopeText(text, sport)).toBe(false);
  });

  it('treats BO5 as a series only outside esports', () => {
    expect(isAggregateScopeText('Team A vs Team B (BO5)', 'esports')).toBe(false);
    expect(isAggregateScopeText('Team A vs Team B (BO5)', 'baseball')).toBe(true);
  });

  it('does not mistake the word championship for a futures market', () => {
    expect(isAggregateScopeText('VCT Game Changers Championship Playoffs', 'esports')).toBe(false);
    expect(isAggregateScopeText('Stanley Cup Champion 2026-27', 'hockey')).toBe(true);
  });
});
