import { describe, it, expect } from 'vitest';
import { classifyMarket, canonicalName, matchParticipant, nameMatchScore, normalizeName, splitParticipants, normalizeQuote } from '../normalization/normalize.js';
import type { RawQuote } from '../domain/types.js';

function raw(overrides: Partial<RawQuote> = {}): RawQuote {
  return {
    sourceId: 'polymarket',
    externalEventId: 'e1',
    externalMarketId: 'e1:1x2',
    externalOutcomeId: 'e1:1x2:home',
    rawEventTitle: 'Alpha FC vs Beta United',
    rawMarketTitle: 'Match winner (1X2)',
    rawOutcomeLabel: 'Home',
    rawValue: 2.1,
    oddsType: 'decimal',
    side: 'yes',
    currency: 'USD',
    metadata: { outcomes: ['home', 'draw', 'away'] },
    ...overrides,
  };
}

describe('normalization: decimal odds', () => {
  it('preserves Cyrillic participant names', () => {
    expect(canonicalName('Зенит')).toBe('зенит');
    expect(canonicalName('Рубин')).toBe('рубин');
    expect(canonicalName('Зенит')).not.toBe(canonicalName('Рубин'));
  });

  it('does not alias different Borussia clubs to the same team', () => {
    expect(canonicalName('Borussia Dortmund')).not.toBe(canonicalName('Borussia Monchengladbach'));
  });
  it('keeps the raw value and derives decimal odds', () => {
    const q = normalizeQuote(raw({ rawValue: 2.5 }), { observedAt: new Date() });
    expect(q.raw.rawValue).toBe(2.5);
    expect(q.decimalOdds).toBe(2.5);
    expect(q.contractPrice).toBeNull();
    expect(q.isArbitrageEligible).toBe(true);
  });

  it('converts American odds losslessly', () => {
    const q = normalizeQuote(raw({ oddsType: 'american', rawValue: 150 }), {
      observedAt: new Date(),
    });
    expect(q.decimalOdds).toBeCloseTo(2.5, 10);
    expect(q.raw.rawValue).toBe(150); // raw preserved
  });

  it('converts fractional odds', () => {
    const q = normalizeQuote(raw({ oddsType: 'fractional', rawValue: '21/10' }), {
      observedAt: new Date(),
    });
    expect(q.decimalOdds).toBeCloseTo(3.1, 10);
  });

  it('does NOT invent decimal odds for a contract price', () => {
    const q = normalizeQuote(
      raw({ oddsType: 'contract_price', rawValue: 0.5, side: 'yes', metadata: { payout: 1 } }),
      { observedAt: new Date() },
    );
    expect(q.decimalOdds).toBeNull();
    expect(q.contractPrice).toBe(0.5);
    expect(q.contractPayout).toBe(1);
    expect(q.settlementRules.model).toBe('binary_share');
    expect(q.settlementRules.payoutIfMiss).toBe(0);
  });

  it('rejects odds that cannot be trusted', () => {
    for (const bad of [1, 0.5, 0, -2, Number.NaN]) {
      const q = normalizeQuote(raw({ rawValue: bad }), {
        observedAt: new Date(),
      });
      expect(q.isArbitrageEligible).toBe(false);
      expect(q.ineligibilityReason).toBeTruthy();
    }
  });

  it('rejects a contract price outside (0, 1]', () => {
    for (const bad of [0, 1.2, -0.5]) {
      const q = normalizeQuote(
        raw({ oddsType: 'contract_price', rawValue: bad, metadata: { payout: 1 } }),
        { observedAt: new Date() },
      );
      expect(q.isArbitrageEligible).toBe(false);
    }
  });

  it('rejects a non-open market', () => {
    for (const status of ['suspended', 'closed', 'settled'] as const) {
      const q = normalizeQuote(raw({ marketStatus: status }), {
        observedAt: new Date(),
      });
      expect(q.isArbitrageEligible).toBe(false);
      expect(q.ineligibilityReason).toMatch(new RegExp(status));
    }
  });

  it('captures the declared outcome set', () => {
    const q = normalizeQuote(raw(), { observedAt: new Date() });
    expect(q.declaredOutcomes).toEqual(['home', 'draw', 'away']);
  });

  it('defaults commission to zero and keeps the currency', () => {
    const q = normalizeQuote(raw({ currency: 'EUR' }), {
      observedAt: new Date(),
    });
    expect(q.commissionRate).toBe(0);
    expect(q.currency).toBe('EUR');
  });

  it('never tags a normalized quote as demo', () => {
    const q = normalizeQuote(raw(), { observedAt: new Date() });
    expect(q.isDemo).toBe(false);
  });
});

describe('settlement semantics', () => {
  it('describes a decimal market as stake-included', () => {
    const q = normalizeQuote(raw({ rawValue: 2.1 }), { observedAt: new Date() });
    expect(q.settlementRules.model).toBe('stake_included');
    expect(q.settlementRules.payoutIfHit).toBe(2.1);
    expect(q.settlementRules.refundOnMiss).toBe(false);
  });

  it('describes a contract as a binary share with zero on a miss', () => {
    const q = normalizeQuote(
      raw({ oddsType: 'contract_price', rawValue: 0.42, metadata: { payout: 1 } }),
      { observedAt: new Date() },
    );
    expect(q.settlementRules.model).toBe('binary_share');
    expect(q.settlementRules.payoutIfHit).toBe(1);
    expect(q.settlementRules.payoutIfMiss).toBe(0);
  });
});

