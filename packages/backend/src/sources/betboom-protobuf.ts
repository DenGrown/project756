import { randomBytes } from 'node:crypto';
import type { RawQuote } from '../domain/types.js';

/**
 * Minimal, dependency-free protobuf wire reader for the Sporthub `tree_ws`
 * feed used by betboom.ru.
 *
 * This is NOT a general protobuf implementation. It deliberately keeps every
 * field exactly as the wire delivered it, because the schema is undocumented
 * and has already changed once. Only the fields we can identify from captured
 * frames are interpreted; everything else is ignored.
 *
 * Captured 2026-11-08 from `wss://ru-ws.sporthub.bet/api/tree_ws/v1`:
 *
 *   root 8/9  full sport/tournament snapshot
 *   root 29   match update/delta
 *   root 4/13/24/2 acknowledgement
 *
 *   tournament container
 *     1  tournament meta {1 id, 4 name, 12 name}
 *     2  sport meta      {3 name, 9 slug}
 *     3  repeated match container
 *
 *   match container
 *     1  match info {1 id, 5 "od:match:<supplier>", 10 tournament id,
 *                    13 ISO start, 16 teams, 17 "BO3", 20 score}
 *     2  repeated stake {1 key, 5 label, 6 short label, 7 market id,
 *                        8 outcome order, 9 line, 10 decimal odds,
 *                        13 group id, 14 market title, 18 market type}
 *
 * Group id 8489 is the full-match winner (two-way) for CS2 and Dota 2.
 * Group 8490/8491 are map handicap/total and are deliberately not mapped.
 */

export type BetBoomWireType = 0 | 1 | 2 | 5;

export interface BetBoomWireField {
  field: number;
  wire: BetBoomWireType;
  value: number | bigint | Buffer;
}

export interface BetBoomTeam {
  id: number | null;
  supplierId: string | null;
  name: string;
  shortName: string | null;
}

export interface BetBoomStake {
  key: string;
  matchId: number | null;
  marketId: number | null;
  groupId: number | null;
  outcomeOrder: number | null;
  odds: number | null;
  line: number | null;
  label: string | null;
  shortLabel: string | null;
  marketTitle: string | null;
  marketType: string | null;
  /**
   * Raw venue availability flag (wire field 11). On the observed feed a
   * normal tradeable selection carries 1; a locked/suspended selection carries
   * 0. `null` means the venue omitted the field, not "locked".
   */
  availability: number | null;
  /** Last time this selection's price/flags actually changed, not frame time. */
  updatedAt: string;
}

export interface BetBoomMatch {
  id: number;
  supplierId: string;
  tournamentId: number;
  tournamentName: string | null;
  sportSlug: string | null;
  game: string | null;
  startTime: string | null;
  bestOf: string | null;
  score: string;
  home: BetBoomTeam;
  away: BetBoomTeam;
  additionalMarkets: number | null;
  markets: Map<string, BetBoomStake>;
  updatedAt: string;
}

export interface BetBoomFrameContext {
  receivedAt: Date;
  /** tournament id -> sport slug (`counter-strike-2`, `dota-2`, ...). */
  tournamentSports?: ReadonlyMap<number, string>;
  /** tournament id -> tournament display name, used when the frame omits it. */
  tournamentNames?: ReadonlyMap<number, string>;
}

export type BetBoomFrameKind = 'snapshot' | 'delta' | 'ack' | 'unknown';

export interface BetBoomDecodedFrame {
  kind: BetBoomFrameKind;
  rootFields: number[];
  requestId: string | null;
  matches: BetBoomMatch[];
}

export const BETBOOM_MATCH_WINNER_GROUP = 8489;

function readVarint(input: Buffer, offset: number): [bigint, number] | null {
  let value = 0n;
  let shift = 0n;
  let index = offset;
  while (index < input.length) {
    const byte = input[index]!;
    index += 1;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [value, index];
    shift += 7n;
    if (shift > 70n) return null;
  }
  return null;
}

function safeNumber(value: bigint): number | bigint {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(value)
    : value;
}

