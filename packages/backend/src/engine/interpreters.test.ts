import { describe, expect, it } from 'vitest';
import type { OddsQuote } from '../domain/types.js';
import {
  sameSourceSameEvent,
  settlementCompatible,
  settlementKeyFor,
} from './interpreters.js';

function quote(
  sourceId: string,
  market: string,
  sport: string,
  eventId = 'e1',
): OddsQuote {
  return {
    sourceId,
    raw: {
      sourceId,
      externalEventId: eventId,
      rawEventTitle: 'A - B',
      rawMarketTitle: market,
      rawOutcomeLabel: 'Home',
      rawValue: 2,
      oddsType: 'decimal',
      metadata: { sport },
    },
  } as unknown as OddsQuote;
}

describe('per-source settlement interpretation', () => {
  it('treats the Russian books 1X2 as regulation time', () => {
    expect(settlementKeyFor(quote('pari', 'Match Winner (1X2)', 'american-football'))).toBe(
      '1x2:regular',
    );
    expect(settlementKeyFor(quote('olimpbet', 'Match Winner (1X2)', 'ice-hockey'))).toBe(
      '1x2:regular',
    );
  });

  it('separates a 12 moneyline from a 1X2', () => {
    expect(settlementKeyFor(quote('roobet', 'Match Winner (12)', 'basketball'))).toBe(
      'ml:incl_ot',
    );
    expect(settlementKeyFor(quote('roobet', 'Match Winner (12)', 'tennis'))).toBe('ml:match');
    expect(settlementKeyFor(quote('roobet', 'Match Winner (1X2)', 'soccer'))).toBe(
      '1x2:regular',
    );
  });

  it('reads the explicit 1win group and Cloudbet market key', () => {
    expect(
      settlementKeyFor(quote('1win', 'Winner (incl. OT)', 'american-football')),
    ).toBe('ml:incl_ot');
    expect(
      settlementKeyFor(quote('1win', 'Full time result', 'soccer')),
    ).toBe('1x2:regular');
    expect(
      settlementKeyFor(quote('cloudbet', 'american_football.moneyline', 'american-football')),
    ).toBe('ml:incl_ot');
    expect(
      settlementKeyFor(quote('cloudbet', 'ice_hockey.1x2', 'ice-hockey')),
    ).toBe('1x2:regular');
  });

  it('rejects 1X2 against an incl-OT moneyline', () => {
    const pari = quote('pari', 'Match Winner (1X2)', 'american-football');
    const betby = quote('roobet', 'Match Winner (12)', 'american-football');
    expect(settlementCompatible([pari, betby])).toBe(false);
  });

  it('accepts two regulation-time 1X2 legs', () => {
    const pari = quote('pari', 'Match Winner (1X2)', 'soccer');
    const betby = quote('roobet', 'Match Winner (1X2)', 'soccer');
    expect(settlementCompatible([pari, betby])).toBe(true);
  });

  it('rejects a conditional Polymarket map market against a bookmaker map market', () => {
    for (const mapNumber of [3, 4, 5]) {
      const polymarket = quote('polymarket', `Map ${mapNumber} Winner`, 'esports');
      polymarket.raw.oddsType = 'contract_price';
      polymarket.raw.metadata = {
        sport: 'esports', mapMarket: true, mapNumber, conditionalMap: true,
      };
      const riobet = quote('riobet', `Map ${mapNumber} Winner`, 'esports');
      expect(settlementCompatible([polymarket, riobet])).toBe(false);
    }
  });

  it('keeps maps 1 and 2 eligible while the conditional-map guard is intact', () => {
    for (const mapNumber of [1, 2]) {
      const polymarket = quote('polymarket', `Map ${mapNumber} Winner`, 'esports');
      polymarket.raw.oddsType = 'contract_price';
      polymarket.raw.metadata = {
        sport: 'esports', mapMarket: true, mapNumber, conditionalMap: false,
      };
      const riobet = quote('riobet', `Map ${mapNumber} Winner`, 'esports');
      expect(settlementCompatible([polymarket, riobet])).toBe(true);
    }
  });
});

describe('same-source event identity', () => {
  it('rejects two different external events from one venue', () => {
    const home = quote('pari', 'Match Winner (1X2)', 'american-football', 'prop-1');
    const away = quote('pari', 'Match Winner (1X2)', 'american-football', 'prop-2');
    expect(sameSourceSameEvent([home, away])).toBe(false);
  });

  it('accepts home/away legs from the same event', () => {
    const home = quote('pari', 'Match Winner (1X2)', 'american-football', 'game-1');
    const away = quote('pari', 'Match Winner (1X2)', 'american-football', 'game-1');
    expect(sameSourceSameEvent([home, away])).toBe(true);
  });
});
