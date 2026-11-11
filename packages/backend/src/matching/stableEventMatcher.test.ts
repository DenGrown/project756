import { describe, expect, it } from 'vitest';
import { normalizeQuote } from '../normalization/normalize.js';
import type { OddsQuote, RawQuote, SourceId } from '../domain/types.js';
import { matchEvents } from './eventMatcher.js';
import {
  InMemoryAliasRegistry,
  selectCanonicalSurvivor,
} from './canonicalAliases.js';
import { matchEventsStable, tournamentsCompatible } from './stableEventMatcher.js';
import {
  normalizeTournament,
  stableFixtureKey,
  stableFixtureTimeBucket,
} from './stableFixture.js';
import { config } from '../config.js';
import {
  canonicalMatchIdForPolymarketStatus,
  resolvePolymarketStatusTarget,
} from '../status/stableStatusResolver.js';

const START = '2026-11-11T02:00:00.000Z';

function quote(
  sourceId: SourceId,
  externalEventId: string,
  options: {
    title?: string;
    league?: string | null;
    startTime?: string | null;
    game?: string | null;
    marketTitle?: string;
    mapMarket?: boolean;
    mapNumber?: number;
    marketId?: string;
    outcome?: string;
  } = {},
): OddsQuote {
  const title = options.title ?? 'Alpha - Beta';
  const startTime = options.startTime === undefined ? START : options.startTime;
  const raw: RawQuote = {
    sourceId,
    externalEventId,
    externalMarketId: options.marketId ?? `${externalEventId}:mw`,
    externalOutcomeId: `${options.marketId ?? `${externalEventId}:mw`}:${options.outcome ?? 'home'}`,
    rawEventTitle: title,
    rawMarketTitle: options.marketTitle ?? 'Match Winner (12)',
    rawOutcomeLabel: options.outcome ?? 'Home',
    rawValue: 2.1,
    oddsType: 'decimal',
    side: 'yes',
    currency: 'USD',
    priceSide: 'ask',
    metadata: {
      sport: 'esports',
      startTime,
      league: options.league === undefined ? 'BLAST Rivals' : options.league,
      ...(options.game === null ? {} : { esportsGame: options.game ?? 'cs2' }),
      outcomes: ['home', 'away'],
      ...(options.mapMarket ? { mapMarket: true, mapNumber: options.mapNumber ?? 1 } : {}),
      competitorName: options.outcome === 'away' ? 'Beta' : 'Alpha',
    },
  };
  return normalizeQuote(raw, { observedAt: new Date('2026-11-10T12:00:00.000Z') });
}

function idOf(matching: ReturnType<typeof matchEventsStable>, quoteId: string): string {
  const id = matching.assignment.get(quoteId);
  if (!id) throw new Error(`quote ${quoteId} was not assigned`);
  return id;
}

