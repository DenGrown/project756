import { describe, expect, it } from 'vitest';
import type { RawQuote } from '../domain/types.js';
import {
  canonicalSport,
  eligibleSportQuote,
  esportsOnly,
  isVirtualSport,
  prematchSportQuote,
  sportEnabled,
} from './sports.js';

const now = new Date('2026-10-16T10:00:00.000Z');
const quote = (sport: string, startTime: unknown): RawQuote => ({
  sourceId: 'riobet', externalEventId: 'e1', externalMarketId: 'm1',
  externalOutcomeId: 'o1', rawEventTitle: 'A vs B', rawMarketTitle: 'Match Winner (12)',
  rawOutcomeLabel: 'Home', rawValue: 2, oddsType: 'decimal', side: 'yes',
  currency: 'USD', metadata: { sport, startTime },
});

describe('prematch sport scope', () => {
  it('keeps future traditional sports and competitive esports', () => {
    for (const sport of ['soccer', 'ice-hockey', 'hockey', 'cs2', 'dota2', 'valorant']) {
      expect(prematchSportQuote(quote(sport, '2026-10-16T12:00:00Z'), now)?.metadata?.sport)
        .toBe(canonicalSport(sport));
    }
  });

  it('drops live events, undated events and unknown sports', () => {
    expect(prematchSportQuote(quote('soccer', '2026-10-16T09:00:00Z'), now)).toBeNull();
    expect(prematchSportQuote(quote('soccer', null), now)).toBeNull();
    expect(prematchSportQuote(quote('politics', '2026-10-17T09:00:00Z'), now)).toBeNull();
    expect(prematchSportQuote(quote('other', '2026-10-17T09:00:00Z'), now)).toBeNull();
  });

  it('does not confuse virtual football with competitive esports', () => {
    for (const sport of ['esoccer', 'ebasketball', 'ecricket', 'fc-27', 'virtual-football']) {
      expect(isVirtualSport(sport)).toBe(true);
      expect(prematchSportQuote(quote(sport, '2026-10-17T09:00:00Z'), now)).toBeNull();
    }
  });

  it('applies the deployment sport allowlist at the pipeline boundary', () => {
    const esports = ['esports'];
    expect(eligibleSportQuote(
      quote('cs2', '2026-10-16T12:00:00Z'), now, esports,
    )?.metadata?.sport).toBe('esports');
    expect(eligibleSportQuote(
      quote('soccer', '2026-10-16T12:00:00Z'), now, esports,
    )).toBeNull();
    expect(eligibleSportQuote(
      quote('tennis', '2026-10-16T12:00:00Z'), now, esports,
    )).toBeNull();
  });

  it('recognizes an esports-only scope and a mixed/all scope', () => {
    expect(esportsOnly(['esports'])).toBe(true);
    expect(esportsOnly(['cs2', 'valorant'])).toBe(true);
    expect(esportsOnly(['esports', 'soccer'])).toBe(false);
    expect(esportsOnly(['all'])).toBe(false);
    expect(sportEnabled('soccer', ['esports'])).toBe(false);
    expect(sportEnabled('cs2', ['esports'])).toBe(true);
    expect(sportEnabled('soccer', ['all'])).toBe(true);
  });
});
