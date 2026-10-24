import { describe, expect, it } from 'vitest';
import { gamdomStartTime, matchToQuotes, matchWinnerMarket, type GamdomMatch } from './gamdom.js';

/**
 * Shapes copied from the live OneBitTech payload (player: Arsenal - Everton).
 * The full-match winner is "1x2" with Localia 1/2 for the teams and a null
 * Localia for the draw; odds arrive as decimal numbers in CotizacionWeb.
 */
const MATCH: GamdomMatch = {
  IdPartido: 1289467,
  IdDeporte: 124,
  Deporte: 'Soccer',
  Estado: 'N',
  FechaPlanInicioPartido: '2026-10-24 14:00:00',
  Info: { Competidores: [{ Nombre: 'Arsenal' }, { Nombre: 'Everton' }] },
  Modalidades: [
    {
      IdModalidad: 36,
      Modalidad: '1x2',
      Estado: 'A',
      Ofertas: [
        { OfertaEvento: 'Arsenal', Localia: 1, Estado: 'A', CotizacionWeb: '1.45' },
        { OfertaEvento: 'Draw', Localia: null, Estado: 'A', CotizacionWeb: '4.1' },
        { OfertaEvento: 'Everton', Localia: 2, Estado: 'A', CotizacionWeb: 7.1 },
      ],
    },
    {
      IdModalidad: 128,
      Modalidad: 'Asian Handicap',
      Estado: 'A',
      Ofertas: [
        { OfertaEvento: 'Arsenal (-1)', Localia: 1, Estado: 'A', CotizacionWeb: '2.0' },
        { OfertaEvento: 'Everton (+1)', Localia: 2, Estado: 'A', CotizacionWeb: '1.9' },
      ],
    },
  ],
};

const NOW = new Date('2026-10-24T10:00:00.000Z');

describe('Gamdom match winner', () => {
  it('converts the venue wall clock (UTC-3) to UTC', () => {
    // Arsenal - Everton: books say 14:00Z, Gamdom says 11:00.
    expect(gamdomStartTime('2026-10-24 11:00:00')).toBe('2026-10-24T14:00:00.000Z');
    // An explicit zone is already absolute and must not be shifted twice.
    expect(gamdomStartTime('2026-10-24T11:00:00Z')).toBe('2026-10-24T11:00:00.000Z');
    expect(gamdomStartTime('')).toBeNull();
  });

  it('selects the 1x2 market and ignores a handicap with the same teams', () => {
    const selected = matchWinnerMarket(MATCH);
    expect(selected?.kind).toBe('1x2');
    expect(selected?.market.IdModalidad).toBe(36);
  });

  it('emits home/draw/away with the real team behind each role', () => {
    const quotes = matchToQuotes(MATCH, 'Premier League', NOW);
    expect(quotes).toHaveLength(3);
    expect(quotes.map((q) => q.rawOutcomeLabel)).toEqual(['Home', 'Draw', 'Away']);
    expect(quotes.map((q) => q.rawValue)).toEqual([1.45, 4.1, 7.1]);
    expect(quotes[0]!.rawEventTitle).toBe('Arsenal - Everton');
    expect(quotes[0]!.metadata?.competitorName).toBe('Arsenal');
    expect(quotes[2]!.metadata?.competitorName).toBe('Everton');
    expect(quotes[0]!.metadata?.league).toBe('Premier League');
    expect(quotes[0]!.metadata?.sport).toBe('soccer');
    expect(quotes[0]!.metadata?.outcomes).toEqual(['home', 'draw', 'away']);
    expect(quotes[0]!.externalEventId).toBe('gamdom_1289467');
  });

  it('keeps started matches out of prematch', () => {
    const afterKickoff = new Date('2026-10-24T18:00:00.000Z');
    expect(matchToQuotes(MATCH, 'Premier League', afterKickoff)).toEqual([]);
  });

  it('takes a two-way 12 market without inventing a draw', () => {
    const twoWay: GamdomMatch = {
      ...MATCH,
      Modalidades: [
        {
          IdModalidad: 12,
          Modalidad: '12',
          Estado: 'A',
          Ofertas: [
            { OfertaEvento: 'Arsenal', Localia: 1, Estado: 'A', CotizacionWeb: '1.9' },
            { OfertaEvento: 'Everton', Localia: 2, Estado: 'A', CotizacionWeb: '1.95' },
          ],
        },
      ],
    };
    const quotes = matchToQuotes(twoWay, 'Premier League', NOW);
    expect(quotes).toHaveLength(2);
    expect(quotes[0]!.rawMarketTitle).toBe('Match Winner (12)');
    expect(quotes[0]!.metadata?.outcomes).toEqual(['home', 'away']);
  });
});
