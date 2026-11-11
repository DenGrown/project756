import type { RawQuote } from '../domain/types.js';
import { fetchWithProxy } from './http.js';
import { config } from '../config.js';
import { sportEnabled } from '../normalization/sports.js';
import {
  PARI_FACTORS,
  pariSportSlug,
  rootSport,
  type PariEvent,
  type PariFactor,
  type PariPayload,
  type PariSport,
} from './pari.js';

/**
 * Fonbet live esports.
 *
 * Discovered from fon.bet's own /live network traffic:
 *
 *   GET https://line-lb54-w.bk6bba-resources.com/ma/events/listBase
 *       ?lang=en&scopeMarket=1600
 *
 * The same public packet carries both `place: "line"` and `place: "live"`
 * events. The site's initial live request `listLight?lang=en&place=live`
 * returns only a small featured football slice (verified: 49 live level-1
 * fixtures, zero esports), so it cannot be used for esports coverage. The full
 * packet is ~8 MB but needs no cookie/token and is the only complete live list.
 *
 * The site then polls `/ma/events/list?lang=en&scopeMarket=1600&version=<n>`:
 * a patch of entities changed since `fromVersion`, each keyed by id. The patch
 * is *not* a whole-packet replacement (`customFactors` may contain only the
 * factors that changed), and a finished/removed event arrives with
 * `place: "notActive"` - a tombstone, not an omission. We apply that patch to
 * an in-memory state and periodically re-read listBase as a full resync.
 *
 * Live esports match winner is the same factor pair as prematch:
 *   921 = home, 922 = draw (usually absent), 923 = away.
 */

const HOSTS = [
  'https://line-lb54-w.bk6bba-resources.com',
  'https://line-lb61-w.bk6bba-resources.com',
  'https://line-vk-w.bk6bba-resources.ru',
];
const PATH = '/ma/events/listBase?lang=en&scopeMarket=1600';
const DELTA_PATH = '/ma/events/list?lang=en&scopeMarket=1600';
const SITE = 'https://fon.bet';
const PAGE_URL = `${SITE}/live`;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const HEADERS: Record<string, string> = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  origin: 'https://fon.bet',
  referer: 'https://fon.bet/live',
  'user-agent': UA,
};

export interface FonbetLiveEvent extends PariEvent {
  level?: number;
  kind?: number;
  name?: string;
}

/** A delta event is normally a full object, but only `id`/`place` are required. */
export interface FonbetLivePatchEvent extends Partial<FonbetLiveEvent> {
  id: number;
}

export interface FonbetLiveInfo {
  eventId: number;
  timer?: string;
  scoreComment?: string;
  scoreFunction?: string;
}

export interface FonbetLiveEventBlock {
  eventId: number;
  state?: string;
  factors?: number[];
}

export interface FonbetLivePayload extends PariPayload {
  packetVersion?: number;
  events?: FonbetLiveEvent[];
  eventBlocks?: FonbetLiveEventBlock[];
  liveEventInfos?: FonbetLiveInfo[];
}

export interface FonbetLiveDelta extends Omit<FonbetLivePayload, 'events'> {
  events?: FonbetLivePatchEvent[];
  fromVersion?: number;
}

export interface FonbetLiveTransportResult<T> {
  payload: T;
  bytes: number;
}

/** Injectable transport, so delta merging is unit-tested without the network. */
export interface FonbetLiveTransport {
  fetchFull(): Promise<FonbetLiveTransportResult<FonbetLivePayload>>;
  fetchDelta(version: number): Promise<FonbetLiveTransportResult<FonbetLiveDelta>>;
}

export interface FonbetLiveReaderOptions {
  transport?: FonbetLiveTransport;
  /**
   * A full listBase resync is the final authority on deletions and on factors
   * that disappeared without a tombstone. 60 s caps that exposure while still
   * making the per-second path a ~100 KB delta instead of an 8 MB packet.
   */
  fullSnapshotMs?: number;
}

export type FonbetLiveReadMode = 'full' | 'delta' | 'full-fallback';

export interface FonbetLivePoll {
  quotes: RawQuote[];
  mode: FonbetLiveReadMode;
  packetVersion: number | null;
  fromVersion: number | null;
  deltaEvents: number;
  deltaFactors: number;
  tombstones: number;
  bytes: number;
  latencyMs: number;
  fullSnapshots: number;
  deltaReads: number;
  fallbackReason: string | null;
}

