import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { normalizeName, normalizeQuote } from '../normalization/normalize.js';
import { matchEvents } from '../matching/eventMatcher.js';
import { runEngine } from '../engine/arbitrage.js';
import {
  buildBetbyEventUrl,
  eventsToQuotes,
  parseDescriptions,
  parsePrematchChunk,
} from '../session/betby.js';
import type { OddsQuote, RawQuote, SourceId } from '../domain/types.js';

function decimalQuote(
  sourceId: SourceId,
  outcome: 'home' | 'draw' | 'away',
  odds: number,
  opts: {
    outcomes: string[];
    marketTitle?: string;
    betbyMarketId?: string;
    event?: string;
    sport?: string;
  } = {
    outcomes: ['home', 'draw', 'away'],
  },
): OddsQuote {
  const marketTitle = opts.marketTitle ??
    (opts.outcomes.includes('draw') ? 'Match Winner (1X2)' : 'Match Winner (12)');
  const raw: RawQuote = {
    sourceId,
    externalEventId: opts.event ?? 'fixture-1',
    externalMarketId: `${sourceId}:${opts.event ?? 'fixture-1'}:mw`,
    externalOutcomeId: `${sourceId}:${opts.event ?? 'fixture-1'}:${outcome}`,
    rawEventTitle: 'Alpha FC vs Beta United',
    rawMarketTitle: marketTitle,
    rawOutcomeLabel: outcome,
    rawValue: odds,
    oddsType: 'decimal',
    side: outcome === 'away' ? 'no' : 'yes',
    currency: 'USD',
    priceSide: 'ask',
    eventUrl: `https://example.test/${sourceId}`,
    metadata: {
      sport: opts.sport ?? 'soccer',
      startTime: '2026-06-01T18:00:00.000Z',
      outcomes: opts.outcomes,
      betbyMarketId: opts.betbyMarketId,
    },
  };
  return normalizeQuote(raw, { observedAt: new Date() });
}

function contractQuote(sourceId: SourceId, role: 'home' | 'away', price: number): OddsQuote {
  const raw: RawQuote = {
    sourceId,
    externalEventId: 'fixture-1',
    externalMarketId: `${sourceId}:fixture-1`,
    externalOutcomeId: `${sourceId}:fixture-1:${role}`,
    rawEventTitle: 'Alpha FC vs Beta United',
    rawMarketTitle: 'Match Winner (12)',
    rawOutcomeLabel: role,
    rawValue: price,
    oddsType: 'contract_price',
    side: 'yes',
    currency: 'USD',
    priceSide: 'ask',
    marketStatus: 'open',
    eventUrl: 'https://polymarket.com/event/alpha-beta',
    metadata: {
      sport: 'basketball',
      startTime: '2026-06-01T18:00:00.000Z',
      payout: 1,
      outcomes: ['home', 'away'],
      volumeUsd: 50_000,
    },
  };
  return normalizeQuote(raw, { observedAt: new Date() });
}

function analyse(quotes: OddsQuote[], reviews?: Map<string, 'confirmed' | 'rejected'>) {
  const matching = matchEvents(quotes, reviews);
  for (const q of quotes) {
    const id = matching.assignment.get(q.id);
    if (id) q.canonicalEventId = id;
  }
  return runEngine({
    quotes,
    events: matching.events,
    reachableSources: new Set(),
    now: new Date(),
  });
}