describe('stable fixture key', () => {
  it('normalises tournament spelling and time buckets deterministically', () => {
    expect(normalizeTournament('CS 2. BLAST Rivals')).toBe('blast rivals');
    expect(normalizeTournament('Counter-Strike. BLAST Rivals. Group Stage. Bo3'))
      .toBe('blast rivals');
    expect(normalizeTournament('BLAST Rivals Fall 2026')).toBe('blast rivals');
    expect(normalizeTournament('international-3 / blast-rivals-fall-2026-t1'))
      .toBe('blast rivals');
    expect(normalizeTournament('1W Essence 3')).toBe('essence');
    expect(normalizeTournament('Essence III')).toBe('essence');
    expect(tournamentsCompatible(
      normalizeTournament('CCT Contenders European'),
      normalizeTournament('CCT Europe'),
    )).toBe(true);
    expect(normalizeTournament('Ranked Episode 6')).toBe('ranked');
    expect(tournamentsCompatible(
      normalizeTournament('Star WL'),
      normalizeTournament('Star'),
    )).toBe(true);
    expect(normalizeTournament('CS2')).toBeNull();
    expect(normalizeTournament(null)).toBeNull();
    expect(tournamentsCompatible('cct europe', 'cct contenders european')).toBe(true);
    expect(tournamentsCompatible('blast major osaka', 'blast major osaka siege')).toBe(true);
    expect(tournamentsCompatible('cct europe', 'cct south america')).toBe(false);
    expect(tournamentsCompatible('blast rivals', 'iem katowice')).toBe(false);

    const bucket = stableFixtureTimeBucket(START, 60 * 60_000);
    expect(bucket.hasStartTime).toBe(true);
    expect(stableFixtureTimeBucket('2026-11-11T02:59:00.000Z', 60 * 60_000).bucket)
      .toBe(bucket.bucket);
    expect(stableFixtureTimeBucket('2026-11-11T03:00:00.000Z', 60 * 60_000).bucket)
      .not.toBe(bucket.bucket);
  });

  it('is independent of source refs for a timed fixture', () => {
    const a = stableFixtureKey({
      sourceId: 'bcgame',
      externalEventId: 'a',
      sport: 'esports',
      game: 'cs2',
      participants: ['Legacy', 'FURIA Esports'],
      startTime: START,
      tournament: 'blast rivals',
    });
    const b = stableFixtureKey({
      sourceId: 'fonbet',
      externalEventId: 'b',
      sport: 'esports',
      game: 'cs2',
      participants: ['FURIA', 'Legacy'],
      startTime: START,
      tournament: 'blast rivals',
    });
    expect(a.key).toBe(b.key);
    expect(a.key).not.toContain('bcgame');
  });

  it('locks untimed and placeholder fixtures to their source ref', () => {
    const a = stableFixtureKey({
      sourceId: 'bcgame',
      externalEventId: 'a',
      sport: 'esports',
      game: 'cs2',
      participants: ['Alpha', 'Beta'],
      startTime: null,
      tournament: 'blast rivals',
    });
    const b = stableFixtureKey({
      sourceId: 'roobet',
      externalEventId: 'b',
      sport: 'esports',
      game: 'cs2',
      participants: ['Alpha', 'Beta'],
      startTime: null,
      tournament: 'blast rivals',
    });
    expect(a.locked).toBe(true);
    expect(a.key).not.toBe(b.key);
  });
});

describe('stable matcher: source-set independence', () => {
  it('keeps the same evt2 id when sources are added, removed or return', () => {
    const first = quote('bcgame', 'betby_bcgame_1', {
      title: 'Legacy - FURIA',
      league: 'CS 2. BLAST Rivals',
    });
    const second = quote('fonbet', 'fonbet_1', {
      title: 'FURIA Esports - Legacy',
      league: 'Counter-Strike. BLAST Rivals. Group Stage. Bo3',
    });
    const third = quote('winline', 'winline_1', {
      title: 'Legacy - FURIA',
      league: 'BLAST Rivals Fall 2026',
    });

    const registry = new InMemoryAliasRegistry();
    const two = matchEventsStable([first, second], { registry });
    const id = idOf(two, first.id);
    expect(id.startsWith('evt2-')).toBe(true);
    expect(two.events).toHaveLength(1);

    const three = matchEventsStable([first, second, third], { registry });
    expect(idOf(three, first.id)).toBe(id);
    expect(idOf(three, second.id)).toBe(id);
    expect(idOf(three, third.id)).toBe(id);

    const withoutCreator = matchEventsStable([second, third], { registry });
    expect(idOf(withoutCreator, second.id)).toBe(id);
    expect(idOf(withoutCreator, third.id)).toBe(id);

    // The source that created the original event returns: the ref/alias still
    // resolves to the same id.
    const back = matchEventsStable([first, second, third], { registry });
    expect(idOf(back, first.id)).toBe(id);

    // A fresh registry also derives the same id from the stable key alone,
    // because the key never includes the source set.
    const fresh = matchEventsStable([first, second], {
      registry: new InMemoryAliasRegistry(),
    });
    expect(idOf(fresh, first.id)).toBe(id);
  });

  it('does not change the old matcher id contract', () => {
    const q = quote('bcgame', 'betby_bcgame_1');
    const old = matchEvents([q]);
    const stable = matchEventsStable([q], { registry: new InMemoryAliasRegistry() });
    expect(old.events[0]?.id.startsWith('evt-')).toBe(true);
    expect(old.events[0]?.id.startsWith('evt2-')).toBe(false);
    expect(stable.events[0]?.id.startsWith('evt2-')).toBe(true);
    expect(stable.events[0]?.id).not.toBe(old.events[0]?.id);
  });
});

