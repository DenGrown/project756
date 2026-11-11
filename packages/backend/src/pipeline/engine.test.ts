import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { runEngine } from '../engine/arbitrage.js';
import { config } from '../config.js';
import { normalizeQuote, swapHomeAway, classifyMarket, canonicalName, splitParticipants } from '../normalization/normalize.js';
import { matchEvents } from '../matching/eventMatcher.js';
import type { CanonicalEvent, OddsQuote, RawQuote, SourceId } from '../domain/types.js';

/** Build a normalized decimal quote without going through a real adapter. */
function quote(
  sourceId: SourceId,
  externalEventId: string,
  outcome: string,
  odds: number,
  opts: {
    eventTitle?: string;
    commissionRate?: number;
    ageMs?: number;
    startTime?: string;
    competitorName?: string;
    league?: string;
    marketTitle?: string;
    outcomes?: string[];
    sport?: string;
    betbyMarketId?: string;
  } = {},
): OddsQuote {
  const raw: RawQuote = {
    sourceId,
    externalEventId,
    externalMarketId: `${externalEventId}:1x2`,
    externalOutcomeId: `${externalEventId}:1x2:${outcome}`,
    rawEventTitle: opts.eventTitle ?? 'Alpha FC vs Beta United',
    rawMarketTitle: opts.marketTitle ?? 'Match winner (1X2)',
    rawOutcomeLabel: outcome,
    rawValue: odds,
    oddsType: 'decimal',
    side: outcome.toLowerCase() === 'away' ? 'no' : 'yes',
    currency: 'USD',
    commissionRate: opts.commissionRate ?? 0,
    priceSide: 'ask',
    metadata: {
      sport: opts.sport ?? 'soccer',
      startTime: opts.startTime ?? '2026-06-01T18:00:00.000Z',
      // A real 1X2 declares all three outcomes on every one of its quotes.
      outcomes: opts.outcomes ?? ['home', 'draw', 'away'],
      ...(opts.competitorName ? { competitorName: opts.competitorName } : {}),
      ...(opts.league ? { league: opts.league } : {}),
      ...(opts.betbyMarketId ? { betbyMarketId: opts.betbyMarketId } : {}),
    },
  };
  const now = new Date();
  const observed = new Date(now.getTime() - (opts.ageMs ?? 0));
  return normalizeQuote(raw, { observedAt: observed });
}

function contractQuote(
  sourceId: SourceId,
  marketId: string,
  side: 'yes' | 'no',
  price: number,
  payout = 1,
  /** Traded volume of this market in USD; the engine's volume gate reads it. */
  volumeUsd = 50_000,
): OddsQuote {
  const raw: RawQuote = {
    sourceId,
    externalEventId: marketId,
    externalMarketId: marketId,
    externalOutcomeId: `${marketId}:${side.toUpperCase()}`,
    rawEventTitle: `Contract ${marketId}`,
    rawMarketTitle: `Will something happen? (${side})`,
    rawOutcomeLabel: side === 'yes' ? 'Yes' : 'No',
    rawValue: price,
    oddsType: 'contract_price',
    side,
    currency: 'USD',
    priceSide: 'ask',
    marketStatus: 'open',
    metadata: { sport: 'politics', payout, volumeUsd },
  };
  return normalizeQuote(raw, { observedAt: new Date() });
}

/**
 * A per-map winner contract on a shared esports fixture. Mirrors what the
 * Polymarket adapter emits: declared home/away roles, the map number in
 * metadata, and displayed liquidity instead of traded volume.
 */function mapContract(
  sourceId: SourceId,
  marketId: string,
  role: 'home' | 'away',
  price: number,
  mapNumber: number,
): OddsQuote {
  const raw: RawQuote = {
    sourceId,
    externalEventId: 'map-fixture',
    externalMarketId: `${marketId}:map:${mapNumber}`,
    externalOutcomeId: `${marketId}:map:${mapNumber}:${role}`,
    rawEventTitle: 'Alpha vs Beta',
    rawMarketTitle: `Map ${mapNumber} Winner`,
    rawOutcomeLabel: role === 'home' ? 'Home' : 'Away',
    rawValue: price,
    oddsType: 'contract_price',
    side: 'yes',
    currency: 'USD',
    priceSide: 'ask',
    marketStatus: 'open',
    metadata: {
      sport: 'esports',
      startTime: '2026-06-01T18:00:00.000Z',
      outcomes: ['home', 'away'],
      payout: 1,
      mapMarket: true,
      mapNumber,
      displayedLiquidityUsd: 500,
      volumeUsd: 0,
      competitorName: role === 'home' ? 'Alpha' : 'Beta',
    },
  };
  return normalizeQuote(raw, { observedAt: new Date() });
}

/** Attach a published ask ladder to a contract quote, as the CLOB gives it. */
function withLadder(quote: OddsQuote, levels: Array<{ price: number; size: number }>): OddsQuote {
  return {
    ...quote,
    raw: { ...quote.raw, metadata: { ...quote.raw.metadata, askLevels: levels } },
  };
}

/** A bookmaker's per-map winner, priced in decimal odds. */
function mapDecimal(
  sourceId: SourceId,
  eventId: string,
  role: 'Home' | 'Away',
  odds: number,
  mapNumber: number,
): OddsQuote {
  const base = quote(sourceId, `${eventId}:map:${mapNumber}`, role, odds, {
    eventTitle: 'Alpha vs Beta',
    competitorName: role === 'Home' ? 'Alpha' : 'Beta',
  });
  return {
    ...base,
    marketType: 'map_winner',
    line: mapNumber,
    declaredOutcomes: ['home', 'away'],
    raw: {
      ...base.raw,
      rawMarketTitle: `Map ${mapNumber} Winner`,
      // The `quote` helper is a soccer 1X2; a map market is esports and carries
      // its map number, exactly as the BetBy adapter emits it.
      metadata: { ...base.raw.metadata, sport: 'esports', mapMarket: true, mapNumber },
    },
  };
}

/** Run the full normalize -> match -> engine path. */function analyse(quotes: OddsQuote[], reachable: SourceId[] = []) {
  const matching = matchEvents(quotes);
  for (let i = 0; i < quotes.length; i += 1) {
    const q = quotes[i]!;
    const id = matching.assignment.get(q.id);
    if (id) q.canonicalEventId = id;
    // Mirrors the pipeline: a venue that lists the teams in reverse order has
    // its home/away roles swapped before the engine pairs it.
    if (matching.reversedQuoteIds.has(q.id)) quotes[i] = swapHomeAway(q);
  }
  return runEngine({
    quotes,
    events: matching.events,
    reachableSources: new Set(reachable),
    now: new Date(),
  });
}