describe('name and market normalization', () => {
  it('strips accents, casing and legal suffixes', () => {
    expect(normalizeName('Atlético Madrid')).toBe('atletico madrid');
    expect(normalizeName('  MANCHESTER   City  ')).toBe('manchester city');
    expect(normalizeName('Chelsea FC')).toBe('chelsea');
  });

  it('resolves known aliases to a canonical club name', () => {
    expect(canonicalName('Man City')).toBe('manchester city');
    expect(canonicalName('The Reds')).toBe('liverpool');
    expect(canonicalName('La Lakers')).toBe('lakers');
    expect(canonicalName('Bayern Munchen')).toBe('bayern munich');
  });

  it('resolves the CS2/MLBB spellings used by the reference and the books', () => {
    expect(canonicalName('BB Team')).toBe('betboom');
    expect(canonicalName('BetBoom Team')).toBe('betboom');
    expect(canonicalName('paiN Gaming')).toBe('pain');
    expect(canonicalName('paiN')).toBe('pain');
    expect(canonicalName('Não Copulas')).toBe('nao copulas');
    expect(canonicalName('naocopulas')).toBe('nao copulas');
    expect(canonicalName('Team Synapse')).toBe('synapse');
    expect(canonicalName('Team Vitality')).toBe('vitality');
    expect(canonicalName('BC Dubai')).toBe('dubai basketball');
    expect(canonicalName('Dubai Basketball')).toBe('dubai basketball');
  });

  it('falls back to the normalized form for an unknown name', () => {
    // Unknown clubs must NOT be silently aliased to a different club.
    expect(canonicalName('Brighton and Hove Albion')).toBe('brighton and hove albion');
    expect(canonicalName('Wolverhampton Wanderers')).toBe('wolverhampton wanderers');
  });

  it('splits participants on the common separators', () => {
    expect(splitParticipants('Arsenal vs Chelsea')).toEqual(['Arsenal', 'Chelsea']);
    expect(splitParticipants('Lakers v Celtics')).toEqual(['Lakers', 'Celtics']);
    expect(splitParticipants('G2 - Fnatic')).toEqual(['G2', 'Fnatic']);
    expect(splitParticipants('Inter @ Napoli')).toEqual(['Inter', 'Napoli']);
    expect(splitParticipants('No separator here')).toEqual([]);
  });

  it('classifies markets and extracts lines', () => {
    expect(classifyMarket('Match winner (1X2)')).toEqual({ marketType: 'match_winner', line: null });
    // A per-map winner is its own family and carries its map number, so map 4
    // can never be compared with map 1 or with the match winner.
    expect(classifyMarket('Map 4 Winner')).toEqual({ marketType: 'map_winner', line: 4 });
    expect(classifyMarket('Map 2. Winner')).toEqual({ marketType: 'map_winner', line: 2 });
    expect(classifyMarket('Map 3: Winner')).toEqual({ marketType: 'map_winner', line: 3 });
    expect(classifyMarket('Game 1 Winner')).toEqual({ marketType: 'map_winner', line: 1 });
    expect(classifyMarket('Total goals over/under 2.5')).toEqual({
      marketType: 'total_points',
      line: 2.5,
    });
    expect(classifyMarket('Asian handicap -0.5')).toEqual({ marketType: 'handicap', line: -0.5 });
    expect(classifyMarket('Yes')).toEqual({ marketType: 'binary_yes_no', line: null });
    expect(classifyMarket('Completely unrecognised market')).toEqual({
      marketType: 'unsupported',
      line: null,
    });
  });
});

describe('cross-venue participant name matching', () => {
  it('matches identical canonical names exactly', () => {
    expect(nameMatchScore('Everton', 'Everton')).toBe(1);
    expect(nameMatchScore('Crystal Palace FC', 'Crystal Palace')).toBe(1);
  });

  it('matches an embellished name to its short form', () => {
    // These are the real cross-venue spellings observed in smoke runs.
    expect(nameMatchScore('Lyon', 'Olympique Lyonnais')).toBeGreaterThanOrEqual(0.7);
    expect(nameMatchScore('Salzburg', 'FC Red Bull Salzburg')).toBeGreaterThanOrEqual(0.7);
    expect(nameMatchScore('Torreense', 'SC União Torreense')).toBeGreaterThanOrEqual(0.7);
    expect(nameMatchScore('Leverkusen', 'Bayer 04 Leverkusen')).toBeGreaterThanOrEqual(0.7);
    expect(nameMatchScore('Tampa Bay', 'Tampa Bay Rays')).toBeGreaterThanOrEqual(0.7);
  });

  it('resolves the big-club aliases', () => {
    expect(nameMatchScore('PSG', 'Paris Saint-Germain')).toBe(1);
  });

  it('refuses to confuse two different clubs that share a city', () => {
    expect(nameMatchScore('Manchester United', 'Manchester City')).toBe(0);
    expect(nameMatchScore('Real Madrid', 'Real Sociedad')).toBe(0);
  });

  it('maps a venue outcome label to the right participant, or gives up', () => {
    const participants = ['SEA Seahawks', 'DEN Broncos'];
    expect(matchParticipant('Seattle', participants)).toBe(0);
    expect(matchParticipant('Denver', participants)).toBe(1);
    expect(matchParticipant('Some Other Team', participants)).toBe(-1);
  });
});