const PLACEHOLDER_TEAM = /^(?:home|away|team\s*[12]|tbd|tba|player\s*[12]|участник\s*[12]|хозяева|гости)$/i;
const PROP_TEAM = /\([^)]*\)\s*$/;
const PROP_SEGMENT = /(?:comparison|player|prop|rushing|receiving|passing|yards|shots|goals|assists|corners|cards|fouls|tackles|saves)/i;

/** Fonbet tournament segment -> canonical game slug. */
export function fonbetGame(value: string | null | undefined): string | null {
  if (!value) return null;
  const name = value.toLowerCase();
  if (/dota/.test(name)) return 'dota-2';
  if (/counter[\s-]*strike|cs2|cs:go|csgo/.test(name)) return 'cs2';
  if (/league\s*of\s*legends|\blol\b/.test(name)) return 'lol';
  if (/valorant/.test(name)) return 'valorant';
  return null;
}

/**
 * Parse the live portion of a Fonbet packet into 1X2 quotes.
 *
 * Only level-1 live fixtures are considered: level-2/3 rows are period,
 * handicap, total and player-prop sub-markets. A live fixture whose start
 * time is still in the future (Fonbet lists "not started" events in the live
 * book) is skipped, as are blocked events and fixtures with fewer than two
 * numeric winner factors.
 */
export function parseFonbetLive(payload: FonbetLivePayload, now: Date): RawQuote[] {
  const sports = new Map<number, PariSport>(
    (payload.sports ?? []).map((sport) => [sport.id, sport]),
  );
  const blocked = new Set(
    (payload.eventBlocks ?? [])
      .filter((block) => !block.state || block.state === 'blocked')
      .map((block) => block.eventId),
  );
  const factors = new Map<number, Map<number, number>>();
  for (const entry of payload.customFactors ?? []) {
    const map = new Map<number, number>();
    for (const factor of (entry as PariFactor).factors ?? []) {
      if (Number.isFinite(factor.v)) map.set(factor.f, factor.v);
    }
    factors.set(entry.e, map);
  }
  const liveInfo = new Map<number, FonbetLiveInfo>(
    (payload.liveEventInfos ?? []).map((info) => [info.eventId, info]),
  );

  const out: RawQuote[] = [];
  const observedAt = now.toISOString();

  for (const event of payload.events ?? []) {
    if (event.place !== 'live') continue;
    if (event.level !== undefined && event.level !== 1) continue;
    if (blocked.has(event.id)) continue;
    if (!event.startTime || !Number.isFinite(event.startTime)) continue;
    if (event.startTime * 1000 > now.getTime()) continue;
    if (!event.team1 || !event.team2) continue;
    if (PLACEHOLDER_TEAM.test(event.team1.trim()) || PLACEHOLDER_TEAM.test(event.team2.trim())) continue;

    const segment = sports.get(event.sportId);
    const root = rootSport(sports, event.sportId);
    if (!root) continue;
    const segmentName = segment?.name ?? '';
    if (PROP_TEAM.test(event.team1.trim()) || PROP_TEAM.test(event.team2.trim())) continue;
    if (PROP_SEGMENT.test(segmentName)) continue;

    const sport = pariSportSlug(root.name);
    if (sport !== 'esports') continue;

    const book = factors.get(event.id);
    if (!book) continue;
    const home = book.get(PARI_FACTORS.home);
    const away = book.get(PARI_FACTORS.away);
    if (home === undefined || away === undefined) continue;
    if (!(home > 1) || !(away > 1)) continue;
    const draw = book.get(PARI_FACTORS.draw);
    const roles: Partial<Record<'home' | 'draw' | 'away', number>> = { home, away };
    if (draw !== undefined && draw > 1) roles.draw = draw;

    const declared: Array<'home' | 'draw' | 'away'> = roles.draw !== undefined
      ? ['home', 'draw', 'away']
      : ['home', 'away'];
    const externalEventId = `fonbet_${event.id}`;
    const externalMarketId = `${externalEventId}:1x2`;
    const startTime = new Date(event.startTime * 1000).toISOString();
    const title = `${event.team1} - ${event.team2}`;
    const categorySlug = root.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
    const sportAlias = (root.alias ?? '').trim() || categorySlug;
    const eventUrl =
      `${SITE}/sports/${sportAlias}/category/${categorySlug}/${event.sportId}/${event.id}`;
    const info = liveInfo.get(event.id);

    declared.forEach((role) => {
      const value = roles[role];
      if (value === undefined) return;
      out.push({
        sourceId: 'fonbet',
        externalEventId,
        externalMarketId,
        externalOutcomeId: `${externalMarketId}:${role}`,
        rawEventTitle: title,
        rawMarketTitle: declared.length === 3 ? 'Match Winner (1X2)' : 'Match Winner (12)',
        rawOutcomeLabel: role === 'home' ? 'Home' : role === 'away' ? 'Away' : 'Draw',
        rawValue: value,
        oddsType: 'decimal',
        side: role === 'away' ? 'no' : 'yes',
        currency: 'RUB',
        commissionRate: 0,
        priceSide: 'ask',
        marketStatus: 'open',
        eventUrl,
        metadata: {
          sport,
          league: segmentName || null,
          esportsGame: fonbetGame(segmentName || root.name),
          startTime,
          isLive: true,
          observedAt,
          outcomes: declared,
          competitorName: role === 'draw' ? null : role === 'home' ? event.team1 : event.team2,
          lineEventId: event.id,
          liveTimer: info?.timer ?? null,
          liveScore: info?.scoreComment ?? null,
          linkParts: {
            sportAlias,
            categorySlug,
            tournamentId: event.sportId,
            eventId: event.id,
          },
          scraped: true,
        },
      });
    });
  }

  return out;
}