describe('deep links', () => {
  it('flips "Lastname, Firstname" so tennis names match exports', () => {
    expect(normalizeName('Sabalenka, Aryna')).toBe(normalizeName('Aryna Sabalenka'));
  });

  it('copies the raw event link onto the normalized quote', () => {
    const q = normalizeQuote(decimalQuote('bcgame', 'home', 2).raw, { observedAt: new Date() });
    expect(q.eventUrl).toBe('https://example.test/bcgame');
  });

  it('builds a BetBy deep link in the style each brand actually uses', () => {
    const event = {
      id: '42',
      slug: 'alpha-beta',
      categorySlug: 'switzerland',
      tournamentSlug: 'national-league',
    } as Parameters<typeof buildBetbyEventUrl>[2];
    // BC.Game routes by path...
    expect(buildBetbyEventUrl('bcgame', 'ice-hockey', event))
      .toBe('https://bc.game/sports/ice-hockey/switzerland/national-league/alpha-beta-42');
    // ...Duel only through bt-path, and with LITERAL slashes (%2F breaks it).
    expect(buildBetbyEventUrl('duel', 'counter-strike', event))
      .toBe('https://duel.com/sports?bt-path=/counter-strike/switzerland/national-league/alpha-beta-42');
    // ...Riobet the same way (verified on the live site)...
    expect(buildBetbyEventUrl('riobet', 'crossfire', event))
      .toBe('https://riobet.com/en/sport?bt-path=/crossfire/switzerland/national-league/alpha-beta-42');
    // ...while Roobet uses the path form its own section routes use.
    expect(buildBetbyEventUrl('roobet', 'crossfire', event))
      .toBe('https://roobet.com/en/sports/crossfire/switzerland/national-league/alpha-beta-42');
    // A capture missing a route segment gets the book root, not a wrong page.
    expect(buildBetbyEventUrl('duel', 'soccer', { id: '42', slug: 'alpha-beta' } as typeof event))
      .toBe('https://duel.com/sports');
    expect(buildBetbyEventUrl('duel', 'soccer', { id: '42', slug: null } as typeof event))
      .toBe('https://duel.com/sports');
  });

  it('carries the BetBy event link on emitted quotes', () => {
    const descriptions = parseDescriptions({
      '1': {
        id: '1',
        name: '1x2',
        market_type: 'Result',
        variants: { '': [{ outcomes: [{ id: '1', name: '{$competitor1}' }, { id: '2', name: 'X' }, { id: '3', name: '{$competitor2}' }] }] },
      },
    });
    const [event] = parsePrematchChunk({
      events: {
        e1: {
          desc: {
            slug: 'alpha-beta',
            scheduled: 1792140000,
            sport: '1',
            category: 'c1',
            tournament: 't1',
            competitors: [{ name: 'Alpha' }, { name: 'Beta' }],
          },
          markets: { '1': { '': { '1': { k: '2.0' }, '2': { k: '3.0' }, '3': { k: '4.0' } } } },
        },
      },
      categories: { c1: { slug: 'switzerland' } },
      tournaments: { t1: { name: 'National League', slug: 'national-league' } },
    });
    const quotes = eventsToQuotes([event!], descriptions, {
      sourceId: 'bcgame',
      currency: 'USD',
      commissionRate: 0,
      sportSlugs: { '1': 'ice-hockey' },
    });
    expect(quotes).toHaveLength(3);
    expect(quotes[0]!.eventUrl)
      .toBe('https://bc.game/sports/ice-hockey/switzerland/national-league/alpha-beta-e1');
  });
});

describe('all-sports matching', () => {
  it('combines BetBy 186 and 219 as the same two-way full-game winner', () => {
    const result = analyse([
      decimalQuote('bcgame', 'home', 2.1, { outcomes: ['home', 'away'], betbyMarketId: '186' }),
      decimalQuote('bcgame', 'away', 2.1, { outcomes: ['home', 'away'], betbyMarketId: '186' }),
      decimalQuote('roobet', 'home', 2.1, { outcomes: ['home', 'away'], betbyMarketId: '219' }),
      decimalQuote('roobet', 'away', 2.1, { outcomes: ['home', 'away'], betbyMarketId: '219' }),
    ]);
    expect(result.opportunities).toHaveLength(1);
  });

  it('still refuses to combine incompatible result rules (1 vs 901)', () => {
    const result = analyse([
      decimalQuote('bcgame', 'home', 2, { outcomes: ['home', 'draw', 'away'], betbyMarketId: '1' }),
      decimalQuote('bcgame', 'draw', 3, { outcomes: ['home', 'draw', 'away'], betbyMarketId: '1' }),
      decimalQuote('bcgame', 'away', 3, { outcomes: ['home', 'draw', 'away'], betbyMarketId: '1' }),
      decimalQuote('roobet', 'home', 2, { outcomes: ['home', 'draw', 'away'], betbyMarketId: '901' }),
      decimalQuote('roobet', 'draw', 3, { outcomes: ['home', 'draw', 'away'], betbyMarketId: '901' }),
      decimalQuote('roobet', 'away', 8, { outcomes: ['home', 'draw', 'away'], betbyMarketId: '901' }),
    ]);
    expect(result.opportunities).toHaveLength(0);
  });

  it('builds a mixed two-way pair for a basketball book (BetBy 219)', () => {
    const result = analyse([
      contractQuote('polymarket', 'home', 0.5),
      decimalQuote('bcgame', 'away', 2.2, {
        outcomes: ['home', 'away'], betbyMarketId: '219', sport: 'basketball',
      }),
    ]);
    expect(result.opportunities).toHaveLength(1);
    expect(result.opportunities[0]!.legs.every((leg) => leg.eventUrl)).toBe(true);
  });
});