describe('stable matcher: discriminators', () => {
  it('separates the same teams in different tournaments, times and games', () => {
    const registry = new InMemoryAliasRegistry();
    const base = quote('bcgame', 'a', {
      title: 'Alpha - Beta',
      league: 'BLAST Rivals',
      startTime: '2026-11-11T18:00:00.000Z',
    });
    const otherTournament = quote('roobet', 'b', {
      title: 'Alpha - Beta',
      league: 'IEM Katowice',
      startTime: '2026-11-11T18:00:00.000Z',
    });
    const later = quote('duel', 'c', {
      title: 'Alpha - Beta',
      league: 'BLAST Rivals',
      startTime: '2026-11-11T21:00:00.000Z',
    });
    const otherGame = quote('riobet', 'd', {
      title: 'Alpha - Beta',
      league: 'BLAST Rivals',
      startTime: '2026-11-11T18:00:00.000Z',
      game: 'dota-2',
    });

    const result = matchEventsStable([base, otherTournament, later, otherGame], { registry });
    const ids = new Set(result.events.map((event) => event.id));
    expect(ids.size).toBe(4);
  });

  it('does not merge a main roster with its academy or ex-roster', () => {
    const main = quote('bcgame', 'roster-main', {
      title: 'FUT - Spirit',
      league: 'BLAST Rivals',
      startTime: '2026-11-11T18:00:00.000Z',
    });
    const academy = quote('roobet', 'roster-academy', {
      title: 'FUT Academy - Spirit',
      league: 'BLAST Rivals',
      startTime: '2026-11-11T18:00:00.000Z',
    });
    const ex = quote('duel', 'roster-ex', {
      title: 'Ex Zero Tenacity - Inner Circle',
      league: 'BLAST Rivals',
      startTime: '2026-11-11T20:00:00.000Z',
    });
    const current = quote('riobet', 'roster-current', {
      title: 'Zero Tenacity - Inner Circle',
      league: 'BLAST Rivals',
      startTime: '2026-11-11T20:00:00.000Z',
    });

    const result = matchEventsStable([main, academy, ex, current], {
      registry: new InMemoryAliasRegistry(),
    });
    expect(idOf(result, main.id)).not.toBe(idOf(result, academy.id));
    expect(idOf(result, ex.id)).not.toBe(idOf(result, current.id));
  });

  it('treats all maps of a Bo3 as one event and joins the match winner', () => {
    const map1 = quote('polymarket', 'gamma-1', {
      title: 'Alpha vs Beta',
      league: 'CS2',
      startTime: '2026-11-10T13:00:00.000Z',
      marketTitle: 'Map 1 Winner',
      mapMarket: true,
      mapNumber: 1,
      marketId: 'gm1',
    });
    const map2 = quote('polymarket', 'gamma-1', {
      title: 'Alpha vs Beta',
      league: 'CS2',
      startTime: '2026-11-10T13:50:00.000Z',
      marketTitle: 'Map 2 Winner',
      mapMarket: true,
      mapNumber: 2,
      marketId: 'gm2',
    });
    const map3 = quote('polymarket', 'gamma-1', {
      title: 'Alpha vs Beta',
      league: 'CS2',
      startTime: '2026-11-10T14:40:00.000Z',
      marketTitle: 'Map 3 Winner',
      mapMarket: true,
      mapNumber: 3,
      marketId: 'gm3',
    });
    const book = quote('bcgame', 'betby_bcgame_1', {
      title: 'Alpha - Beta',
      league: 'BLAST Rivals',
      startTime: '2026-11-10T13:00:00.000Z',
    });

    const result = matchEventsStable([map1, map2, map3, book], {
      registry: new InMemoryAliasRegistry(),
    });
    expect(result.events).toHaveLength(1);
    const id = result.events[0]!.id;
    expect(idOf(result, map1.id)).toBe(id);
    expect(idOf(result, map2.id)).toBe(id);
    expect(idOf(result, map3.id)).toBe(id);
    expect(idOf(result, book.id)).toBe(id);
    expect(result.events[0]!.startTime).toBe('2026-11-10T13:00:00.000Z');
  });

  it('never auto-merges startTime=null without a ref or review', () => {
    const a = quote('bcgame', 'untimed-a', {
      title: 'Alpha - Beta',
      league: 'BLAST Rivals',
      startTime: null,
    });
    const b = quote('roobet', 'untimed-b', {
      title: 'Alpha - Beta',
      league: 'BLAST Rivals',
      startTime: null,
    });
    const timed = quote('duel', 'timed-c', {
      title: 'Alpha - Beta',
      league: 'BLAST Rivals',
      startTime: START,
    });

    const result = matchEventsStable([a, b, timed], {
      registry: new InMemoryAliasRegistry(),
    });
    expect(result.events).toHaveLength(3);
    expect(idOf(result, a.id)).not.toBe(idOf(result, b.id));
    expect(idOf(result, a.id)).not.toBe(idOf(result, timed.id));
    expect(result.diagnostics.untimedEvents).toBe(2);
    // Untimed events must be reviewed. The timed event may also be below the
    // auto-accept confidence on its own, so assert the untimed ones explicitly.
    const untimedIds = new Set([idOf(result, a.id), idOf(result, b.id)]);
    expect(result.needsReview).toBeGreaterThanOrEqual(2);
    for (const event of result.events.filter((candidate) => untimedIds.has(candidate.id))) {
      expect(event.reviewStatus).toBe('needs_review');
    }
  });

  it('joins untimed sources only when a ref is already known', () => {
    const a = quote('bcgame', 'untimed-a', {
      title: 'Alpha - Beta',
      league: 'BLAST Rivals',
      startTime: null,
    });
    const b = quote('roobet', 'untimed-b', {
      title: 'Alpha - Beta',
      league: 'BLAST Rivals',
      startTime: null,
    });
    const registry = new InMemoryAliasRegistry();
    registry.bindRef('bcgame', 'untimed-a', 'evt2-known', '2026-11-10T12:00:00.000Z');
    registry.bindRef('roobet', 'untimed-b', 'evt2-known', '2026-11-10T12:00:00.000Z');

    const result = matchEventsStable([a, b], { registry });
    expect(result.events).toHaveLength(1);
    expect(idOf(result, a.id)).toBe('evt2-known');
    expect(idOf(result, b.id)).toBe('evt2-known');
  });
});