/** Decode one protobuf message. Returns null for a truncated/invalid buffer. */
export function decodeWireMessage(input: Buffer): BetBoomWireField[] | null {
  const fields: BetBoomWireField[] = [];
  let offset = 0;
  while (offset < input.length) {
    const tagResult = readVarint(input, offset);
    if (!tagResult) return null;
    const [tag, afterTag] = tagResult;
    offset = afterTag;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field <= 0 || field > 536_870_911) return null;

    if (wire === 0) {
      const result = readVarint(input, offset);
      if (!result) return null;
      const [value, next] = result;
      offset = next;
      fields.push({ field, wire: 0, value: safeNumber(value) });
    } else if (wire === 1) {
      if (offset + 8 > input.length) return null;
      fields.push({ field, wire: 1, value: input.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wire === 2) {
      const result = readVarint(input, offset);
      if (!result) return null;
      const [length, next] = result;
      offset = next;
      const size = Number(length);
      if (!Number.isSafeInteger(size) || size < 0 || offset + size > input.length) return null;
      fields.push({ field, wire: 2, value: input.subarray(offset, offset + size) });
      offset += size;
    } else if (wire === 5) {
      if (offset + 4 > input.length) return null;
      fields.push({ field, wire: 5, value: input.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      // Groups are not used by the observed schema; fail closed instead of
      // silently misreading the rest of the frame.
      return null;
    }
  }
  return fields.length > 0 ? fields : null;
}

export function wireVarint(fields: BetBoomWireField[] | null, field: number): number | null {
  if (!fields) return null;
  for (const entry of fields) {
    if (entry.field !== field || entry.wire !== 0) continue;
    return typeof entry.value === 'number' ? entry.value : null;
  }
  return null;
}

export function wireString(fields: BetBoomWireField[] | null, field: number): string | null {
  if (!fields) return null;
  for (const entry of fields) {
    if (entry.field !== field || entry.wire !== 2 || !Buffer.isBuffer(entry.value)) continue;
    const text = entry.value.toString('utf8');
    if (text.length === 0 || text.includes('\uFFFD')) continue;
    return text;
  }
  return null;
}

export function wireDouble(fields: BetBoomWireField[] | null, field: number): number | null {
  if (!fields) return null;
  for (const entry of fields) {
    if (entry.field !== field || entry.wire !== 1 || !Buffer.isBuffer(entry.value)) continue;
    const value = entry.value.readDoubleLE(0);
    return Number.isFinite(value) ? value : null;
  }
  return null;
}

export function wireMessage(fields: BetBoomWireField[] | null, field: number): BetBoomWireField[] | null {
  if (!fields) return null;
  for (const entry of fields) {
    if (entry.field !== field || entry.wire !== 2 || !Buffer.isBuffer(entry.value)) continue;
    const decoded = decodeWireMessage(entry.value);
    if (decoded) return decoded;
  }
  return null;
}

export function wireMessages(fields: BetBoomWireField[] | null, field: number): BetBoomWireField[][] {
  const out: BetBoomWireField[][] = [];
  if (!fields) return out;
  for (const entry of fields) {
    if (entry.field !== field || entry.wire !== 2 || !Buffer.isBuffer(entry.value)) continue;
    const decoded = decodeWireMessage(entry.value);
    if (decoded) out.push(decoded);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Request builders                                                    */
/* ------------------------------------------------------------------ */

export function encodeVarint(value: number): Buffer {
  let remaining = BigInt(Math.max(0, Math.trunc(value)));
  const bytes: number[] = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function fieldTag(field: number, wire: 0 | 2): Buffer {
  return encodeVarint((field << 3) | wire);
}

function lengthDelimited(field: number, value: Buffer | string): Buffer {
  const payload = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  return Buffer.concat([fieldTag(field, 2), encodeVarint(payload.length), payload]);
}

function varintField(field: number, value: number): Buffer {
  return Buffer.concat([fieldTag(field, 0), encodeVarint(value)]);
}

export function betBoomRequestId(): string {
  return randomBytes(3).toString('hex');
}

/** Root field 3: ask the feed for the "all" domain. */
export function buildBetBoomAllSubscription(id = betBoomRequestId()): Buffer {
  return lengthDelimited(3, Buffer.concat([
    lengthDelimited(1, id),
    lengthDelimited(2, 'all'),
    varintField(3, 8),
  ]));
}

/** Root field 5: the sports/tournament-count catalogue. */
export function buildBetBoomCatalogRequest(id = betBoomRequestId()): Buffer {
  return lengthDelimited(5, Buffer.concat([
    lengthDelimited(1, id),
    varintField(2, 1),
    lengthDelimited(3, Buffer.from([1, 2])),
  ]));
}

export interface BetBoomSportTreeRequest {
  requestId?: string;
  innerId?: string;
  /** 1 = prematch, 2 = live (observed on the widget). */
  mode: 1 | 2;
  sportId: number;
  page?: number;
}

/** Root field 7: one sport tree (the widget's first page of tournaments). */
export function buildBetBoomSportTreeRequest(options: BetBoomSportTreeRequest): Buffer {
  const requestId = options.requestId ?? betBoomRequestId();
  const innerId = options.innerId ?? betBoomRequestId();
  return lengthDelimited(7, Buffer.concat([
    lengthDelimited(1, requestId),
    lengthDelimited(2, Buffer.concat([
      lengthDelimited(1, innerId),
      varintField(2, options.mode),
      varintField(3, options.page ?? 1),
      varintField(4, options.sportId),
    ])),
  ]));
}

export interface BetBoomTournamentRequest {
  requestId?: string;
  innerId?: string;
  /** 2 is the value the page uses when subscribing to a tournament tree. */
  mode?: 1 | 2;
  tournamentId: number;
}

/** Root field 8: the full tree of one tournament, including all matches. */
export function buildBetBoomTournamentRequest(options: BetBoomTournamentRequest): Buffer {
  const requestId = options.requestId ?? betBoomRequestId();
  const innerId = options.innerId ?? betBoomRequestId();
  return lengthDelimited(8, Buffer.concat([
    lengthDelimited(1, requestId),
    lengthDelimited(2, Buffer.concat([
      lengthDelimited(1, innerId),
      varintField(2, options.mode ?? 2),
      varintField(3, options.tournamentId),
    ])),
  ]));
}

/** Root field 1: unsubscribe from one match. */
export function buildBetBoomUnsubscribe(id = betBoomRequestId()): Buffer {
  return lengthDelimited(1, lengthDelimited(1, id));
}

/* ------------------------------------------------------------------ */
/* Tree decoding                                                       */
/* ------------------------------------------------------------------ */

function sportMeta(container: BetBoomWireField[]): { slug: string; name: string | null } | null {
  /*
   * The live `sport tree` reply (root 7 -> root 8 -> field 5 -> field 6)
   * carries the sport meta directly in field 1 and the tournaments in field 2:
   *
   *   {1:{3:"CS2", 9:"counter-strike-2"}, 2:[tournament, ...]}
   *
   * A tournament container instead wraps the same meta one level deeper in
   * field 2 -> field 1. The original decoder only understood the latter and
   * therefore lost the sport slug (and with it the event URL) for matches that
   * arrived through the sport-tree request. Accept both layouts.
   */
  const candidates = [wireMessage(container, 1), wireMessage(container, 2)];
  for (const meta of candidates) {
    if (!meta) continue;
    const directSlug = wireString(meta, 9);
    if (directSlug) return { slug: directSlug, name: wireString(meta, 3) };
    const nested = wireMessage(meta, 1);
    if (!nested) continue;
    const nestedSlug = wireString(nested, 9);
    if (nestedSlug) return { slug: nestedSlug, name: wireString(nested, 3) };
  }
  return null;
}

function tournamentMeta(container: BetBoomWireField[]): { id: number; name: string | null; sportSlug: string | null } | null {
  const meta = wireMessage(container, 1);
  if (!meta) return null;
  const id = wireVarint(meta, 1);
  if (!id) return null;
  const name = wireString(meta, 4) ?? wireString(meta, 12);
  const sport = sportMeta(container);
  // A tournament container always has a repeated match child (field 3).
  // Without one this may be an unrelated `{1:{1:id}}` envelope.
  const hasMatches = wireMessages(container, 3).length > 0;
  if (!hasMatches && !name) return null;
  return { id, name, sportSlug: sport?.slug ?? null };
}

interface WalkContext {
  sportSlug: string | null;
  league: string | null;
  tournamentSports: ReadonlyMap<number, string> | undefined;
  tournamentNames: ReadonlyMap<number, string> | undefined;
  receivedAt: Date;
}

function decodeTeam(team: BetBoomWireField[]): BetBoomTeam | null {
  const name = wireString(team, 3) ?? wireString(team, 4);
  if (!name) return null;
  return {
    id: wireVarint(team, 1),
    supplierId: wireString(team, 2),
    name,
    shortName: wireString(team, 4),
  };
}

function decodeStake(
  fields: BetBoomWireField[],
  matchId: number,
  receivedAt: Date,
): BetBoomStake | null {
  const marketId = wireVarint(fields, 7);
  const outcomeOrder = wireVarint(fields, 8);
  const label = wireString(fields, 5);
  const shortLabel = wireString(fields, 6);
  const suppliedKey = wireString(fields, 1);
  const key = suppliedKey ?? (
    marketId !== null && outcomeOrder !== null
      ? `${marketId}:${outcomeOrder}:${label ?? ''}`
      : null
  );
  if (!key) return null;
  return {
    key,
    matchId: wireVarint(fields, 2) ?? matchId,
    marketId,
    groupId: wireVarint(fields, 13),
    outcomeOrder,
    odds: wireDouble(fields, 10),
    line: wireDouble(fields, 9),
    label,
    shortLabel,
    marketTitle: wireString(fields, 14),
    marketType: wireString(fields, 18),
    availability: wireVarint(fields, 11),
    updatedAt: receivedAt.toISOString(),
  };
}

function decodeMatch(container: BetBoomWireField[], context: WalkContext): BetBoomMatch | null {
  const info = wireMessage(container, 1);
  if (!info) return null;
  const supplierId = wireString(info, 5);
  if (!supplierId || !supplierId.startsWith('od:match:')) return null;
  const id = wireVarint(info, 1);
  const tournamentId = wireVarint(info, 10);
  if (!id || !tournamentId) return null;

  const teams = wireMessages(info, 16);
  const homeTeam = teams.length > 0 ? wireMessage(teams[0]!, 1) : null;
  const awayTeam = teams.length > 0 ? wireMessage(teams[0]!, 3) : null;
  const home = homeTeam ? decodeTeam(homeTeam) : null;
  const away = awayTeam ? decodeTeam(awayTeam) : null;
  if (!home || !away) return null;

  const scoreField = wireMessage(info, 20);
  const score = (scoreField ? wireString(scoreField, 2) : null)?.trim() ?? '';
  const sportSlug =
    context.tournamentSports?.get(tournamentId) ??
    context.sportSlug ??
    null;
  const tournamentName =
    context.tournamentNames?.get(tournamentId) ??
    context.league ??
    null;

  const markets = new Map<string, BetBoomStake>();
  for (const stakeFields of wireMessages(container, 2)) {
    const stake = decodeStake(stakeFields, id, context.receivedAt);
    if (stake) markets.set(stake.key, stake);
  }

  return {
    id,
    supplierId,
    tournamentId,
    tournamentName,
    sportSlug,
    game: gameFromSportSlug(sportSlug),
    startTime: wireString(info, 13),
    bestOf: wireString(info, 17),
    score,
    home,
    away,
    additionalMarkets: wireVarint(info, 24),
    markets,
    updatedAt: context.receivedAt.toISOString(),
  };
}

export function gameFromSportSlug(slug: string | null | undefined): string | null {
  if (!slug) return null;
  const value = slug.trim().toLowerCase();
  if (value === 'counter-strike-2' || value === 'cs2' || value === 'csgo') return 'cs2';
  if (value === 'dota-2' || value === 'dota2') return 'dota-2';
  if (value === 'league-of-legends' || value === 'lol') return 'lol';
  if (value === 'valorant') return 'valorant';
  return 'other';
}

function walkMatches(
  msg: BetBoomWireField[],
  context: WalkContext,
  out: Map<number, BetBoomMatch>,
  tournamentNames: Map<number, string>,
  tournamentSports: Map<number, string>,
): void {
  const match = decodeMatch(msg, context);
  if (match) {
    const existing = out.get(match.id);
    if (!existing) {
      out.set(match.id, match);
    } else {
      for (const [key, stake] of match.markets) existing.markets.set(key, stake);
      existing.updatedAt = match.updatedAt;
      if (match.startTime) existing.startTime = match.startTime;
      if (match.score) existing.score = match.score;
      if (match.tournamentName) existing.tournamentName = match.tournamentName;
      if (match.sportSlug) existing.sportSlug = match.sportSlug;
    }
    return;
  }

  const meta = tournamentMeta(msg);
  if (meta) {
    if (meta.name) tournamentNames.set(meta.id, meta.name);
    if (meta.sportSlug) tournamentSports.set(meta.id, meta.sportSlug);
  }

  const sport = sportMeta(msg);
  const nextContext: WalkContext = {
    ...context,
    sportSlug: sport?.slug ?? context.sportSlug,
    league: meta?.name ?? context.league,
  };
  for (const entry of msg) {
    if (entry.wire !== 2 || !Buffer.isBuffer(entry.value)) continue;
    const child = decodeWireMessage(entry.value);
    if (child) walkMatches(child, nextContext, out, tournamentNames, tournamentSports);
  }
}

export function decodeBetBoomFrame(input: Buffer, context: BetBoomFrameContext): BetBoomDecodedFrame {
  const root = decodeWireMessage(input);
  if (!root) {
    return { kind: 'unknown', rootFields: [], requestId: null, matches: [] };
  }
  const rootFields = root.map((entry) => entry.field);
  const kind: BetBoomFrameKind =
    rootFields.includes(8) || rootFields.includes(9)
      ? 'snapshot'
      : rootFields.includes(29)
        ? 'delta'
        : rootFields.some((field) => field === 2 || field === 4 || field === 13 || field === 24)
          ? 'ack'
          : 'unknown';

  const tournamentNames = new Map<number, string>();
  const tournamentSports = new Map<number, string>();
  if (context.tournamentNames) {
    for (const [id, name] of context.tournamentNames) tournamentNames.set(id, name);
  }
  if (context.tournamentSports) {
    for (const [id, slug] of context.tournamentSports) tournamentSports.set(id, slug);
  }

  const matches = new Map<number, BetBoomMatch>();
  const walkContext: WalkContext = {
    sportSlug: null,
    league: null,
    tournamentSports: context.tournamentSports,
    tournamentNames: context.tournamentNames,
    receivedAt: context.receivedAt,
  };
  walkMatches(root, walkContext, matches, tournamentNames, tournamentSports);

  // Apply the metadata collected in this frame to matches that had no parent
  // context at decode time.
  for (const match of matches.values()) {
    if (!match.tournamentName) match.tournamentName = tournamentNames.get(match.tournamentId) ?? null;
    if (!match.sportSlug) match.sportSlug = tournamentSports.get(match.tournamentId) ?? null;
    if (!match.game) match.game = gameFromSportSlug(match.sportSlug);
  }

  const requestId =
    wireString(root, 4) ??
    (wireVarint(root, 4) !== null ? String(wireVarint(root, 4)) : null);

  return {
    kind,
    rootFields,
    requestId,
    matches: [...matches.values()],
  };
}

/* ------------------------------------------------------------------ */
/* State + quote mapping                                               */
/* ------------------------------------------------------------------ */

export interface BetBoomQuoteOptions {
  /** true = only live matches, false = only prematch, undefined = both. */
  live?: boolean;
  tournamentSports?: ReadonlyMap<number, string>;
  tournamentNames?: ReadonlyMap<number, string>;
  /** A live match with no score is still considered live for this long. */
  liveStartGraceMs?: number;
}

export interface BetBoomMatchWin {
  home: BetBoomStake;
  away: BetBoomStake;
  marketTitle: string;
  marketId: number | null;
}

function matchWinner(match: BetBoomMatch): BetBoomMatchWin | null {
  let home: BetBoomStake | null = null;
  let away: BetBoomStake | null = null;
  for (const stake of match.markets.values()) {
    if (stake.groupId !== BETBOOM_MATCH_WINNER_GROUP) continue;
    if (stake.availability === 0) continue;
    if (stake.odds === null || !Number.isFinite(stake.odds) || stake.odds <= 1) continue;
    const role = winnerRole(stake);
    if (role === 'home') home = stake;
    else if (role === 'away') away = stake;
  }
  if (!home || !away) return null;
  return {
    home,
    away,
    marketTitle: home.marketTitle ?? away.marketTitle ?? 'Исход матча',
    marketId: home.marketId ?? away.marketId ?? null,
  };
}

function winnerRole(stake: BetBoomStake): 'home' | 'away' | null {
  const key = stake.key;
  const match = /^od:match:\d+\/1\/([12])(?:[?/]|$)/.exec(key);
  if (match) return match[1] === '1' ? 'home' : 'away';
  const short = (stake.shortLabel ?? '').trim().toUpperCase();
  if (short === 'П1' || short === '1') return 'home';
  if (short === 'П2' || short === '2') return 'away';
  return null;
}

export function isBetBoomMatchLive(match: BetBoomMatch, now: Date, graceMs = 0): boolean {
  // The venue's own score field is the only in-play marker observed on every
  // captured live frame. A start time in the past is not enough: a delayed
  // prematch event must never be published as a live price.
  if (match.score.trim() !== '') return true;
  if (graceMs <= 0 || !match.startTime) return false;
  const start = Date.parse(match.startTime);
  if (!Number.isFinite(start)) return false;
  const age = now.getTime() - start;
  return age >= 0 && age <= graceMs;
}

function eventUrlFor(match: BetBoomMatch, sportSlug: string | null): string | null {
  const slug = sportSlug ??
    (match.game === 'cs2' ? 'counter-strike-2' : match.game === 'dota-2' ? 'dota-2' : null);
  if (!slug || !match.tournamentId || !match.id) return null;
  return `https://betboom.ru/esport/${slug}/${match.tournamentId}/${match.id}`;
}

function quoteFromStake(
  match: BetBoomMatch,
  win: BetBoomMatchWin,
  role: 'home' | 'away',
  now: Date,
  options: BetBoomQuoteOptions,
  live: boolean,
): RawQuote {
  const stake = role === 'home' ? win.home : win.away;
  const sportSlug = match.sportSlug ??
    options.tournamentSports?.get(match.tournamentId) ??
    null;
  const externalEventId = `betboom_${match.id}`;
  const externalMarketId = `${externalEventId}:match_winner`;
  const externalOutcomeId = `${externalMarketId}:${role}`;
  const team = role === 'home' ? match.home : match.away;
  const eventUrl = eventUrlFor(match, sportSlug);
  const game = match.game ?? gameFromSportSlug(sportSlug);
  const observedAt = now.toISOString();

  return {
    sourceId: 'betboom' as RawQuote['sourceId'],
    externalEventId,
    externalMarketId,
    externalOutcomeId,
    rawEventTitle: `${match.home.name} - ${match.away.name}`,
    // BetBoom publishes this group under the localized "Исход матча" title
    // and labels each selection with the team name. Normalize both to the
    // canonical two-way moneyline shape used by every other decimal book so
    // the matcher can compare it with Polymarket and the RU books.
    rawMarketTitle: 'Match Winner (12)',
    rawOutcomeLabel: role === 'home' ? 'Home' : 'Away',
    rawValue: stake.odds!,
    oddsType: 'decimal',
    side: role === 'away' ? 'no' : 'yes',
    currency: 'RUB',
    commissionRate: 0,
    priceSide: 'ask',
    marketStatus: 'open',
    eventUrl,
    sourceUpdatedAt: stake.updatedAt || match.updatedAt,
    metadata: {
      sport: 'esports',
      esportsGame: game,
      league: match.tournamentName ?? options.tournamentNames?.get(match.tournamentId) ?? null,
      startTime: match.startTime,
      observedAt,
      outcomes: ['home', 'away'],
      role,
      homeTeam: match.home.name,
      awayTeam: match.away.name,
      participants: [match.home.name, match.away.name],
      competitorName: team.name,
      isLive: live ? true : undefined,
      liveScore: live ? match.score : undefined,
      betboomMatchId: match.id,
      betboomSupplierId: match.supplierId,
      betboomTournamentId: match.tournamentId,
      betboomGroupId: BETBOOM_MATCH_WINNER_GROUP,
      betboomMarketId: win.marketId,
      betboomBestOf: match.bestOf,
      betboomAdditionalMarkets: match.additionalMarkets,
      betboomMarketKey: stake.key,
      // 0 is the venue's locked/suspended flag; absent is unknown but allowed.
      betboomAvailable: stake.availability !== 0,
      betboomAvailability: stake.availability,
      scraped: true,
    },
  };
}

/** Convert one match to the two full-match-winner quotes we can defend. */
export function betBoomMatchQuotes(
  match: BetBoomMatch,
  now: Date,
  options: BetBoomQuoteOptions = {},
): RawQuote[] {
  const live = isBetBoomMatchLive(match, now, options.liveStartGraceMs);
  if (options.live === true && !live) return [];
  if (options.live === false && live) return [];
  if (options.live === false && match.startTime) {
    const start = Date.parse(match.startTime);
    if (!Number.isFinite(start) || start <= now.getTime()) return [];
  }
  if (!match.startTime) return [];
  const win = matchWinner(match);
  if (!win) return [];
  return [
    quoteFromStake(match, win, 'home', now, options, live),
    quoteFromStake(match, win, 'away', now, options, live),
  ];
}

function mergeStake(
  previous: BetBoomStake | undefined,
  incoming: BetBoomStake,
  receivedAt: Date,
): BetBoomStake {
  /*
   * A sport-tree snapshot repeats every known selection, including a locked
   * one whose odds never change. The frame timestamp is therefore not a price
   * timestamp. Preserve the old change time for an unchanged value so the
   * live quote-age guard can reject a frozen/locked quote.
   */
  const unchanged = previous !== undefined
    && previous.odds === incoming.odds
    && previous.availability === incoming.availability;
  return {
    ...incoming,
    updatedAt: unchanged ? previous.updatedAt : receivedAt.toISOString(),
  };
}

export class BetBoomTreeState {
  private readonly matches = new Map<number, BetBoomMatch>();

  apply(frame: BetBoomDecodedFrame, receivedAt: Date = new Date()): number {
    let applied = 0;
    for (const match of frame.matches) {
      const existing = this.matches.get(match.id);
      const isSnapshot = frame.kind === 'snapshot';
      if (!existing) {
        this.matches.set(match.id, {
          ...match,
          updatedAt: receivedAt.toISOString(),
          markets: new Map(match.markets),
        });
        applied += 1;
        continue;
      }
      if (isSnapshot) {
        /*
         * A snapshot is authoritative for the market set: a removed/locked
         * selection disappears. For selections still present, retain the
         * real price-change time when the value is identical.
         */
        const merged = new Map<string, BetBoomStake>();
        for (const [key, stake] of match.markets) {
          merged.set(key, mergeStake(existing.markets.get(key), stake, receivedAt));
        }
        existing.markets = merged;
        existing.updatedAt = receivedAt.toISOString();
        if (match.startTime) existing.startTime = match.startTime;
        if (match.score) existing.score = match.score;
        if (match.tournamentName) existing.tournamentName = match.tournamentName;
        if (match.sportSlug) existing.sportSlug = match.sportSlug;
        if (match.game) existing.game = match.game;
        applied += 1;
        continue;
      }
      /*
       * Root 29 is a delta. The venue omits unchanged fields, so merge rather
       * than replacing a complete snapshot with a one-market update.
       */
      for (const [key, stake] of match.markets) {
        existing.markets.set(
          key,
          mergeStake(existing.markets.get(key), stake, receivedAt),
        );
      }
      existing.updatedAt = receivedAt.toISOString();
      if (match.startTime) existing.startTime = match.startTime;
      if (match.score) existing.score = match.score;
      if (match.tournamentName) existing.tournamentName = match.tournamentName;
      if (match.sportSlug) existing.sportSlug = match.sportSlug;
      if (match.game) existing.game = match.game;
      applied += 1;
    }
    return applied;
  }

  quotes(now: Date, options: BetBoomQuoteOptions = {}): RawQuote[] {
    const out: RawQuote[] = [];
    const seen = new Set<string>();
    for (const match of this.matches.values()) {
      for (const quote of betBoomMatchQuotes(match, now, options)) {
        if (seen.has(quote.externalOutcomeId)) continue;
        seen.add(quote.externalOutcomeId);
        out.push(quote);
      }
    }
    return out;
  }

  match(matchId: number): BetBoomMatch | undefined {
    return this.matches.get(matchId);
  }

  all(): BetBoomMatch[] {
    return [...this.matches.values()];
  }

  clear(): void {
    this.matches.clear();
  }

  get size(): number {
    return this.matches.size;
  }
}