describe('persistent match reviews', () => {
  const book = (): OddsQuote[] => [
    decimalQuote('polymarket', 'home', 2.9),
    decimalQuote('kalshi', 'draw', 3.8),
    decimalQuote('kalshi', 'away', 3.1),
  ];

  it('forces confidence to 1 and marks a confirmed event', () => {
    const quotes = book();
    const matching = matchEvents(quotes);
    const [event] = matching.events;
    const confirmed = matchEvents(quotes, new Map([[event!.id, 'confirmed']]));
    expect(confirmed.events[0]!.reviewStatus).toBe('confirmed');
    expect(confirmed.events[0]!.confidence).toBe(1);
  });

  it('never emits an opportunity for a rejected event', () => {
    const quotes = book();
    const matching = matchEvents(quotes);
    const eventId = matching.events[0]!.id;
    const result = analyse(book(), new Map([[eventId, 'rejected']]));
    expect(result.opportunities).toHaveLength(0);
  });
});

describe('prediction-market taker fees (documented formulas)', () => {
  // These fixtures deliberately produce a large ROI so the fee arithmetic is
  // easy to see; the plausibility ceiling is exercised separately.
  beforeEach(() => { process.env.MIXED_MAX_PLAUSIBLE_ROI_PERCENT = '1000'; });
  afterEach(() => { delete process.env.MIXED_MAX_PLAUSIBLE_ROI_PERCENT; });
  /** A full 1X2 covered by one contract leg and two bookmaker legs. */
  function mixedWith(meta: Record<string, unknown>): OddsQuote[] {
    const home = contractQuote('polymarket', 'home', 0.3);
    // A real Polymarket 1X2 fixture declares the full three-way role set on
    // every one of its moneyline markets, even though this leg only prices home.
    home.raw.metadata = { ...home.raw.metadata, sport: 'soccer', outcomes: ['home', 'draw', 'away'], ...meta };
    home.declaredOutcomes = ['home', 'draw', 'away'];
    home.raw.rawMarketTitle = 'Match Winner (1X2)';
    return [
      home,
      decimalQuote('bcgame', 'draw', 3.6, { outcomes: ['home', 'draw', 'away'], betbyMarketId: '1' }),
      decimalQuote('bcgame', 'away', 4, { outcomes: ['home', 'draw', 'away'], betbyMarketId: '1' }),
    ];
  }

  it('uses the published Polymarket sports taker rate (0.05) from feeSchedule', () => {
    const withFee = analyse(mixedWith({
      feesEnabled: true, takerFeeRate: 0.05, takerFeeExponent: 1, feeModeled: true,
    }));
    const withoutFee = analyse(mixedWith({ feesEnabled: false, takerFeeRate: 0, feeModeled: true }));

    expect(withFee.opportunities).toHaveLength(1);
    expect(withoutFee.opportunities).toHaveLength(1);
    expect(withFee.opportunities[0]!.netRoiPercent!).toBeLessThan(
      withoutFee.opportunities[0]!.netRoiPercent!,
    );
    // 0.3 + 0.05*0.3*0.7 = 0.3105, plus 1/3.6 and 1/4.
    expect(withFee.opportunities[0]!.netRoiPercent).toBeCloseTo(
      ((1 / (0.3105 + 1 / 3.6 + 1 / 4)) - 1) * 100,
      4,
    );
  });

  it('keeps a fee-free Polymarket market free even when a rate is published', () => {
    const result = analyse(mixedWith({ feesEnabled: false, takerFeeRate: 0.05 }));
    expect(result.opportunities).toHaveLength(1);
    const leg = result.opportunities[0]!.legs.find((l) => l.sourceId === 'polymarket')!;
    expect(leg.contractPrice).toBeCloseTo(0.3);
    expect(result.opportunities[0]!.netRoiPercent).toBeCloseTo(
      ((1 / (0.3 + 1 / 3.6 + 1 / 4)) - 1) * 100,
      4,
    );
  });
});
