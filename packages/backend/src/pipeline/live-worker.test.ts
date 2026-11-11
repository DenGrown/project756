import { describe, expect, it } from 'vitest';
import type { RawQuote } from '../domain/types.js';
import { eligibleSportQuote } from '../normalization/sports.js';
import { VENUE_PROFILES, venueForSource } from '../session/venues.js';

/**
 * The live worker only opens venues whose profile explicitly allows live
 * collection. Duel must stay prematch-only: it answers frequent refreshes with
 * its own security check.
 */
describe('live venue flags', () => {
  it('keeps Duel prematch-only', () => {
    expect(VENUE_PROFILES.duel.live).toBe(false);
  });

  it('allows live collection on BC.Game and Riobet', () => {
    expect(VENUE_PROFILES.bcgame.live).toBe(true);
    expect(VENUE_PROFILES.riobet.live).toBe(true);
  });

  it('keeps Roobet prematch-only until its live path is verified', () => {
    expect(VENUE_PROFILES.roobet.live).toBe(false);
  });

  it('maps a browser source id to its venue profile', () => {
    expect(venueForSource('roobet')).toBe('roobet');
    expect(venueForSource('duel')).toBe('duel');
    // Non-browser sources have no venue and therefore no live session.
    expect(venueForSource('kalshi')).toBeNull();
    expect(venueForSource('polymarket')).toBeNull();
  });
});

describe('live quote eligibility', () => {
  const now = new Date('2026-10-16T10:00:00.000Z');

  const liveQuote = (sport: string, startTime: string | null): RawQuote => ({
    sourceId: 'roobet',
    externalEventId: 'betby_roobet_live_e1',
    externalMarketId: 'betby_roobet_live_e1:mw',
    externalOutcomeId: 'betby_roobet_live_e1:mw:home',
    rawEventTitle: 'Alpha - Beta',
    rawMarketTitle: 'Match Winner (12)',
    rawOutcomeLabel: 'Home',
    rawValue: 2.1,
    oddsType: 'decimal',
    side: 'yes',
    currency: 'USD',
    priceSide: 'ask',
    metadata: { sport, startTime, isLive: true },
  });

  it('accepts a live isLive quote whose start time is already in the past', () => {
    const accepted = eligibleSportQuote(liveQuote('cs2', '2026-10-16T09:00:00Z'), now);
    expect(accepted).not.toBeNull();
    expect(accepted?.metadata?.isLive).toBe(true);
    expect(accepted?.metadata?.sport).toBe('esports');
  });

  it('still rejects a live quote for a non-esports sport', () => {
    expect(eligibleSportQuote(liveQuote('soccer', '2026-10-16T09:00:00Z'), now)).toBeNull();
  });
});