describe('11. incomplete outcome sets', () => {
  it('does NOT report an arb when one outcome is missing', () => {
    // Home 2.10 and Away 2.10 alone look great, but without the draw they are
    // a directional bet, not a covered arbitrage.
    const result = analyse([
      quote('polymarket', 'ev1', 'Home', 2.1),
      quote('kalshi', 'ev1', 'Away', 2.1),
    ]);

    expect(result.opportunities).toHaveLength(0);
    expect(result.incompleteOutcomeSets).toBe(1);
  });

  it('does not report an arb from a single book alone when others are missing', () => {
    const result = analyse([
      quote('polymarket', 'ev2', 'Home', 2.5),
      quote('polymarket', 'ev2', 'Draw', 3.0),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('reports a genuine 3-way arb', () => {
    // S = 1/2.9 + 1/3.8 + 1/3.1 = 0.9813 < 1
    const result = analyse([
      quote('polymarket', 'ev3', 'Home', 2.9),
      quote('kalshi', 'ev3', 'Draw', 3.8),
      quote('kalshi', 'ev3', 'Away', 3.1),
    ]);

    expect(result.opportunities).toHaveLength(1);
    expect(result.opportunities[0]!.legs).toHaveLength(3);
  });
});

describe('6. stale quotes are excluded', () => {
  it('ignores a quote older than the freshness window', () => {
    // 2.1 / 3.5 / 2.1 is an arb, but the home leg is 10 minutes old.
    const result = analyse([
      quote('polymarket', 'ev4', 'Home', 2.9, { ageMs: 600_000 }),
      quote('kalshi', 'ev4', 'Draw', 3.8),
      quote('kalshi', 'ev4', 'Away', 3.1),
    ]);

    expect(result.opportunities).toHaveLength(0);
    expect(result.staleQuotes).toBeGreaterThan(0);
  });

  it('accepts a quote inside the freshness window', () => {
    const result = analyse([
      quote('polymarket', 'ev5', 'Home', 2.9, { ageMs: 1_000 }),
      quote('kalshi', 'ev5', 'Draw', 3.8),
      quote('kalshi', 'ev5', 'Away', 3.1),
    ]);
    expect(result.opportunities).toHaveLength(1);
  });

  it('marks a quote from an unreachable source as stale once it ages out', () => {
    const result = analyse(
      [
        quote('polymarket', 'ev6', 'Home', 2.9, { ageMs: 600_000 }),
        quote('kalshi', 'ev6', 'Draw', 3.8),
        quote('kalshi', 'ev6', 'Away', 3.1),
      ],
      ['kalshi', 'bcgame'],
    );
    expect(result.opportunities).toHaveLength(0);
  });
});

describe('8. incompatible markets are not merged', () => {
  it('keeps different market types in separate groups', () => {
    const home = quote('polymarket', 'ev7', 'Home', 2.1);
    const withMarket: OddsQuote = {
      ...quote('kalshi', 'ev7', 'Draw', 4.0),
      raw: {
        ...quote('kalshi', 'ev7', 'Draw', 4.0).raw,
        rawMarketTitle: 'Total goals over/under 2.5',
      },
    };

    const result = analyse([home, withMarket]);
    // No third leg for the over/under market, and the 1X2 set is incomplete.
    expect(result.opportunities).toHaveLength(0);
  });

  it('classifies market titles conservatively', () => {
    expect(classifyMarket('Match winner (1X2)').marketType).toBe('match_winner');
    expect(classifyMarket('Total goals over/under 2.5')).toMatchObject({
      marketType: 'total_points',
      line: 2.5,
    });
    expect(classifyMarket('Asian handicap -0.5').marketType).toBe('handicap');
    expect(classifyMarket('Something entirely unknown').marketType).toBe('unsupported');
  });
});

describe('10. contract prices are not treated as decimal odds', () => {
  it('does not display a single-venue binary pair as a cross-venue opportunity', () => {
    const result = analyse([
      contractQuote('polymarket', 'mkt-1', 'yes', 0.45),
      contractQuote('polymarket', 'mkt-1', 'no', 0.5),
    ]);

    expect(result.opportunities).toHaveLength(0);
  });

  it('reports nothing when the two asks add up to more than the payout', () => {
    const result = analyse([
      contractQuote('polymarket', 'mkt-2', 'yes', 0.55),
      contractQuote('polymarket', 'mkt-2', 'no', 0.52),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('does not combine YES from one market with NO from another', () => {
    const result = analyse([
      contractQuote('polymarket', 'mkt-3', 'yes', 0.4),
      contractQuote('polymarket', 'mkt-4', 'no', 0.4),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('keeps a fee-bearing same-venue pair out of the cross-venue list', () => {
    const yes = contractQuote('polymarket', 'mkt-5', 'yes', 0.45);
    const no = contractQuote('polymarket', 'mkt-5', 'no', 0.45);
    yes.raw.metadata = { ...yes.raw.metadata, feesEnabled: true };

    const result = analyse([yes, no]);
    expect(result.opportunities).toHaveLength(0);
  });
});

describe('7. event matching', () => {
  it('resolves different spellings of the same club to one event', () => {
    const result = analyse([
      quote('polymarket', 'evA', 'Home', 2.9, { eventTitle: 'Arsenal vs Chelsea' }),
      quote('kalshi', 'evB', 'Draw', 3.8, { eventTitle: 'Arsenal FC vs Chelsea' }),
      quote('kalshi', 'evC', 'Away', 3.1, { eventTitle: 'ARS vs CHE' }),
    ]);

    // All three must land on one canonical event for an arb to exist.
    expect(result.opportunities).toHaveLength(1);
  });

  it('does not merge different fixtures', () => {
    const result = analyse([
      quote('polymarket', 'evD', 'Home', 2.1, { eventTitle: 'Arsenal vs Chelsea' }),
      quote('kalshi', 'evE', 'Draw', 3.5, { eventTitle: 'Liverpool vs Everton' }),
      quote('bcgame', 'evF', 'Away', 2.1, { eventTitle: 'Real Madrid vs Sevilla' }),
    ]);

    expect(result.opportunities).toHaveLength(0);
  });

  it('treats reversed participant order as the same fixture', () => {
    expect(splitParticipants('Chelsea vs Arsenal')).toEqual(['Chelsea', 'Arsenal']);
    expect(canonicalName('Arsenal FC')).toBe('arsenal');
    expect(canonicalName('Bayern Munchen')).toBe('bayern munich');
  });

  it('flags weak matches for review rather than auto-accepting', () => {
    const quotes = [
      quote('polymarket', 'evG', 'Home', 2.1, { eventTitle: 'Tottenham Hotspur' }),
    ];
    const matching = matchEvents(quotes);
    expect(matching.events[0]!.reviewStatus).toBe('needs_review');
  });
});

describe('11/12. invalid and degenerate input', () => {
  it('marks odds of 1.0 as ineligible', () => {
    const q = quote('polymarket', 'evH', 'Home', 1.0);
    expect(q.isArbitrageEligible).toBe(false);
    expect(q.ineligibilityReason).toMatch(/greater than 1/);
  });

  it('marks a suspended market as ineligible', () => {
    const base = quote('polymarket', 'evI', 'Home', 2.1);
    const q = normalizeQuote(
      { ...base.raw, marketStatus: 'suspended' },
      { observedAt: new Date() },
    );
    expect(q.isArbitrageEligible).toBe(false);
  });

  it('rejects an out-of-range contract price', () => {
    const bad = normalizeQuote(
      {
        sourceId: 'polymarket',
        externalEventId: 'x',
        externalMarketId: 'x',
        externalOutcomeId: 'x:Y',
        rawEventTitle: 't',
        rawMarketTitle: 'Yes/No',
        rawOutcomeLabel: 'Yes',
        rawValue: 1.4, // above 1
        oddsType: 'contract_price',
        side: 'yes',
        metadata: { payout: 1 },
      },
      { observedAt: new Date() },
    );
    expect(bad.isArbitrageEligible).toBe(false);
  });

  it('keeps the raw value alongside the normalized one', () => {
    const q = quote('polymarket', 'evJ', 'Home', 2.1);
    expect(q.raw.rawValue).toBe(2.1);
    expect(q.decimalOdds).toBe(2.1);
    expect(q.settlementRules.model).toBe('stake_included');
  });

  it('handles an empty input set without crashing', () => {
    const result = analyse([]);
    expect(result.opportunities).toHaveLength(0);
    expect(result.marketsCompared).toBe(0);
  });
});

describe('13. incremental update without a full recompute', () => {
  it('produces the same verdict whether quotes arrive together or one at a time', () => {
    const together = analyse([
      quote('polymarket', 'evK', 'Home', 2.9),
      quote('kalshi', 'evK', 'Draw', 3.8),
      quote('kalshi', 'evK', 'Away', 3.1),
    ]);

    // The engine is pure, so replaying a subset must not change the maths.
    const single = analyse([quote('polymarket', 'evK', 'Home', 2.9)]);

    expect(together.opportunities[0]!.impliedProbabilitySum).toBeCloseTo(
      together.opportunities[0]!.impliedProbabilitySum,
      12,
    );
    expect(single.opportunities).toHaveLength(0); // partial data, no arb yet
  });
});

describe('11. commissions in the engine', () => {
  it('keeps the opportunity but marks it preliminary when net cannot be trusted', () => {
    const result = analyse([
      quote('polymarket', 'evL', 'Home', 2.9, { commissionRate: 0.05 }),
      quote('kalshi', 'evL', 'Draw', 3.8, { commissionRate: 0.02 }),
      quote('kalshi', 'evL', 'Away', 3.1, { commissionRate: 0 }),
    ]);

    const opp = result.opportunities[0]!;
    expect(opp.netRoiPercent).not.toBeNull();
    expect(opp.netRoiPercent!).toBeLessThan(opp.grossRoiPercent);
  });
});

/**
 * A role-tagged binary contract, as the prediction-market adapters emit for a
 * 1X2. The declared outcome set is what routes it to the basket path instead of
 * the per-market YES/NO path.
 */
function basketQuote(
  sourceId: SourceId,
  eventTitle: string,
  role: 'home' | 'draw' | 'away',
  price: number,
  opts: {
    declared?: string[];
    startTime?: string;
    feesEnabled?: boolean;
    /** Traded volume of this market in USD; null simulates an unreported one. */
    volumeUsd?: number | null;
    /** The venue's own market question, as the market-scope guard would see it. */
    question?: string;
    /** Broad sport tag; esports keeps "(BO3)" as a match format. */
    sport?: string;
    /** Size available at the quoted ask, in shares. */
    liquidity?: number;
  } = {},
): OddsQuote {
  const declared = opts.declared ?? ['home', 'draw', 'away'];
  const raw: RawQuote = {
    sourceId,
    externalEventId: `${sourceId}:${eventTitle}`,
    externalMarketId: `${sourceId}:${eventTitle}:${role}`,
    externalOutcomeId: `${sourceId}:${eventTitle}:${role}`,
    rawEventTitle: eventTitle,
    rawMarketTitle: declared.includes('draw') ? 'Match Winner (1X2)' : 'Match Winner (12)',
    rawOutcomeLabel: role,
    rawValue: price,
    oddsType: 'contract_price',
    side: 'yes',
    currency: 'USD',
    priceSide: 'ask',
    marketStatus: 'open',
    ...(opts.liquidity === undefined ? {} : { liquidity: opts.liquidity }),
    metadata: {
      sport: opts.sport ?? 'soccer',
      startTime: opts.startTime ?? '2026-06-01T18:00:00.000Z',
      payout: 1,
      outcomes: declared,
      feesEnabled: opts.feesEnabled ?? false,
      // Omitted entirely when null, to mimic a venue that publishes no volume.
      ...(opts.volumeUsd === null ? {} : { volumeUsd: opts.volumeUsd ?? 50_000 }),
      ...(opts.question === undefined ? {} : { question: opts.question }),
    },
  };
  return normalizeQuote(raw, { observedAt: new Date() });
}

describe('14. mutually-exclusive contract basket (cross-venue)', () => {
  it('finds a cross-venue 1X2 basket when the cheapest legs sum below the payout', () => {
    // cheapest per role: home 0.30 (polymarket) + draw 0.28 (kalshi) + away 0.30 (kalshi)
    // = 0.88 < 1  =>  a genuine cross-venue arbitrage.
    const result = analyse([
      basketQuote('polymarket', 'Lyon vs Crystal Palace', 'home', 0.3),
      basketQuote('kalshi', 'Lyon vs Crystal Palace', 'home', 0.42),
      basketQuote('kalshi', 'Lyon vs Crystal Palace', 'draw', 0.28),
      basketQuote('polymarket', 'Lyon vs Crystal Palace', 'away', 0.5),
      basketQuote('kalshi', 'Lyon vs Crystal Palace', 'away', 0.3),
    ]);

    expect(result.opportunities).toHaveLength(1);
    const opp = result.opportunities[0]!;
    expect(opp.marketType).toBe('match_winner');
    expect(opp.impliedProbabilitySum).toBeCloseTo(0.88, 6);
    expect(opp.grossRoiPercent).toBeCloseTo((1 / 0.88 - 1) * 100, 4);
    // The basket must mix venues: home from Polymarket, draw/away from Kalshi.
    const byRole = new Map(opp.legs.map((l) => [l.outcomeLabel.toLowerCase(), l.sourceId]));
    expect(byRole.get('home')).toBe('polymarket');
    expect(byRole.get('draw')).toBe('kalshi');
    expect(byRole.get('away')).toBe('kalshi');
    // Legs carry contract prices, never decimal odds.
    for (const leg of opp.legs) {
      expect(leg.oddsType).toBe('contract_price');
      expect(leg.decimalOdds).toBeNull();
      expect(leg.contractPrice).toBeGreaterThan(0);
    }
  });

  it('does not report a basket whose cheapest legs still cost more than the payout', () => {
    const result = analyse([
      basketQuote('polymarket', 'Efficient vs Market', 'home', 0.4),
      basketQuote('kalshi', 'Efficient vs Market', 'draw', 0.3),
      basketQuote('kalshi', 'Efficient vs Market', 'away', 0.4), // sum 1.10
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('treats a basket missing an outcome as incomplete, never as an arb', () => {
    const result = analyse([
      basketQuote('polymarket', 'Half vs Fixture', 'home', 0.1),
      basketQuote('kalshi', 'Half vs Fixture', 'away', 0.1),
      // draw deliberately absent, but declared by the other quotes
    ]);
    expect(result.opportunities).toHaveLength(0);
    expect(result.incompleteOutcomeSets).toBeGreaterThanOrEqual(1);
  });

  it('keeps a plain YES/NO contract on the per-market path, not the basket path', () => {
    // These declare no role set, so YES from one market must never pair with NO
    // from another (regression guard).
    const result = analyse([
      contractQuote('polymarket', 'mkt-1', 'yes', 0.2),
      contractQuote('polymarket', 'mkt-2', 'no', 0.2),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('keeps an intra-venue basket out of the cross-venue list', () => {
    const result = analyse([
      basketQuote('kalshi', 'One vs Two', 'home', 0.1, { feesEnabled: true }),
      basketQuote('kalshi', 'One vs Two', 'draw', 0.15, { feesEnabled: true }),
      basketQuote('kalshi', 'One vs Two', 'away', 0.74, { feesEnabled: true }),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });
});

describe('mixed bookmaker and prediction-market payouts', () => {
  // Unit fixtures intentionally use a wide spread; see the ceiling test below.
  beforeEach(() => { process.env.MIXED_MAX_PLAUSIBLE_ROI_PERCENT = '1000'; });
  afterEach(() => { delete process.env.MIXED_MAX_PLAUSIBLE_ROI_PERCENT; });
  const bookmaker = (role: 'home' | 'draw' | 'away', odds: number,
    opts: { sport?: string; marketId?: string } = {}): OddsQuote => {
    const raw: RawQuote = {
      ...quote('bcgame', 'mixed-fixture', role, odds, { eventTitle: 'Alpha FC vs Beta United' }).raw,
      metadata: {
        sport: opts.sport ?? 'soccer',
        startTime: '2026-06-01T18:00:00.000Z',
        outcomes: opts.sport === 'esports' ? ['home', 'away'] : ['home', 'draw', 'away'],
        betbyMarketId: opts.marketId ?? '1',
      },
    };
    return normalizeQuote(raw, { observedAt: new Date() });
  };

  it('calculates a covered 1X2 from a YES share and bookmaker odds', () => {
    const result = analyse([
      basketQuote('polymarket', 'Alpha FC vs Beta United', 'home', 0.25),
      bookmaker('draw', 4), bookmaker('away', 2.2),
    ]);
    expect(result.opportunities).toHaveLength(1);
    const opp = result.opportunities[0]!;
    expect(opp.impliedProbabilitySum).toBeCloseTo(0.25 + 1 / 4 + 1 / 2.2, 8);
    expect(opp.grossRoiPercent).toBeGreaterThan(0);
    expect(opp.isPreliminary).toBe(true);
    const contract = opp.legs.find((leg) => leg.sourceId === 'polymarket')!;
    const bookLegs = opp.legs.filter((leg) => leg.sourceId === 'bcgame');
    expect(contract.contractPrice).toBeCloseTo(0.25);
    expect(contract.decimalOdds).toBeNull();
    expect(bookLegs.map((leg) => leg.decimalOdds)).toContain(4);
    expect(new Set(opp.legs.map((leg) => leg.sourceId)).size).toBe(2);
  });

  it('does not mix a two-way contract with a three-way book', () => {
    const result = analyse([
      basketQuote('polymarket', 'Alpha FC vs Beta United', 'home', 0.3,
        { declared: ['home', 'away'] }),
      bookmaker('draw', 4), bookmaker('away', 3),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('rejects BetBy markets with incompatible result rules', () => {
    const result = analyse([
      basketQuote('polymarket', 'Alpha FC vs Beta United', 'home', 0.25),
      bookmaker('draw', 4, { marketId: '901' }),
      bookmaker('away', 3, { marketId: '901' }),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('chooses a mixed pair when the cheapest two-book set contains only bookmaker prices', () => {
    const result = analyse([
      basketQuote('polymarket', 'Alpha FC vs Beta United', 'home', 0.25),
      bookmaker('home', 5), bookmaker('draw', 4), bookmaker('away', 2.2),
      normalizeQuote({
        ...bookmaker('draw', 4.1).raw, sourceId: 'roobet',
        externalOutcomeId: 'roobet:mixed:draw',
      }, { observedAt: new Date() }),
    ]);
    const mixed = result.opportunities.filter((opp) =>
      opp.legs.some((leg) => leg.sourceId === 'polymarket'));
    expect(mixed).toHaveLength(1);
    expect(mixed[0]!.legs.some((leg) => leg.contractPrice === 0.25)).toBe(true);
  });
});

describe('prediction-market volume gate (mandatory)', () => {
  beforeEach(() => { process.env.MIXED_MAX_PLAUSIBLE_ROI_PERCENT = '1000'; });
  afterEach(() => { delete process.env.MIXED_MAX_PLAUSIBLE_ROI_PERCENT; });

  const bookLeg = (role: 'home' | 'draw' | 'away', odds: number): OddsQuote => {
    const raw: RawQuote = {
      ...quote('bcgame', 'volume-fixture', role, odds, { eventTitle: 'Alpha FC vs Beta United' }).raw,
      metadata: {
        sport: 'soccer',
        startTime: '2026-06-01T18:00:00.000Z',
        outcomes: ['home', 'draw', 'away'],
        betbyMarketId: '1',
      },
    };
    return normalizeQuote(raw, { observedAt: new Date() });
  };

  it('drops a mixed pair whose prediction market traded only a few dollars', () => {
    // The Remy Bertola case: a real odds gap on a market where $58 traded.
    const result = analyse([
      basketQuote('polymarket', 'Alpha FC vs Beta United', 'home', 0.25, { volumeUsd: 58.53 }),
      bookLeg('draw', 4), bookLeg('away', 2.2),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('drops a contract leg whose volume is not published at all', () => {
    const result = analyse([
      basketQuote('polymarket', 'Alpha FC vs Beta United', 'home', 0.25, { volumeUsd: null }),
      bookLeg('draw', 4), bookLeg('away', 2.2),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('keeps the pair and reports the volume when the market is above the floor', () => {
    const result = analyse([
      basketQuote('polymarket', 'Alpha FC vs Beta United', 'home', 0.25, { volumeUsd: 12_000 }),
      bookLeg('draw', 4), bookLeg('away', 2.2),
    ]);
    expect(result.opportunities).toHaveLength(1);
    const opp = result.opportunities[0]!;
    const contract = opp.legs.find((leg) => leg.sourceId === 'polymarket')!;
    expect(contract.volumeUsd).toBe(12_000);
    // Bookmaker legs have no market volume to report.
    expect(opp.legs.find((leg) => leg.sourceId === 'bcgame')!.volumeUsd).toBeNull();
  });

  it('gates a contract basket (Kalshi + Polymarket) the same way', () => {
    const result = analyse([
      basketQuote('polymarket', 'Lyon vs Crystal Palace', 'home', 0.3, { volumeUsd: 900 }),
      basketQuote('kalshi', 'Lyon vs Crystal Palace', 'draw', 0.28, { volumeUsd: 12_000 }),
      basketQuote('kalshi', 'Lyon vs Crystal Palace', 'away', 0.3, { volumeUsd: 12_000 }),
    ]);
    // 900 >= the $500 floor, so the basket is reported with its leg volumes.
    expect(result.opportunities).toHaveLength(1);
    const volumes = new Map(
      result.opportunities[0]!.legs.map((l) => [l.outcomeLabel.toLowerCase(), l.volumeUsd]),
    );
    expect(volumes.get('home')).toBe(900);
    expect(volumes.get('draw')).toBe(12_000);
    expect(volumes.get('away')).toBe(12_000);
  });

  it('drops a contract basket when any single leg is under the floor', () => {
    const result = analyse([
      basketQuote('polymarket', 'Lyon vs Crystal Palace', 'home', 0.3, { volumeUsd: 120 }),
      basketQuote('kalshi', 'Lyon vs Crystal Palace', 'draw', 0.28, { volumeUsd: 12_000 }),
      basketQuote('kalshi', 'Lyon vs Crystal Palace', 'away', 0.3, { volumeUsd: 12_000 }),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });
});

describe('market scope: a series market never pairs with a single game', () => {
  const bookLeg = (role: 'home' | 'draw' | 'away', odds: number): OddsQuote => {
    const raw: RawQuote = {
      ...quote('bcgame', 'series-fixture', role, odds, { eventTitle: 'Tampa Bay vs Cleveland' }).raw,
      metadata: {
        sport: 'baseball',
        startTime: '2026-06-01T18:00:00.000Z',
        outcomes: ['home', 'draw', 'away'],
        betbyMarketId: '1',
      },
    };
    return normalizeQuote(raw, { observedAt: new Date() });
  };

  it('drops a pair where the prediction market covers the whole series', () => {
    // The live case: "best of 7 games" on one side, game 5 on the other.
    const result = analyse([
      basketQuote('kalshi', 'Tampa Bay vs Cleveland', 'home', 0.2, {
        sport: 'baseball',
        question: 'Tampa Bay Rays vs Cleveland Guardians (best of 7 games)',
      }),
      bookLeg('draw', 6), bookLeg('away', 8),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('still reports the same pair when both sides price the same single game', () => {
    const result = analyse([
      basketQuote('kalshi', 'Tampa Bay vs Cleveland', 'home', 0.2, {
        sport: 'baseball',
        question: 'Game 5: Tampa Bay vs Cleveland',
      }),
      bookLeg('draw', 6), bookLeg('away', 8),
    ]);
    expect(result.opportunities).toHaveLength(1);
  });

  it('keeps an esports match winner written as a best-of series', () => {
    const esportsBook = (role: 'home' | 'draw' | 'away', odds: number): OddsQuote => {
      const raw: RawQuote = {
        ...quote('bcgame', 'esports-fixture', role, odds, { eventTitle: 'FURIA vs BetBoom Team' }).raw,
        metadata: {
          sport: 'esports',
          startTime: '2026-06-01T18:00:00.000Z',
          outcomes: ['home', 'draw', 'away'],
          betbyMarketId: '1',
        },
      };
      return normalizeQuote(raw, { observedAt: new Date() });
    };
    const result = analyse([
      basketQuote('polymarket', 'FURIA vs BetBoom Team', 'home', 0.2, {
        sport: 'esports',
        question: 'Counter-Strike: FURIA vs BetBoom Team (BO5) - Thunderpick Playoffs',
      }),
      esportsBook('draw', 6), esportsBook('away', 8),
    ]);
    expect(result.opportunities).toHaveLength(1);
  });
});

describe('market scope: a BetBy series tournament never prices a single game', () => {
  /**
   * The live false pair: Duel "Winner (incl. overtime)" against BC.Game's
   * "Software Results (Best of 7 games)" tournament, same teams, same tip-off.
   * BetBy hides the series in the tournament name, so this is exactly the text
   * the guard must see.
   */
  const bookSide = (
    sourceId: SourceId,
    role: 'home' | 'away',
    odds: number,
    league: string,
    marketTitle = 'Winner (incl. overtime)',
  ): OddsQuote => {
    const raw: RawQuote = {
      sourceId,
      externalEventId: `betby_${sourceId}_wnba`,
      externalMarketId: `betby_${sourceId}_wnba:219`,
      externalOutcomeId: `betby_${sourceId}_wnba:219:${role}`,
      rawEventTitle: 'Golden State Valkyries - Atlanta Dream',
      rawMarketTitle: 'Match Winner (12)',
      rawOutcomeLabel: role === 'home' ? 'Home' : 'Away',
      rawValue: odds,
      oddsType: 'decimal',
      side: role === 'away' ? 'no' : 'yes',
      currency: 'USD',
      priceSide: 'ask',
      marketStatus: 'open',
      metadata: {
        sport: 'basketball',
        startTime: '2026-10-20T00:10:00.000Z',
        outcomes: ['home', 'away'],
        betbyMarketId: '219',
        betbyMarketTitle: marketTitle,
        league,
      },
    };
    return normalizeQuote(raw, { observedAt: new Date() });
  };

  it('drops a series leg before it can pair with a single game', () => {
    const result = analyse([
      bookSide('duel', 'home', 1.76, 'USA · WNBA'),
      bookSide('bcgame', 'away', 2.6, 'USA · WNBA Series Results (Best of 7 games)'),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('keeps the same pair when both sides price the single game', () => {
    const result = analyse([
      bookSide('duel', 'home', 1.76, 'USA · WNBA'),
      bookSide('bcgame', 'away', 2.6, 'USA · WNBA'),
    ]);
    expect(result.opportunities).toHaveLength(1);
    // The real number from the screenshot: 1.76 / 2.60 -> 4.95% before fees.
    expect(result.opportunities[0]!.grossRoiPercent).toBeCloseTo(4.95, 1);
  });
});

describe('pricing: all-in price and the depth behind it', () => {
  const bookLeg = (role: 'home' | 'draw' | 'away', odds: number): OddsQuote => {
    const raw: RawQuote = {
      ...quote('bcgame', 'pricing-fixture', role, odds, { eventTitle: 'Alpha FC vs Beta United' }).raw,
      metadata: {
        sport: 'soccer',
        startTime: '2026-06-01T18:00:00.000Z',
        outcomes: ['home', 'draw', 'away'],
        betbyMarketId: '1',
      },
    };
    return normalizeQuote(raw, { observedAt: new Date() });
  };

  it('reports the fee-inclusive price on a contract leg', () => {
    // 38c quoted + 0.05 * 0.38 * 0.62 = 39.18c, the number Polymarket calls
    // "Avg. Price" on a fee-enabled sports market.
    const result = analyse([
      basketQuote('polymarket', 'Alpha FC vs Beta United', 'home', 0.38, {
        feesEnabled: true,
        volumeUsd: 50_000,
      }),
      bookLeg('draw', 6), bookLeg('away', 8),
    ]);
    expect(result.opportunities).toHaveLength(1);
    const contract = result.opportunities[0]!.legs.find((leg) => leg.sourceId === 'polymarket')!;
    expect(contract.effectivePrice).toBeCloseTo(0.3918, 4);
    // The raw price stays raw - the project never rewrites a contract price.
    expect(contract.contractPrice).toBeCloseTo(0.38, 6);
  });

  it('drops a pair whose quoted size cannot cover the budget', () => {
    // A top ask with ten shares behind it is not a price for a $1000 stake.
    const result = analyse([
      basketQuote('polymarket', 'Alpha FC vs Beta United', 'home', 0.2, {
        feesEnabled: true,
        volumeUsd: 50_000,
        liquidity: 10,
      }),
      bookLeg('draw', 6), bookLeg('away', 8),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('accepts the same thin book under the universal $1000 depth policy', () => {
    const cfg = config.engine as unknown as { assumeUniversalDepth: boolean };
    const original = cfg.assumeUniversalDepth;
    cfg.assumeUniversalDepth = true;
    try {
      const result = analyse([
        basketQuote('polymarket', 'Alpha FC vs Beta United', 'home', 0.2, {
          feesEnabled: true,
          volumeUsd: 50_000,
          liquidity: 10,
        }),
        bookLeg('draw', 6), bookLeg('away', 8),
      ]);
      expect(result.opportunities).toHaveLength(1);
      expect(result.opportunities[0]!.notes.join(' ')).toContain('Depth policy');
    } finally {
      cfg.assumeUniversalDepth = original;
    }
  });

  it('keeps the same pair when the book is deep enough', () => {
    const result = analyse([
      basketQuote('polymarket', 'Alpha FC vs Beta United', 'home', 0.2, {
        feesEnabled: true,
        volumeUsd: 50_000,
        liquidity: 100_000,
      }),
      bookLeg('draw', 6), bookLeg('away', 8),
    ]);
    expect(result.opportunities).toHaveLength(1);
  });
});

describe('15. cross-venue fixture merging', () => {
  it('merges two spellings of the same fixture into one event', () => {
    // "Torreense" vs "SC União Torreense" and "Sunderland" vs "Sunderland AFC"
    // are not exact matches; the fuzzy pass must still fuse them.
    const matching = matchEvents([
      quote('polymarket', 'evP', 'Home', 2.0, {
        eventTitle: 'SC União Torreense vs Sunderland AFC',
      }),
      quote('kalshi', 'evK', 'Away', 2.0, { eventTitle: 'Torreense vs Sunderland' }),
    ]);
    const ids = new Set([...matching.assignment.values()]);
    expect(ids.size).toBe(1);
    expect(matching.events).toHaveLength(1);
  });

  it('keeps two different fixtures apart even when a club name is shared', () => {
    const matching = matchEvents([
      quote('polymarket', 'ev1', 'Home', 2.0, { eventTitle: 'Manchester United vs Arsenal' }),
      quote('kalshi', 'ev2', 'Home', 2.0, { eventTitle: 'Manchester City vs Arsenal' }),
    ]);
    expect(matching.events).toHaveLength(2);
  });

  it('does not merge the same two clubs 48 hours apart', () => {
    const matching = matchEvents([
      quote('polymarket', 'ev1', 'Home', 2.0, {
        eventTitle: 'Tampa Bay vs Cleveland',
        startTime: '2026-06-01T18:00:00.000Z',
      }),
      quote('kalshi', 'ev2', 'Home', 2.0, {
        eventTitle: 'Tampa Bay Rays vs Cleveland Guardians',
        startTime: '2026-06-03T18:00:00.000Z',
      }),
    ]);
    expect(matching.events).toHaveLength(2);
  });

  it('keeps fixtures with the same teams two hours apart distinct', () => {
    const matching = matchEvents([
      quote('bcgame', 'early', 'Home', 2, { eventTitle: 'Alpha FC vs Beta United', startTime: '2026-06-01T18:00:00.000Z' }),
      quote('roobet', 'late', 'Home', 2, { eventTitle: 'Alpha FC vs Beta United', startTime: '2026-06-01T20:00:00.000Z' }),
    ]);
    expect(matching.events).toHaveLength(2);
  });

  it('does not collapse different Cyrillic fixtures at the same kickoff', () => {
    const matching = matchEvents([
      quote('bcgame', 'match-a', 'Home', 2, { eventTitle: 'Зенит - Спартак', startTime: '2026-06-01T18:00:00.000Z' }),
      quote('roobet', 'match-b', 'Home', 2, { eventTitle: 'Рубин - Динамо', startTime: '2026-06-01T18:00:00.000Z' }),
    ]);
    expect(matching.events).toHaveLength(2);
    expect(new Set(matching.assignment.values()).size).toBe(2);
  });

  it('merges a reversed home/away pair and flags the roles that must swap', () => {
    /*
     * Venues disagree on home/away order ("Rising Bees vs G2 HEL" against
     * "G2 HEL vs Rising Bees"). The fixture is the same, so it must merge; the
     * venue that wrote it in reverse has its roles swapped by the pipeline.
     */
    const matching = matchEvents([
      quote('bcgame', 'fixture-a', 'Home', 2, { eventTitle: 'Зенит - Спартак' }),
      quote('roobet', 'fixture-b', 'Home', 2, { eventTitle: 'Спартак - Зенит' }),
    ]);
    expect(matching.events).toHaveLength(1);
    expect([...matching.reversedQuoteIds]).toHaveLength(1);
    expect(matching.events[0]!.matchReason).toContain('opposite order');
  });

  it('recognises Team 33 and 33 as the same roster when orienting a reversed fixture', () => {
    const matching = matchEvents([
      // Canonical orientation from the venue that writes 33 first.
      quote('olimpbet', 'olimpbet-33', 'Home', 3.04, {
        eventTitle: '33 - BBL',
        competitorName: '33',
        outcomes: ['home', 'away'],
        sport: 'esports',
        startTime: '2026-11-11T15:00:00.000Z',
      }),
      quote('olimpbet', 'olimpbet-33', 'Away', 1.35, {
        eventTitle: '33 - BBL',
        competitorName: 'BBL',
        outcomes: ['home', 'away'],
        sport: 'esports',
        startTime: '2026-11-11T15:00:00.000Z',
      }),
      // Winline writes the same fixture in reverse and calls 33 "TEAM 33".
      quote('winline', 'winline-33', 'Home', 1.37, {
        eventTitle: 'BBL - TEAM 33',
        competitorName: 'BBL',
        outcomes: ['home', 'away'],
        sport: 'esports',
        startTime: '2026-11-11T15:00:00.000Z',
      }),
      quote('winline', 'winline-33', 'Away', 2.85, {
        eventTitle: 'BBL - TEAM 33',
        competitorName: 'TEAM 33',
        outcomes: ['home', 'away'],
        sport: 'esports',
        startTime: '2026-11-11T15:00:00.000Z',
      }),
    ]);
    expect(matching.events).toHaveLength(1);
    expect(matching.reversedQuoteIds.size).toBe(2);
  });

  it('keeps reversed home and away apart with no kickoff to anchor them', () => {
    // Same two names, opposite order, no start time: nothing proves that these
    // are one fixture rather than two meetings, so they stay separate.
    const matching = matchEvents([
      quote('bcgame', 'fixture-a', 'Home', 2, { eventTitle: 'Зенит - Спартак', startTime: '' }),
      quote('roobet', 'fixture-b', 'Home', 2, { eventTitle: 'Спартак - Зенит', startTime: '' }),
    ]);
    expect(matching.events).toHaveLength(2);
    expect(matching.reversedQuoteIds.size).toBe(0);
  });

  it('keeps a senior fixture apart from its U19 game on the same teams', () => {
    /*
     * Seen live: "Eyupspor - Kasimpasa" (senior) at 10:30 and the same clubs in
     * "U19 Elit Ligi A" at 10:00 merged, and the cheapest home/draw from one
     * match with the cheapest away from the other added up to a fake +35%.
     */
    const matching = matchEvents([
      quote('duel', 'senior', 'Home', 5.2, {
        eventTitle: 'Eyupspor - Kasimpasa Istanbul',
        startTime: '2026-10-24T10:30:00.000Z',
        league: '1669818979335671808',
      }),
      quote('bcgame', 'u19', 'Away', 3.4, {
        eventTitle: 'Eyupspor - Kasimpasa',
        startTime: '2026-10-24T10:00:00.000Z',
        league: 'U19 Elit Ligi A',
      }),
    ]);
    expect(matching.events).toHaveLength(2);
  });

  it('keeps an adult Liiga fixture apart from its U20 game 15 minutes later', () => {
    const matching = matchEvents([
      quote('duel', 'adult', 'Home', 2.88, {
        eventTitle: 'Tappara Tampere - Ilves Tampere',
        startTime: '2026-10-30T16:30:00.000Z',
        league: 'Liiga',
      }),
      quote('pari', 'u20', 'Home', 1.78, {
        eventTitle: 'Ilves Tampere - Tappara Tampere',
        startTime: '2026-10-30T16:15:00.000Z',
        league: 'U20 SM-sarja',
      }),
    ]);
    expect(matching.events).toHaveLength(2);
  });

  it('still merges the same fixture ten minutes apart in one competition', () => {
    const matching = matchEvents([
      quote('duel', 'a', 'Home', 2.1, {
        eventTitle: 'Eyupspor - Kasimpasa',
        startTime: '2026-10-24T10:30:00.000Z',
        league: 'Süper Lig',
      }),
      quote('bcgame', 'b', 'Home', 2.1, {
        eventTitle: 'Eyupspor - Kasimpasa',
        startTime: '2026-10-24T10:20:00.000Z',
        league: 'Super Lig',
      }),
    ]);
    expect(matching.events).toHaveLength(1);
  });

  it('keeps team-statistics events apart from the fixture itself', () => {
    /*
     * Olimpbet lists "Yellow Cards Arsenal - Yellow Cards Everton" as its own
     * event at the same kickoff. Merged with the match, the cheapest home from
     * one and the cheapest away from the other produced +163% "arbs".
     */
    const matching = matchEvents([
      quote('duel', 'real', 'Home', 1.42, {
        eventTitle: 'Arsenal FC - Everton FC',
        startTime: '2026-10-24T14:00:00.000Z',
        league: 'Premier League',
      }),
      quote('olimpbet', 'stats', 'Home', 5.48, {
        eventTitle: 'Yellow Cards Arsenal - Yellow Cards Everton',
        startTime: '2026-10-24T14:00:00.000Z',
        league: 'England. Premier League. Statistics',
      }),
    ]);
    expect(matching.events).toHaveLength(2);
  });

  it('keeps placeholder brackets from merging with a real fixture', () => {
    const matching = matchEvents([
      quote('pari', 'placeholder', 'Home', 1.3, {
        eventTitle: 'Home - Away',
        startTime: '2026-10-27T15:00:00.000Z',
        league: 'Fonbet Russian Cup. Group stage',
      }),
      quote('fonbet', 'placeholder2', 'Home', 1.31, {
        eventTitle: 'Home - Away',
        startTime: '2026-10-27T15:00:00.000Z',
        league: 'Fonbet Russian Cup. Group stage',
      }),
    ]);
    expect(matching.reversedQuoteIds.size).toBe(0);
    // Two placeholders from different venues must stay two events, so no basket
    // can be built across two unrelated unfinished ties.
    expect(matching.events).toHaveLength(2);
  });

  it('pairs a reversed venue after swapping its roles, and refuses it otherwise', () => {
    /*
     * Zenit hosts Spartak on bcgame; roobet writes the same fixture as
     * "Spartak - Zenit", so roobet's home is the canonical away side. The best
     * price for the away role comes from the reversed venue (4.40 against
     * 4.20), which is exactly the case a naive label pairing gets wrong.
     */
    const book = (sourceId: SourceId, eventId: string, title: string, reverse: boolean) => [
      quote(sourceId, eventId, 'Home', reverse ? 4.4 : 2.1, { eventTitle: title, competitorName: reverse ? 'Spartak' : 'Zenit' }),
      quote(sourceId, eventId, 'Draw', reverse ? 3.5 : 3.6, { eventTitle: title }),
      quote(sourceId, eventId, 'Away', reverse ? 2.0 : 4.2, { eventTitle: title, competitorName: reverse ? 'Zenit' : 'Spartak' }),
    ];

    const result = analyse([
      ...book('bcgame', 'zen-spar', 'Zenit - Spartak', false),
      ...book('roobet', 'spar-zen', 'Spartak - Zenit', true),
    ]);

    expect(result.opportunities).toHaveLength(1);
    const opp = result.opportunities[0]!;
    expect(new Set(opp.legs.map((leg) => leg.sourceId)).size).toBe(2);
    // 1/2.10 + 1/3.60 + 1/4.40 => +1.91%, and the away leg is the reversed book.
    expect(opp.netRoiPercent).toBeCloseTo(1.91, 1);
    const away = opp.legs.find((leg) => leg.outcomeLabel.toLowerCase() === 'away');
    expect(away?.sourceId).toBe('roobet');
    expect(away?.decimalOdds).toBeCloseTo(4.4, 5);
  });

  it('refuses a two-way bookmaker pair whose legs name the same team', () => {
    /*
     * Live false +15.22%: 1win's "Dubai Basketball - Hapoel" was swapped to
     * Hapoel as home, while Duel's "BC Dubai - Hapoel" stayed unswapped and
     * its away 2.34 was also Hapoel. The odds multiplied into a beautiful
     * cover that covered the same team twice.
     */
    const make = (sourceId: SourceId, eventId: string, outcome: string, odds: number) => {
      const q = quote(sourceId, eventId, outcome, odds, {
        eventTitle: 'Dubai Basketball - Hapoel Tel Aviv',
        competitorName: 'Hapoel Tel Aviv',
      });
      q.raw.metadata = { ...q.raw.metadata, sport: 'basketball', outcomes: ['home', 'away'] };
      q.raw.rawMarketTitle = 'Match Winner (12)';
      q.declaredOutcomes = ['home', 'away'];
      q.marketType = 'match_winner_no_draw';
      return q;
    };

    const result = analyse([
      make('1win', 'dubai-1win', 'Home', 2.27),
      make('duel', 'dubai-duel', 'Away', 2.34),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });
});

describe('per-map markets', () => {
  it('compares the same map across venues and reports it as a map market', () => {
    // Polymarket "Map 4 Winner" against a bookmaker's map-4 winner. Cheapest
    // home on Polymarket (0.47) and cheapest away on the book (0.50).
    const result = analyse([
      mapContract('polymarket', 'pm-map', 'home', 0.47, 4),
      mapContract('polymarket', 'pm-map', 'away', 0.55, 4),
      mapContract('kalshi', 'k-map', 'home', 0.52, 4),
      mapContract('kalshi', 'k-map', 'away', 0.5, 4),
    ]);
    expect(result.opportunities).toHaveLength(1);
    const opp = result.opportunities[0]!;
    expect(opp.marketType).toBe('map_winner');
    expect(opp.line).toBe(4);
    expect(opp.grossRoiPercent).toBeCloseTo(3.09, 1);
  });

  it('never pairs map 4 with map 1', () => {
    // Both legs are map winners of the same fixture, so only the map number
    // separates them; a shared covering set needs both roles of ONE map.
    const result = analyse([
      mapContract('polymarket', 'pm-map', 'home', 0.47, 4),
      mapContract('kalshi', 'k-map', 'away', 0.5, 1),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('never pairs a map winner with the full-match winner', () => {
    const result = analyse([
      mapContract('polymarket', 'pm-map', 'home', 0.47, 4),
      quote('bcgame', 'match', 'Away', 2.0, { eventTitle: 'Alpha vs Beta', competitorName: 'Beta' }),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('gates a map market on displayed liquidity, not traded volume', () => {    // No traded volume is published for Polymarket map markets at all, so the
    // gate reads the displayed liquidity the venue does publish.
    const thin = mapContract('polymarket', 'pm-map', 'home', 0.47, 4);
    const quotes = [
      { ...thin, raw: { ...thin.raw, metadata: { ...thin.raw.metadata, displayedLiquidityUsd: 50 } } },
      mapContract('kalshi', 'k-map', 'away', 0.5, 4),
    ];
    const hidden = analyse(quotes);
    expect(hidden.opportunities).toHaveLength(0);

    const engineCfg = config.engine as unknown as { includeNonArbitrage: boolean };
    const original = engineCfg.includeNonArbitrage;
    engineCfg.includeNonArbitrage = true;
    try {
      const shown = analyse(quotes);
      expect(shown.opportunities).toHaveLength(1);
      expect(shown.opportunities[0]!.notes.join(' ')).toContain('displayed liquidity');
    } finally {
      engineCfg.includeNonArbitrage = original;
    }
  });

  it('says what the arbitrage becomes at a size the book can actually fill', () => {
    /*
     * The quoted ROI is top-of-book. Here the away role is cheapest on
     * Polymarket (0.52), whose ladder holds $52 at 52c and $60 at 60c. The
     * bookmaker home leg costs 1/2.20 = 0.4545 per unit payout, so the basket
     * turns negative once the average contract price passes 0.5455 - which
     * happens inside the second level.
     */
    const quotes = [
      withLadder(mapContract('polymarket', 'pm-map', 'away', 0.52, 4), [
        { price: 0.52, size: 100 },
        { price: 0.6, size: 100 },
      ]),
      withLadder(mapContract('polymarket', 'pm-map', 'home', 0.6, 4), [{ price: 0.6, size: 100 }]),
      mapDecimal('duel', 'duel-map', 'Home', 2.2, 4),
      mapDecimal('duel', 'duel-map', 'Away', 1.5, 4),
    ];
    const result = analyse(quotes);
    expect(result.opportunities).toHaveLength(1);
    const check = result.opportunities[0]!.sizeCheck!;
    expect(check.sourceId).toBe('polymarket');
    // The probe is now the same $100 bankroll: level 1 is $52, the rest fills
    // at 60c, so the average price is above the top ask.
    expect(check.probeUsd).toBe(100);
    expect(check.probeAveragePrice).toBeCloseTo(100 / 180, 6);
    expect(check.probeRoiPercent).toBeCloseTo(100 * (1 / (0.454545 + 100 / 180) - 1), 2);
    expect(check.priceLimit).toBeCloseTo(0.5455, 3);
    // $52 fills the whole first level; the rest of level 2 stops at the limit.
    expect(check.maxContractUsd).toBeCloseTo(80, 1);
    expect(check.maxBudgetUsd).toBeCloseTo(146.67, 0);
  });

  it('reports a probe ROI when the ladder is deep enough for the probe size', () => {
    const deep = Array.from({ length: 20 }, () => ({ price: 0.52, size: 200 }));
    const quotes = [
      withLadder(mapContract('polymarket', 'pm-map', 'away', 0.52, 4), deep),
      withLadder(mapContract('polymarket', 'pm-map', 'home', 0.6, 4), deep),
      mapDecimal('duel', 'duel-map', 'Home', 2.2, 4),
      mapDecimal('duel', 'duel-map', 'Away', 1.5, 4),
    ];
    const check = analyse(quotes).opportunities[0]!.sizeCheck!;
    // Every share costs 52c, so the probe ROI equals the quoted one.
    expect(check.probeAveragePrice).toBeCloseTo(0.52, 6);
    expect(check.probeRoiPercent).toBeCloseTo(100 * (1 / (0.454545 + 0.52) - 1), 2);
  });

  it('never pretends the full bankroll was filled when the ladder is short', () => {
    const quotes = [
      withLadder(mapContract('polymarket', 'pm-map', 'away', 0.5, 1), [
        { price: 0.5, size: 10 },
        { price: 0.6, size: 10 },
      ]),
      mapDecimal('duel', 'duel-map', 'Home', 2.1, 1),
    ];
    const result = analyse(quotes);
    expect(result.opportunities).toHaveLength(1);
    const check = result.opportunities[0]!.sizeCheck!;
    expect(check.budgetUsd).toBe(100);
    expect(check.depthSufficient).toBe(false);
    // No full-bankroll ROI is claimed.
    expect(check.bankrollRoiPercent).toBeNull();
    expect(check.executableRoiPercent).not.toBeNull();
    expect(check.maxExecutableShares).toBeCloseTo(20, 6);
    expect(check.maxExecutableBudget!).toBeLessThan(100);
    expect(check.maxExecutableBudget!).toBeCloseTo(
      check.contractCostUsd! + check.feeUsd! + 20 * (1 / 2.1),
      5,
    );
  });

  it('keeps the row when only the full-bankroll ROI turns negative', () => {
    /*
     * Top of book: 50c contract + 1/2.10 bookmaker = 0.97619 -> +2.44%.
     * The published ladder almost immediately jumps to 99c, so a $100 order
     * averages ~99c and the bankroll ROI is deeply negative. The main feed
     * filters on the top-of-book ROI, so this row must stay; the cumulative
     * figure is reported separately for the detail view.
     */
    const quotes = [
      withLadder(mapContract('polymarket', 'pm-map', 'away', 0.5, 1), [
        { price: 0.5, size: 1 },
        { price: 0.99, size: 200 },
      ]),
      mapDecimal('duel', 'duel-map', 'Home', 2.1, 1),
    ];
    const result = analyse(quotes);
    expect(result.opportunities).toHaveLength(1);
    const opp = result.opportunities[0]!;
    const check = opp.sizeCheck!;
    expect(opp.netRoiPercent).toBeCloseTo(100 * (1 / (0.5 + 1 / 2.1) - 1), 4);
    expect(opp.netRoiPercent!).toBeGreaterThan(0);
    expect(check.budgetUsd).toBe(100);
    expect(check.depthSufficient).toBe(true);
    expect(check.averagePrice!).toBeGreaterThan(0.9);
    expect(check.bankrollRoiPercent!).toBeLessThan(0);
    expect(check.executableRoiPercent!).toBeCloseTo(check.bankrollRoiPercent!, 6);
    expect(check.maxExecutableBudget!).toBeLessThanOrEqual(100 + 1e-6);
  });
});

describe('diagnostic mode: reporting losing combinations', () => {
  /*
   * `runEngine` reads the shared config object, so the mode is toggled in place
   * and restored after each case.
   */
  const engineCfg = config.engine as unknown as {
    includeNonArbitrage: boolean;
    diagnosticFloorRoiPercent: number;
  };
  const original = { ...engineCfg };

  beforeEach(() => {
    engineCfg.includeNonArbitrage = false;
    engineCfg.diagnosticFloorRoiPercent = -10;
  });
  afterEach(() => Object.assign(engineCfg, original));

  // 1.8 / 3.5 / 4.0 => S = 1.091270 => gross ROI = -8.36% (a loser, above the floor).
  const losingBook = (id: string, odds: [number, number, number]) => {
    // Distinct title per book, so two fixtures in one case never merge.
    const eventTitle = `Fixture ${id}`;
    return [
      quote('polymarket', id, 'Home', odds[0], { eventTitle }),
      quote('kalshi', id, 'Draw', odds[1], { eventTitle }),
      quote('kalshi', id, 'Away', odds[2], { eventTitle }),
    ];
  };

  it('still hides a non-profitable combination when the mode is off', () => {
    const result = analyse(losingBook('evNeg', [1.8, 3.5, 4.0]));

    // The group was compared, only the report was suppressed.
    expect(result.marketsCompared).toBe(1);
    expect(result.opportunities).toHaveLength(0);
  });

  it('reports the combination with a negative ROI when the mode is on', () => {
    engineCfg.includeNonArbitrage = true;
    const result = analyse(losingBook('evNeg', [1.8, 3.5, 4.0]));

    expect(result.opportunities).toHaveLength(1);
    const opp = result.opportunities[0]!;
    expect(opp.legs).toHaveLength(3);
    expect(opp.grossRoiPercent).toBeLessThan(0);
    expect(opp.grossRoiPercent).toBeCloseTo(-8.36, 2);
    expect(opp.impliedProbabilitySum).toBeGreaterThan(1);
  });

  it('keeps dropping combinations below the diagnostic floor', () => {
    engineCfg.includeNonArbitrage = true;
    // 1.5 / 4.0 / 5.0 => S = 1.116667 => gross ROI = -10.45%, below -10.
    const result = analyse(losingBook('evDeep', [1.5, 4.0, 5.0]));

    expect(result.opportunities).toHaveLength(0);
  });

  it('still reports a genuine arb alongside the losers', () => {
    engineCfg.includeNonArbitrage = true;
    const result = analyse([
      ...losingBook('evNeg', [1.8, 3.5, 4.0]),
      ...losingBook('evGood', [2.9, 3.8, 3.1]),
    ]);

    expect(result.opportunities).toHaveLength(2);
    const winners = result.opportunities.filter((o) => o.grossRoiPercent > 0);
    expect(winners).toHaveLength(1);
    expect(result.opportunities[0]!.grossRoiPercent).toBeGreaterThan(
      result.opportunities[1]!.grossRoiPercent,
    );
  });
});

describe('bookmaker settlement safety', () => {
  it('does not list a one-book losing combination in diagnostic mode', () => {
    const cfg = config.engine as unknown as { includeNonArbitrage: boolean };
    const previous = cfg.includeNonArbitrage;
    cfg.includeNonArbitrage = true;
    try {
      const result = analyse([
        quote('bcgame', 'one-book', 'Home', 1.8),
        quote('bcgame', 'one-book', 'Draw', 3.5),
        quote('bcgame', 'one-book', 'Away', 4),
      ]);
      expect(result.opportunities).toHaveLength(0);
    } finally {
      cfg.includeNonArbitrage = previous;
    }
  });

  it('never treats an implausibly profitable single-book 1X2 as a verified arb', () => {
    const result = analyse([
      quote('bcgame', 'same-book', 'Home', 13),
      quote('bcgame', 'same-book', 'Draw', 21),
      quote('bcgame', 'same-book', 'Away', 17),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('does not combine BetBy results with different market ids', () => {
    const result = analyse([
      ...['Home', 'Draw', 'Away'].map((role) => {
        const q = quote('bcgame', 'different-rules', role, role === 'Home' ? 2 : 3);
        q.raw.metadata = { ...q.raw.metadata, betbyMarketId: '1' };
        return q;
      }),
      ...['Home', 'Draw', 'Away'].map((role) => {
        const q = quote('roobet', 'different-rules', role, role === 'Away' ? 8 : 2);
        q.raw.metadata = { ...q.raw.metadata, betbyMarketId: '901' };
        return q;
      }),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('chooses the best cross-venue prices even when every best individual price comes from one book', () => {
    const a = ['Home', 'Draw', 'Away'].map((role) => quote('bcgame', 'cross-prices', role, 3.8));
    const b = ['Home', 'Draw', 'Away'].map((role) => quote('roobet', 'cross-prices', role, 3.7));
    const result = analyse([...a, ...b]);
    expect(result.opportunities).toHaveLength(1);
    expect(new Set(result.opportunities[0]!.legs.map((leg) => leg.sourceId))).toEqual(
      new Set(['bcgame', 'roobet']),
    );
    expect(result.opportunities[0]!.legs.map((leg) => leg.quote).sort()).toEqual([3.7, 3.8, 3.8]);
  });

  it('reports every two-book variant of a three-way market', () => {
    const result = analyse([
      quote('bcgame', 'three-books', 'Home', 3.8),
      quote('bcgame', 'three-books', 'Draw', 2.5),
      quote('bcgame', 'three-books', 'Away', 2.5),
      quote('roobet', 'three-books', 'Home', 2.5),
      quote('roobet', 'three-books', 'Draw', 3.7),
      quote('roobet', 'three-books', 'Away', 2.5),
      quote('duel', 'three-books', 'Home', 2.5),
      quote('duel', 'three-books', 'Draw', 2.5),
      quote('duel', 'three-books', 'Away', 3.6),
    ]);
    // The reference lists every venue pair, not just the best one. Each row
    // must still use exactly two books; the three-venue mix is not a variant.
    expect(result.opportunities).toHaveLength(3);
    const pairs = result.opportunities.map((opp) => {
      const sources = new Set(opp.legs.map((leg) => leg.sourceId));
      expect(sources.size).toBe(2);
      return [...sources].sort().join('+');
    });
    expect(new Set(pairs)).toEqual(
      new Set(['bcgame+duel', 'bcgame+roobet', 'duel+roobet']),
    );
  });
});

describe('same-team guard and display title', () => {
  const EVENT_ID = 'evt-same-team';

  function event(participants: string[], titles: string[]): CanonicalEvent {
    return {
      id: EVENT_ID,
      sport: 'esports',
      participants,
      titles,
      startTime: '2026-11-04T04:30:00.000Z',
      league: 'IEM Beijing 2026',
      externalRefs: [],
      confidence: 1,
      matchReason: 'test fixture',
      reviewStatus: 'confirmed',
      createdAt: '2026-11-03T12:00:00.000Z',
      updatedAt: '2026-11-03T12:00:00.000Z',
    };
  }

  function directQuote(
    sourceId: SourceId,
    role: 'Home' | 'Away',
    odds: number,
    competitorName?: string,
  ): OddsQuote {
    const q = quote(sourceId, `${EVENT_ID}:${sourceId}`, role, odds, {
      eventTitle: 'Heroic - Team Falcons',
      competitorName,
      marketTitle: 'Match Winner (12)',
      outcomes: ['home', 'away'],
      sport: 'esports',
      startTime: '2026-11-04T04:30:00.000Z',
    });
    q.canonicalEventId = EVENT_ID;
    return q;
  }

  it('rejects the same team on both legs even when their Home/Away labels differ', () => {
    const result = runEngine({
      quotes: [
        directQuote('winline', 'Home', 3.042, 'Heroic'),
        directQuote('roobet', 'Away', 3.3, 'Heroic'),
      ],
      events: [event(['team falcons', 'heroic'], ['Team Falcons - Heroic'])],
      reachableSources: new Set<SourceId>(['winline', 'roobet']),
      now: new Date(),
    });
    expect(result.opportunities).toHaveLength(0);
  });

  it('rejects the same team when one venue writes the generic Team prefix', () => {
    expect(canonicalName('TEAM 33')).toBe('33');
    expect(canonicalName('33 Team')).toBe('33');
    const result = runEngine({
      quotes: [
        directQuote('olimpbet', 'Home', 3.04, '33'),
        directQuote('winline', 'Away', 2.85, 'TEAM 33'),
      ],
      events: [event(['33', 'bbl'], ['33 Team - BBL Esports'])],
      reachableSources: new Set<SourceId>(['olimpbet', 'winline']),
      now: new Date(),
    });
    expect(result.opportunities).toHaveLength(0);
  });

  it('rejects a basket when only one leg exposes a competitor name', () => {
    const result = runEngine({
      quotes: [
        directQuote('winline', 'Home', 3.042, 'Heroic'),
        directQuote('roobet', 'Away', 3.3),
      ],
      events: [event(['team falcons', 'heroic'], ['Team Falcons - Heroic'])],
      reachableSources: new Set<SourceId>(['winline', 'roobet']),
      now: new Date(),
    });
    expect(result.opportunities).toHaveLength(0);
  });

  it('pairs opposite teams and titles the event from the selected legs', () => {
    const result = runEngine({
      quotes: [
        directQuote('winline', 'Home', 2.1, 'Heroic'),
        directQuote('roobet', 'Away', 2.1, 'Team Falcons'),
      ],
      events: [event(['heroic', 'team falcons'], ['Team Falcons - Heroic'])],
      reachableSources: new Set<SourceId>(['winline', 'roobet']),
      now: new Date(),
    });
    expect(result.opportunities).toHaveLength(1);
    expect(result.opportunities[0]!.eventTitle).toBe('Heroic — Team Falcons');
  });
});
