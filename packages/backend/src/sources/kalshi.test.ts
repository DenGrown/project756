import { describe, expect, it } from 'vitest';
import { shiftFromEventWindow, tickerStartTime } from './kalshi.js';

/**
 * Kalshi timestamps are the whole reason this project once reported a fake
 * Rays-Guardians arbitrage, and then a second time silently stopped matching
 * every soccer fixture. Both cases are pinned here.
 */
describe('Kalshi kickoff extraction', () => {
  it('reads the time out of a ticker that carries one, as America/New_York', () => {
    // KXBSLGAME-26OCT181330 -> 2026-10-18 13:30 ET -> 17:30Z (EDT).
    expect(tickerStartTime('KXBSLGAME-26OCT181330GSNBJK')).toBe('2026-10-18T17:30:00.000Z');
    // KXMLBGAME-26OCT172000 -> 20:00 ET -> 00:00Z the next day.
    expect(tickerStartTime('KXMLBGAME-26OCT172000TBCLE')).toBe('2026-10-18T00:00:00.000Z');
  });

  it('returns null for a soccer ticker, which has no time at all', () => {
    expect(tickerStartTime('KXUCLGAME-26OCT21LILGAL')).toBeNull();
    expect(tickerStartTime('KXELITESERIENGAME-26OCT18SANLSK')).toBeNull();
  });

  it('turns a soccer event-window end back into the kickoff', () => {
    // Verified live: books say 16:45Z, Kalshi's occurrence_datetime says 19:45Z.
    expect(shiftFromEventWindow('2026-10-21T19:45:00Z', 'soccer')).toBe('2026-10-21T16:45:00.000Z');
    expect(shiftFromEventWindow('2026-10-22T22:00:00Z', 'soccer')).toBe('2026-10-22T19:00:00.000Z');
  });

  it('leaves sports with an unknown window untouched', () => {
    expect(shiftFromEventWindow('2026-10-21T19:45:00Z', 'basketball')).toBeNull();
    expect(shiftFromEventWindow('2026-10-21T19:45:00Z', 'esports')).toBeNull();
    expect(shiftFromEventWindow(undefined, 'soccer')).toBeNull();
    expect(shiftFromEventWindow('not a date', 'soccer')).toBeNull();
  });
});