let preferredHost: string | null = null;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function validId(value: unknown): number {
  const id = finiteNumber(value);
  if (id === null) throw new Error('Fonbet live: malformed packet entity id');
  return id;
}

function optionalArray<T>(value: unknown, label: string): T[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`Fonbet live: malformed ${label} array`);
  return value as T[];
}

async function fetchPacket<T>(
  path: string,
  version: number | null,
): Promise<FonbetLiveTransportResult<T>> {
  const hosts = preferredHost
    ? [preferredHost, ...HOSTS.filter((host) => host !== preferredHost)]
    : HOSTS;
  let lastError: unknown = null;
  for (const host of hosts) {
    try {
      const url = `${host}${path}${version === null ? '' : `&version=${encodeURIComponent(String(version))}`}`;
      const response = await fetchWithProxy(url, {
        headers: HEADERS,
        signal: AbortSignal.timeout(90_000),
      }, 'fonbet');
      if (!response.ok) {
        lastError = new Error(`HTTP ${response.status} from ${host}`);
        continue;
      }
      const text = await response.text();
      const payload = JSON.parse(text) as T;
      preferredHost = host;
      return { payload, bytes: Buffer.byteLength(text) };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function fetchFullPacket(): Promise<FonbetLiveTransportResult<FonbetLivePayload>> {
  const result = await fetchPacket<FonbetLivePayload>(PATH, null);
  if (!Array.isArray(result.payload.events) || result.payload.events.length === 0) {
    throw new Error('Fonbet live: empty listBase payload');
  }
  return result;
}

async function fetchDeltaPacket(
  version: number,
): Promise<FonbetLiveTransportResult<FonbetLiveDelta>> {
  const result = await fetchPacket<FonbetLiveDelta>(DELTA_PATH, version);
  if (finiteNumber(result.payload.packetVersion) === null) {
    throw new Error('Fonbet live: delta payload has no packetVersion');
  }
  return result;
}

const defaultTransport: FonbetLiveTransport = {
  fetchFull: fetchFullPacket,
  fetchDelta: fetchDeltaPacket,
};

interface DeltaApplyResult {
  reset: boolean;
  events: number;
  factors: number;
  tombstones: number;
}

/**
 * Stateful live reader: one full listBase packet, then id-keyed deltas.
 *
 * All mutations are validated before the state is touched. A malformed or
 * inconsistent delta is never applied partially: the poll falls back to a full
 * listBase immediately, and the next poll also starts from a full resync.
 */
export class FonbetLiveReader {
  private readonly transport: FonbetLiveTransport;
  private readonly fullSnapshotMs: number;

  private sports = new Map<number, PariSport>();
  private events = new Map<number, FonbetLiveEvent>();
  private eventBlocks = new Map<number, FonbetLiveEventBlock>();
  /** Factor id -> value. Delta entries are patches; absent factors stay valid. */
  private customFactors = new Map<number, Map<number, number>>();
  private liveEventInfos = new Map<number, FonbetLiveInfo>();

  private packetVersion: number | null = null;
  private lastFullAt = 0;
  private forceFull = true;
  private fullSnapshots = 0;
  private deltaReads = 0;

  constructor(options: FonbetLiveReaderOptions = {}) {
    this.transport = options.transport ?? defaultTransport;
    const configured = options.fullSnapshotMs
      ?? Number(process.env.FONBET_LIVE_FULL_SNAPSHOT_MS ?? 60_000);
    this.fullSnapshotMs = Number.isFinite(configured) ? Math.max(0, configured) : 60_000;
  }

  async poll(now: Date): Promise<FonbetLivePoll> {
    const started = performance.now();
    const nowMs = now.getTime();
    const expected = this.packetVersion;
    const needsFull = expected === null
      || this.forceFull
      || nowMs - this.lastFullAt >= this.fullSnapshotMs;

    let mode: FonbetLiveReadMode = 'full';
    let bytes = 0;
    let fromVersion: number | null = null;
    let deltaEvents = 0;
    let deltaFactors = 0;
    let tombstones = 0;
    let fallbackReason: string | null = null;

    if (needsFull) {
      const full = await this.transport.fetchFull();
      this.loadFull(full.payload, nowMs);
      bytes = full.bytes;
    } else {
      try {
        const delta = await this.transport.fetchDelta(expected);
        bytes = delta.bytes;
        fromVersion = finiteNumber(delta.payload.fromVersion);
        const applied = this.applyDelta(delta.payload, expected, nowMs);
        deltaEvents = applied.events;
        deltaFactors = applied.factors;
        tombstones = applied.tombstones;
        this.deltaReads += 1;
        mode = applied.reset ? 'full' : 'delta';
      } catch (error) {
        fallbackReason = errorMessage(error);
        /*
         * The delta cursor is not trustworthy for this cycle. Rebuild from the
         * authoritative full packet before publishing anything; if that also
         * fails, the caller sees an error and the old snapshot is left to age
         * out instead of being refreshed with partial state.
         */
        this.forceFull = true;
        try {
          const full = await this.transport.fetchFull();
          this.loadFull(full.payload, nowMs);
          bytes = full.bytes;
          mode = 'full-fallback';
        } catch (fullError) {
          throw new Error(
            `Fonbet live: delta read failed (${fallbackReason}); full fallback failed (${errorMessage(fullError)})`,
          );
        }
      }
    }

    const quotes = this.quotes(now);
    return {
      quotes,
      mode,
      packetVersion: this.packetVersion,
      fromVersion,
      deltaEvents,
      deltaFactors,
      tombstones,
      bytes,
      latencyMs: Math.round(performance.now() - started),
      fullSnapshots: this.fullSnapshots,
      deltaReads: this.deltaReads,
      fallbackReason,
    };
  }

  private loadFull(payload: FonbetLivePayload, nowMs: number): void {
    if (!Array.isArray(payload.events)) {
      throw new Error('Fonbet live: full packet has no events array');
    }
    const sports = new Map<number, PariSport>();
    for (const sport of optionalArray<PariSport>(payload.sports, 'sports')) {
      const id = validId(sport.id);
      sports.set(id, { ...sport, id });
    }
    const events = new Map<number, FonbetLiveEvent>();
    for (const event of payload.events) {
      const id = validId(event.id);
      if (event.place === 'notActive') continue;
      events.set(id, { ...event, id });
    }
    const factors = new Map<number, Map<number, number>>();
    for (const entry of optionalArray<PariFactor>(payload.customFactors, 'customFactors')) {
      const eventId = validId(entry.e);
      if (!events.has(eventId)) continue;
      const values = new Map<number, number>();
      for (const factor of optionalArray<{ f: number; v: number }>(entry.factors, 'factors')) {
        if (finiteNumber(factor.f) && finiteNumber(factor.v)) values.set(factor.f, factor.v);
      }
      factors.set(eventId, values);
    }
    const blocks = new Map<number, FonbetLiveEventBlock>();
    for (const block of optionalArray<FonbetLiveEventBlock>(payload.eventBlocks, 'eventBlocks')) {
      const eventId = validId(block.eventId);
      blocks.set(eventId, { ...block, eventId });
    }
    const infos = new Map<number, FonbetLiveInfo>();
    for (const info of optionalArray<FonbetLiveInfo>(payload.liveEventInfos, 'liveEventInfos')) {
      const eventId = validId(info.eventId);
      infos.set(eventId, { ...info, eventId });
    }

    this.sports = sports;
    this.events = events;
    this.eventBlocks = blocks;
    this.customFactors = factors;
    this.liveEventInfos = infos;
    this.packetVersion = finiteNumber(payload.packetVersion);
    this.lastFullAt = nowMs;
    this.forceFull = false;
    this.fullSnapshots += 1;
  }

  private applyDelta(delta: FonbetLiveDelta, expected: number, nowMs: number): DeltaApplyResult {
    const packetVersion = finiteNumber(delta.packetVersion);
    const fromVersion = finiteNumber(delta.fromVersion);
    if (packetVersion === null) throw new Error('Fonbet live: malformed delta without packetVersion');
    if (fromVersion === null) throw new Error('Fonbet live: malformed delta without fromVersion');
    if (fromVersion === 0) {
      // A version=0 request returns the whole packet, not a patch.
      this.loadFull(delta as FonbetLivePayload, nowMs);
      return { reset: true, events: 0, factors: 0, tombstones: 0 };
    }
    if (fromVersion > expected) {
      throw new Error(
        `Fonbet live: delta starts at ${fromVersion}, state is ${expected}; full resync required`,
      );
    }
    if (packetVersion < expected) {
      throw new Error(
        `Fonbet live: delta packet ${packetVersion} is older than state ${expected}`,
      );
    }

    const events = optionalArray<FonbetLivePatchEvent>(delta.events, 'events');
    const blocks = optionalArray<FonbetLiveEventBlock>(delta.eventBlocks, 'eventBlocks');
    const factorEntries = optionalArray<PariFactor>(delta.customFactors, 'customFactors');
    const infos = optionalArray<FonbetLiveInfo>(delta.liveEventInfos, 'liveEventInfos');
    const sports = optionalArray<PariSport>(delta.sports, 'sports');

    // Validate first, mutate second: a malformed entry must not leave a
    // half-applied book that still gets published.
    const eventIds: number[] = [];
    const tombstones = new Set<number>();
    for (const event of events) {
      const id = validId(event.id);
      if (event.place !== undefined && typeof event.place !== 'string') {
        throw new Error(`Fonbet live: malformed place for event ${id}`);
      }
      if (event.sportId !== undefined && finiteNumber(event.sportId) === null) {
        throw new Error(`Fonbet live: malformed sportId for event ${id}`);
      }
      if (event.team1 !== undefined && typeof event.team1 !== 'string') {
        throw new Error(`Fonbet live: malformed team1 for event ${id}`);
      }
      if (event.team2 !== undefined && typeof event.team2 !== 'string') {
        throw new Error(`Fonbet live: malformed team2 for event ${id}`);
      }
      if (event.startTime !== undefined && finiteNumber(event.startTime) === null) {
        throw new Error(`Fonbet live: malformed startTime for event ${id}`);
      }
      if (event.level !== undefined && finiteNumber(event.level) === null) {
        throw new Error(`Fonbet live: malformed level for event ${id}`);
      }
      eventIds.push(id);
      if (event.place === 'notActive') tombstones.add(id);
    }
    const blockIds: number[] = [];
    for (const block of blocks) {
      blockIds.push(validId(block.eventId));
      if (block.state !== undefined && typeof block.state !== 'string') {
        throw new Error(`Fonbet live: malformed block state for event ${block.eventId}`);
      }
      if (block.factors !== undefined) {
        if (!Array.isArray(block.factors) || block.factors.some((factor) => finiteNumber(factor) === null)) {
          throw new Error(`Fonbet live: malformed block factors for event ${block.eventId}`);
        }
      }
    }
    let factorCount = 0;
    for (const entry of factorEntries) {
      const eventId = validId(entry.e);
      for (const factor of optionalArray<{ f: number; v: number }>(entry.factors, 'factors')) {
        if (finiteNumber(factor.f) === null || finiteNumber(factor.v) === null) {
          throw new Error(`Fonbet live: malformed factor for event ${eventId}`);
        }
        factorCount += 1;
      }
    }
    for (const info of infos) {
      const eventId = validId(info.eventId);
      for (const key of ['timer', 'scoreComment', 'scoreFunction'] as const) {
        if (info[key] !== undefined && typeof info[key] !== 'string') {
          throw new Error(`Fonbet live: malformed ${key} for event ${eventId}`);
        }
      }
    }
    for (const sport of sports) {
      validId(sport.id);
      if (sport.kind !== undefined && typeof sport.kind !== 'string') {
        throw new Error(`Fonbet live: malformed sport kind for ${sport.id}`);
      }
      if (sport.name !== undefined && typeof sport.name !== 'string') {
        throw new Error(`Fonbet live: malformed sport name for ${sport.id}`);
      }
      if (sport.parentId !== undefined && finiteNumber(sport.parentId) === null) {
        throw new Error(`Fonbet live: malformed sport parentId for ${sport.id}`);
      }
    }

    for (let index = 0; index < events.length; index += 1) {
      const event = events[index]!;
      const id = eventIds[index]!;
      if (event.place === 'notActive') continue;
      const previous = this.events.get(id);
      // A new delta event is a complete object on the wire; the partial type
      // only exists so a test can send the id/place fields the server changes.
      this.events.set(id, (previous ? { ...previous, ...event, id } : { ...event, id }) as FonbetLiveEvent);
    }
    for (const id of tombstones) {
      this.events.delete(id);
      this.customFactors.delete(id);
      this.eventBlocks.delete(id);
      this.liveEventInfos.delete(id);
    }
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index]!;
      if (tombstones.has(block.eventId)) continue;
      const previous = this.eventBlocks.get(block.eventId);
      this.eventBlocks.set(block.eventId, previous
        ? { ...previous, ...block }
        : { ...block });
    }
    for (let index = 0; index < factorEntries.length; index += 1) {
      const entry = factorEntries[index]!;
      if (tombstones.has(entry.e)) continue;
      const values = this.customFactors.get(entry.e) ?? new Map<number, number>();
      for (const factor of entry.factors ?? []) values.set(factor.f, factor.v);
      this.customFactors.set(entry.e, values);
    }
    for (const info of infos) {
      if (tombstones.has(info.eventId)) continue;
      const previous = this.liveEventInfos.get(info.eventId);
      this.liveEventInfos.set(info.eventId, previous ? { ...previous, ...info } : { ...info });
    }
    for (const sport of sports) {
      const previous = this.sports.get(sport.id);
      this.sports.set(sport.id, previous ? { ...previous, ...sport } : { ...sport });
    }

    this.packetVersion = packetVersion;
    return { reset: false, events: events.length, factors: factorCount, tombstones: tombstones.size };
  }

  private payloadForParse(): FonbetLivePayload {
    const liveEvents = [...this.events.values()].filter((event) => event.place === 'live');
    const ids = new Set(liveEvents.map((event) => event.id));
    const blocks = [...this.eventBlocks.values()].filter((block) => ids.has(block.eventId));
    const infos = [...this.liveEventInfos.values()].filter((info) => ids.has(info.eventId));
    const factors: PariFactor[] = [];
    for (const id of ids) {
      const values = this.customFactors.get(id);
      if (!values || values.size === 0) continue;
      factors.push({
        e: id,
        factors: [...values.entries()].map(([f, v]) => ({ f, v })),
      });
    }
    return {
      sports: [...this.sports.values()],
      events: liveEvents,
      eventBlocks: blocks,
      customFactors: factors,
      liveEventInfos: infos,
    };
  }

  private quotes(now: Date): RawQuote[] {
    const payload = this.payloadForParse();
    const quotes = parseFonbetLive(payload, now)
      .filter((quote) => sportEnabled(quote.metadata?.sport, config.sports.enabled));
    if (quotes.length === 0) {
      const liveFixtures = (payload.events ?? []).filter(
        (event) => event.place === 'live'
          && (event.level === undefined || event.level === 1)
          && !!event.team1
          && !!event.team2,
      ).length;
      throw new Error(
        `Fonbet live: no live esports 1X2 quotes (${liveFixtures} live fixtures in the packet).`,
      );
    }
    return quotes;
  }
}

let sharedReader: FonbetLiveReader | null = null;

function defaultReader(): FonbetLiveReader {
  sharedReader ??= new FonbetLiveReader();
  return sharedReader;
}

/** Testing/diagnostic hook: discard the process-wide delta cursor. */
export function resetFonbetLiveReader(): void {
  sharedReader = null;
}

/**
 * One live poll. The first call reads the full packet; later calls use the
 * version cursor and fall back to a full resync on any delta inconsistency.
 */
export async function fetchFonbetLivePoll(now: Date): Promise<FonbetLivePoll> {
  return defaultReader().poll(now);
}

/**
 * Full live esports 1X2 quotes from Fonbet.
 *
 * Returns only fixtures whose `place` is `live`, whose start time has passed,
 * and whose winner market is currently numeric. Throws when the packet has no
 * live esports market at all, so an empty list is never mistaken for success.
 */
export async function fetchFonbetLiveQuotes(now: Date): Promise<RawQuote[]> {
  return (await fetchFonbetLivePoll(now)).quotes;
}

export const FONBET_LIVE_URL = PAGE_URL;
export const FONBET_LIVE_API = `${HOSTS[0]}${PATH}`;