describe('alias registry: conflicts and survivor', () => {
  it('refuses to re-point an existing ref silently and keeps an alias chain', () => {
    const registry = new InMemoryAliasRegistry();
    const at = '2026-11-10T12:00:00.000Z';
    registry.registerEvent({
      id: 'evt2-a',
      key: 'key-a',
      baseKey: 'base-a',
      sport: 'esports',
      game: 'cs2',
      participants: ['Alpha', 'Beta'],
      tournament: 'blast rivals',
      startTime: START,
      createdAt: at,
      mergedInto: null,
      refs: [],
    });
    registry.registerEvent({
      id: 'evt2-b',
      key: 'key-b',
      baseKey: 'base-b',
      sport: 'esports',
      game: 'cs2',
      participants: ['Alpha', 'Beta'],
      tournament: 'blast rivals',
      startTime: START,
      createdAt: at,
      mergedInto: null,
      refs: [],
    });

    expect(registry.bindRef('bcgame', 'ref-1', 'evt2-a', at).status).toBe('bound');
    const conflict = registry.bindRef('bcgame', 'ref-1', 'evt2-b', at);
    expect(conflict.status).toBe('conflict');
    expect(conflict.canonicalEventId).toBe('evt2-a');
    expect(registry.resolveRef('bcgame', 'ref-1')).toBe('evt2-a');
    expect(registry.conflicts()).toHaveLength(1);

    const decision = registry.merge('evt2-a', 'evt2-b', 'operator confirmed duplicate', at);
    expect(decision).toEqual(expect.objectContaining({
      survivorId: 'evt2-a',
      mergedId: 'evt2-b',
    }));
    expect(registry.resolveId('evt2-b')).toBe('evt2-a');
    expect(registry.allEvents().find((event) => event.id === 'evt2-b')?.mergedInto)
      .toBe('evt2-a');

    registry.bindRef('roobet', 'ref-2', 'evt2-b', at);
    expect(registry.resolveRef('roobet', 'ref-2')).toBe('evt2-a');
    expect(registry.refsFor('evt2-a')).toEqual(expect.arrayContaining([
      { sourceId: 'bcgame', externalEventId: 'ref-1' },
      { sourceId: 'roobet', externalEventId: 'ref-2' },
    ]));
  });

  it('records a matcher conflict when a ref disagrees with an existing stable key', () => {
    const registry = new InMemoryAliasRegistry();
    const first = quote('bcgame', 'ref-a', { title: 'Alpha - Beta' });
    const baseline = matchEventsStable([first], { registry });
    const keyId = idOf(baseline, first.id);
    expect(keyId.startsWith('evt2-')).toBe(true);

    // A second source already points at a different canonical event. Its quote
    // has the same stable key as the first source; the ref must win and the
    // disagreement must be reported, not silently re-pointed.
    registry.bindRef('roobet', 'ref-b', 'evt2-other', '2026-11-10T12:00:00.000Z');
    const second = quote('roobet', 'ref-b', { title: 'Alpha - Beta' });
    const result = matchEventsStable([first, second], { registry });

    expect(idOf(result, second.id)).toBe('evt2-other');
    expect(result.conflicts.length).toBeGreaterThan(0);
    expect(result.diagnostics.conflicts).toBeGreaterThan(0);
    expect(result.events.find((event) => event.id === 'evt2-other')?.reviewStatus)
      .toBe('needs_review');
  });

  it('selects a deterministic survivor by provider ref, ref count and age', () => {
    const selected = selectCanonicalSurvivor([
      { id: 'evt2-new', hasProviderRef: false, refCount: 1, createdAt: '2026-11-10T12:00:00.000Z' },
      { id: 'evt2-old', hasProviderRef: false, refCount: 1, createdAt: '2026-11-09T12:00:00.000Z' },
      { id: 'evt2-live', hasProviderRef: true, refCount: 0, createdAt: '2026-11-10T13:00:00.000Z' },
    ]);
    expect(selected?.id).toBe('evt2-live');

    const byRefs = selectCanonicalSurvivor([
      { id: 'evt2-many', hasProviderRef: false, refCount: 5, createdAt: '2026-11-10T12:00:00.000Z' },
      { id: 'evt2-one', hasProviderRef: false, refCount: 1, createdAt: '2026-11-09T12:00:00.000Z' },
    ]);
    expect(byRefs?.id).toBe('evt2-many');
  });
});

