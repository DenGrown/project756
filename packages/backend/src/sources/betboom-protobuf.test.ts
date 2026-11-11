import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BETBOOM_MATCH_WINNER_GROUP,
  BetBoomTreeState,
  betBoomMatchQuotes,
  buildBetBoomAllSubscription,
  buildBetBoomCatalogRequest,
  buildBetBoomSportTreeRequest,
  buildBetBoomTournamentRequest,
  buildBetBoomUnsubscribe,
  decodeBetBoomFrame,
  decodeWireMessage,
  isBetBoomMatchLive,
  type BetBoomMatch,
} from './betboom-protobuf.js';

function fixture(name: string): Buffer {
  return Buffer.from(
    readFileSync(new URL(`./__fixtures__/betboom/${name}`, import.meta.url), 'utf8').trim(),
    'base64',
  );
}

const liveDota = fixture('live-dota-frame4.b64');
const liveCs2 = fixture('live-cs2-frame4.b64');
const liveSportTree = fixture('live-sporttree-frame8.b64');
const prematchCs2 = fixture('prematch-cs2-frame8.b64');
const catalogFrame = fixture('catalog-frame3.b64');
const dotaSports = new Map([[39700, 'dota-2']]);
const cs2Sports = new Map([
  [39687, 'counter-strike-2'],
  [39684, 'counter-strike-2'],
  [39660, 'counter-strike-2'],
  [39661, 'counter-strike-2'],
]);