describe('feature flag default', () => {
  it('keeps stable canonical ids off by default', () => {
    expect(config.matching.stableCanonicalIds.enabled).toBe(false);
    expect(config.matching.stableCanonicalIds.timeBucketMs).toBe(60 * 60_000);
  });
});

describe('Polymarket status resolves through refs, not status-only ids', () => {
  it('maps gameId or Gamma event id to the canonical match', () => {
    const registry = new InMemoryAliasRegistry();
    registry.registerEvent({
      id: 'evt2-match',
      key: 'key-match',
      baseKey: 'base-match',
      sport: 'esports',
      game: 'cs2',
      participants: ['Alpha', 'Beta'],
      tournament: 'blast rivals',
      startTime: START,
      createdAt: '2026-11-10T12:00:00.000Z',
      mergedInto: null,
      refs: [],
    });
    registry.bindRef('polymarket', 'game-1', 'evt2-match');
    registry.bindRef('polymarket', 'gamma-event-1', 'evt2-match');

    const byGame = resolvePolymarketStatusTarget(
      { gameId: 'game-1', externalEventId: 'gamma-event-1' },
      registry,
    );
    expect(byGame.canonicalEventId).toBe('evt2-match');
    expect(byGame.matchedRef).toBe('gameId');

    const byEvent = resolvePolymarketStatusTarget(
      { gameId: null, externalEventId: 'gamma-event-1' },
      registry,
    );
    expect(byEvent.canonicalEventId).toBe('evt2-match');
    expect(byEvent.matchedRef).toBe('externalEventId');

    expect(canonicalMatchIdForPolymarketStatus(
      { gameId: 'game-1' },
      registry,
      (id) => id === 'evt2-match',
    )).toBe('evt2-match');
    expect(canonicalMatchIdForPolymarketStatus(
      { gameId: 'game-1' },
      registry,
      () => false,
    )).toBeNull();
  });

  it('does not create a status-only event for an unknown gameId', () => {
    const registry = new InMemoryAliasRegistry();
    const before = registry.allEvents().length;
    const target = resolvePolymarketStatusTarget(
      { gameId: 'unknown-game', externalEventId: 'unknown-event' },
      registry,
    );
    expect(target.canonicalEventId).toBeNull();
    expect(target.matchedRef).toBeNull();
    expect(registry.allEvents()).toHaveLength(before);
    expect(registry.allEvents().some((event) => event.id.startsWith('polymarket:')))
      .toBe(false);
  });

  it('follows a merge to the survivor', () => {
    const registry = new InMemoryAliasRegistry();
    registry.bindRef('polymarket', 'game-old', 'evt2-old');
    registry.merge('evt2-survivor', 'evt2-old', 'confirmed duplicate');
    const target = resolvePolymarketStatusTarget({ gameId: 'game-old' }, registry);
    expect(target.canonicalEventId).toBe('evt2-survivor');
  });
});