describe('betboom tree protobuf', () => {
  it('decodes a live Dota snapshot from the real feed', () => {
    const frame = decodeBetBoomFrame(liveDota, {
      receivedAt: new Date('2026-11-08T18:00:00Z'),
      tournamentSports: dotaSports,
    });
    expect(frame.kind).toBe('snapshot');
    expect(frame.rootFields).toContain(8);
    expect(frame.matches).toHaveLength(4);

    const match = frame.matches.find((entry) => entry.id === 6446073);
    expect(match).toBeDefined();
    expect(match!.home.name).toBe('PuckChamp');
    expect(match!.away.name).toBe('Inner Circle');
    expect(match!.startTime).toBe('2026-11-08T16:00:00.000Z');
    expect(match!.score).toBe('0:1');
    expect(match!.sportSlug).toBe('dota-2');
    expect(match!.game).toBe('dota-2');
    expect(match!.markets.size).toBe(6);
    expect(match!.markets.get('od:match:3397949/1/1?variant=way:two&way=two')?.odds).toBe(8.5);
    expect(match!.markets.get('od:match:3397949/1/2?variant=way:two&way=two')?.odds).toBe(1.04);

    const quotes = betBoomMatchQuotes(match!, new Date('2026-11-08T18:00:00Z'), { live: true });
    expect(quotes).toHaveLength(2);
    expect(quotes.map((quote) => quote.rawValue)).toEqual([8.5, 1.04]);
    expect(quotes.map((quote) => quote.rawMarketTitle)).toEqual([
      'Match Winner (12)',
      'Match Winner (12)',
    ]);
    expect(quotes.map((quote) => quote.rawOutcomeLabel)).toEqual(['Home', 'Away']);
    expect(quotes.map((quote) => quote.metadata?.role)).toEqual(['home', 'away']);
    expect(quotes[0]!.metadata?.homeTeam).toBe('PuckChamp');
    expect(quotes[0]!.metadata?.awayTeam).toBe('Inner Circle');
    expect(quotes[0]!.metadata?.isLive).toBe(true);
    expect(quotes[0]!.metadata?.liveScore).toBe('0:1');
    expect(quotes[0]!.eventUrl).toBe('https://betboom.ru/esport/dota-2/39700/6446073');
    expect(quotes[0]!.sourceId).toBe('betboom');
    expect(quotes[0]!.metadata?.esportsGame).toBe('dota-2');
  });

  it('decodes the live CS2 snapshot and maps only the full-match winner', () => {
    const frame = decodeBetBoomFrame(liveCs2, {
      receivedAt: new Date('2026-11-08T18:00:00Z'),
      tournamentSports: cs2Sports,
    });
    expect(frame.kind).toBe('snapshot');
    expect(frame.matches).toHaveLength(2);
    const match = frame.matches.find((entry) => entry.id === 6437576)!;
    expect(match.home.name).toBe('RED Canids Academy');
    expect(match.away.name).toBe('BESTIA Academy');
    expect(match.score).toBe('1:1');
    expect(match.markets.size).toBe(2);
    expect([...match.markets.values()].every((stake) => stake.groupId === BETBOOM_MATCH_WINNER_GROUP)).toBe(true);
    const quotes = betBoomMatchQuotes(match, new Date('2026-11-08T18:00:00Z'), { live: true });
    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => Number(quote.rawValue) > 1)).toBe(true);
    expect(quotes[0]!.eventUrl).toBe('https://betboom.ru/esport/counter-strike-2/39660/6437576');
  });

  it('decodes the sport-tree live block without a line catalogue', () => {
    /*
     * Captured from root 7 -> root 8 (sport-tree) on 08.11.2026. The sport meta
     * is one level up from a tournament container; the line catalogue does not
     * contain tournaments 39714/39574 at all. Without the wrapped-meta fix this
     * frame still produced matches, but with sportSlug=null and no event URL.
     */
    const frame = decodeBetBoomFrame(liveSportTree, {
      receivedAt: new Date('2026-11-08T19:15:00Z'),
    });
    expect(frame.kind).toBe('snapshot');
    expect(frame.rootFields).toContain(8);
    expect(frame.matches).toHaveLength(6);
    expect(frame.matches.every((match) => match.sportSlug === 'counter-strike-2')).toBe(true);
    expect(frame.matches.every((match) => match.game === 'cs2')).toBe(true);
    const unknownToCatalogue = frame.matches.find((match) => match.tournamentId === 39714)!;
    expect(unknownToCatalogue.home.name).toBe('Team OG');
    const quotes = betBoomMatchQuotes(unknownToCatalogue, new Date('2026-11-08T19:15:00Z'), {
      live: true,
    });
    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => quote.metadata?.isLive === true)).toBe(true);
    expect(quotes.every((quote) => quote.eventUrl?.includes('/esport/counter-strike-2/39714/'))).toBe(true);
  });

  it('does not emit a winner when one side is suspended or missing', () => {
    const now = new Date('2026-11-08T18:00:00Z');
    const frame = decodeBetBoomFrame(liveDota, { receivedAt: now, tournamentSports: dotaSports });
    const match = frame.matches.find((entry) => entry.id === 6446073)!;
    const winnerKeys = [...match.markets.values()]
      .filter((stake) => stake.groupId === BETBOOM_MATCH_WINNER_GROUP)
      .map((stake) => stake.key);
    expect(winnerKeys.length).toBeGreaterThanOrEqual(2);

    const missingAway: BetBoomMatch = {
      ...match,
      markets: new Map([...match.markets].filter(([key]) => key !== winnerKeys[1])),
    };
    expect(betBoomMatchQuotes(missingAway, now, { live: true })).toEqual([]);

    const suspendedHome: BetBoomMatch = {
      ...match,
      markets: new Map([...match.markets].map(([key, stake]) => [
        key,
        key === winnerKeys[0] ? { ...stake, odds: 1 } : stake,
      ])),
    };
    expect(betBoomMatchQuotes(suspendedHome, now, { live: true })).toEqual([]);
  });

  it('keeps only future prematch events and rejects the exactly-started one', () => {
    const now = new Date('2026-11-08T18:00:00Z');
    const frame = decodeBetBoomFrame(prematchCs2, {
      receivedAt: now,
      tournamentSports: cs2Sports,
    });
    expect(frame.kind).toBe('snapshot');
    expect(frame.matches).toHaveLength(3);

    const state = new BetBoomTreeState();
    state.apply(frame, now);
    const prematch = state.quotes(now, { live: false, tournamentSports: cs2Sports });
    expect(prematch).toHaveLength(4);
    expect(prematch.every((quote) => quote.metadata?.isLive !== true)).toBe(true);
    expect(prematch.map((quote) => quote.rawEventTitle)).not.toContain('GenOne - PsychoFace');

    const bakS = prematch.filter((quote) => quote.rawEventTitle === 'BakS eSports - Leo');
    expect(bakS).toHaveLength(2);
    expect(bakS.map((quote) => quote.rawValue).sort()).toEqual([1.58, 2.2]);
    expect(bakS[0]!.metadata?.startTime).toBe('2026-11-09T12:00:00.000Z');
  });

  it('does not treat a started match without a live score as live', () => {
    const now = new Date('2026-11-08T18:00:00Z');
    const frame = decodeBetBoomFrame(prematchCs2, {
      receivedAt: now,
      tournamentSports: cs2Sports,
    });
    const genOne = frame.matches.find((entry) => entry.id === 6445795)!;
    expect(genOne.score).toBe('');
    expect(isBetBoomMatchLive(genOne, now)).toBe(false);
    expect(isBetBoomMatchLive(genOne, now, 6 * 3_600_000)).toBe(true);
  });

  it('merges a delta into the snapshot instead of dropping the other markets', () => {
    const frame = decodeBetBoomFrame(liveDota, {
      receivedAt: new Date('2026-11-08T18:00:00Z'),
      tournamentSports: dotaSports,
    });
    const source = frame.matches.find((entry) => entry.id === 6446073)!;
    const state = new BetBoomTreeState();
    state.apply(frame, new Date('2026-11-08T18:00:00Z'));

    const changed = [...source.markets.values()].find((stake) => stake.key.includes('/1/1'))!;
    const deltaMatch: BetBoomMatch = {
      ...source,
      markets: new Map([[changed.key, { ...changed, odds: 9.9 }]]),
    };
    state.apply(
      {
        kind: 'delta',
        rootFields: [29],
        requestId: null,
        matches: [deltaMatch],
      },
      new Date('2026-11-08T18:00:05Z'),
    );

    const merged = state.match(6446073)!;
    expect(merged.markets.size).toBe(6);
    expect(merged.markets.get(changed.key)?.odds).toBe(9.9);
    const quotes = state.quotes(new Date('2026-11-08T18:00:06Z'), { live: true });
    expect(quotes.filter((quote) => quote.externalEventId === 'betboom_6446073')).toHaveLength(2);
  });

  it('preserves the real price-change time and rejects a venue-locked selection', () => {
    const t1 = new Date('2026-11-08T18:00:00Z');
    const t2 = new Date('2026-11-08T18:00:10Z');
    const frame = decodeBetBoomFrame(liveDota, {
      receivedAt: t1,
      tournamentSports: dotaSports,
    });
    const state = new BetBoomTreeState();
    state.apply(frame, t1);
    const first = state.match(6446073)!;
    const winnerKeys = [...first.markets.values()]
      .filter((stake) => stake.groupId === BETBOOM_MATCH_WINNER_GROUP)
      .map((stake) => stake.key);
    const before = winnerKeys.map((key) => first.markets.get(key)!.updatedAt);

    // The sport tree repeats the same prices; frame time must not restamp them.
    const sameFrame = decodeBetBoomFrame(liveDota, {
      receivedAt: t2,
      tournamentSports: dotaSports,
    });
    state.apply(sameFrame, t2);
    const repeated = state.match(6446073)!;
    expect(winnerKeys.map((key) => repeated.markets.get(key)!.updatedAt)).toEqual(before);

    const locked: BetBoomMatch = {
      ...repeated,
      markets: new Map([...repeated.markets].map(([key, stake]) => [
        key,
        key === winnerKeys[0] ? { ...stake, availability: 0 } : stake,
      ])),
    };
    expect(betBoomMatchQuotes(locked, t2, { live: true })).toEqual([]);
  });

  it('reproduces the captured subscription frames byte-for-byte', () => {
    expect(buildBetBoomAllSubscription('c7b4c3').toString('hex'))
      .toBe('1a0f0a066337623463331203616c6c1808');
    expect(buildBetBoomCatalogRequest('cd77ac').toString('hex'))
      .toBe('2a0e0a0663643737616310011a020102');
    expect(buildBetBoomSportTreeRequest({
      requestId: 'ec7a30', innerId: '1b57ad', mode: 1, page: 1, sportId: 3,
    }).toString('hex')).toBe('3a180a06656337613330120e0a06316235376164100118012003');
    expect(buildBetBoomTournamentRequest({
      requestId: '5c6859', innerId: 'c551ae', tournamentId: 39687,
    }).toString('hex')).toBe('42180a06356336383539120e0a0663353531616510021887b602');
    expect(buildBetBoomUnsubscribe('89e831').toString('hex'))
      .toBe('0a080a06383965383331');
  });

  it('ignores catalogue/ack frames and malformed protobuf', () => {
    const frame = decodeBetBoomFrame(catalogFrame, { receivedAt: new Date() });
    expect(frame.matches).toHaveLength(0);
    expect(frame.kind).toBe('unknown');
    expect(decodeWireMessage(Buffer.from([0x0a, 0x05, 0x01]))).toBeNull();
    const malformed = decodeBetBoomFrame(Buffer.from([0x0a, 0x05, 0x01]), {
      receivedAt: new Date(),
    });
    expect(malformed.matches).toHaveLength(0);
  });

  it('never maps handicap/total groups as match winner', () => {
    const now = new Date('2026-11-08T18:00:00Z');
    const frame = decodeBetBoomFrame(liveDota, {
      receivedAt: now,
      tournamentSports: dotaSports,
    });
    const match = frame.matches.find((entry) => entry.id === 6446073)!;
    expect([...match.markets.values()].some((stake) => stake.groupId === 8490)).toBe(true);
    expect([...match.markets.values()].some((stake) => stake.groupId === 8491)).toBe(true);
    const quotes = betBoomMatchQuotes(match, now, { live: true });
    expect(quotes).toHaveLength(2);
    expect(quotes.every((quote) => quote.metadata?.betboomGroupId === 8489)).toBe(true);
  });
});
