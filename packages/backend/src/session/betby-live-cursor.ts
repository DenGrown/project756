/**
 * Stateful BetBy live cursor merge — prototype, feature-flagged.
 *
 * The production live worker currently calls `fetchBetbyLiveHttp()` on every
 * cycle. That reader downloads the version list and every snapshot chunk,
 * then follows at most `LIVE_BETBY_DELTA_HOPS` (default 3) delta hops. On a
 * slow or partially failing delta chain the worker still has to fall back to
 * a full snapshot, and a partial full read can be published as if it were a
 * complete book.
 *
 * This module keeps one complete in-memory book per worker between cycles:
 *
 *   - the first successful read is a full snapshot (`deltaHops: 0`);
 *   - every later cycle follows the `version` cursor advertised by the last
 *     chunk, so only the changes are downloaded;
 *   - `null` event/market entries are applied as tombstones;
 *   - a delta is applied only when its `version` advances the cursor; a
 *     non-advancing answer is an idle heartbeat, never a duplicate apply;
 *   - a partial baseline is rejected and the previous complete state is kept;
 *   - the state is periodically rebased from a complete snapshot, and also
 *     after a missing cursor (404/410), an oversized delta, repeated errors,
 *     or a stale source timestamp.
 *
 * The merge rules are deliberately the same ones verified by the shadow in
 * `betby-cursor-shadow.ts` (`events[id] === null`, `markets[id] === null`,
 * description merge, `spec`/`market` market merge). The shadow module remains
 * standalone; this module is the production-facing prototype and is wired
 * into `collectors/live-worker.ts` only when `BETBY_LIVE_CURSOR=true`.
 *
 * Nothing here starts a browser, touches profiles, posts a snapshot, or writes
 * a database. With the flag off the worker keeps its previous code path.
 */
import { createHash } from 'node:crypto';
import type { RawQuote, SourceId } from '../domain/types.js';
import { captureToQuotes, emptyCapture, type BetbyCapture } from './betby-collect.js';
import {
  fetchBetbyLiveHttp,
  type BetbyEndpoint,
} from './betby-http.js';
import { fetchWithProxy } from '../sources/http.js';
import type { VenueKey } from './venues.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export type BetbyLiveCursorMergeMode = 'spec' | 'market';

export interface BetbyLiveCursorConfig {
  /** The only switch. False by default; false keeps the old live reader. */
  enabled: boolean;
  /** Venues this stateful path may run on; empty = all known BetBy venues. */
  venues: VenueKey[];
  /** Periodic complete rebase interval. */
  resyncMs: number;
  /** Rebase when the newest source `generated` is older than this; 0 = off. */
  staleMs: number;
  /**
   * An event that no delta/snapshot mentioned for this long is expired: it is
   * removed from the published state and a complete rebase is attempted in the
   * same cycle to re-validate it against the venue. 0 = off.
   */
  eventTtlMs: number;
  /**
   * How often to check the tiny live version list for new snapshot chunks.
   * Delta chains do not always carry an event that was just added to a
   * snapshot chunk; this sync closes that gap without a full rebase. 0 = off.
   */
  snapshotSyncMs: number;
  /** Backoff after a failed full read. */
  retryMs: number;
  /** Maximum delta hops followed in one worker cycle. */
  maxDeltasPerCycle: number;
  /** Wall-clock budget for one worker cycle; keeps live snapshots fresh. */
  cycleBudgetMs: number;
  /** A single delta larger than this is refused and triggers a rebase. */
  maxDeltaBytes: number;
  /** Guard against unbounded live books; exceeding it triggers a rebase. */
  maxEvents: number;
  /** Long-poll timeout for one cursor request. */
  cursorTimeoutMs: number;
  /** Per-request timeout for the full snapshot chunks. */
  fullTimeoutMs: number;
  /** Hard budget for one full snapshot. */
  fullBudgetMs: number;
  maxChunks: number;
  /** Politeness gap inside the full snapshot reader. */
  gapMs: number;
  mergeMode: BetbyLiveCursorMergeMode;
}

const BETBY_VENUES: VenueKey[] = ['duel', 'riobet', 'roobet', 'bcgame', '500casino'];

function envStr(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const value = env[name];
  return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function envNum(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = env[name];
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envBool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const value = env[name];
  if (value === undefined || value.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function venueList(value: string): VenueKey[] {
  const known = new Set(BETBY_VENUES);
  return [...new Set(value.split(',').map((part) => part.trim()).filter(Boolean))]
    .filter((venue): venue is VenueKey => known.has(venue as VenueKey));
}

/**
 * Read the prototype flag and tuning. `BETBY_LIVE_CURSOR` is the only switch;
 * every other variable has a conservative default. Nothing is started here.
 */
export function readBetbyLiveCursorConfig(
  env: NodeJS.ProcessEnv = process.env,
): BetbyLiveCursorConfig {
  const rawVenues = envStr(env, 'BETBY_LIVE_CURSOR_VENUES', '');
  const configuredVenues = venueList(rawVenues);
  const mergeMode = envStr(env, 'BETBY_LIVE_CURSOR_MERGE', 'spec').toLowerCase() === 'market'
    ? 'market' : 'spec';

  return {
    enabled: envBool(env, 'BETBY_LIVE_CURSOR', false),
    // An explicitly configured allowlist with no known venues disables the
    // path rather than silently falling back to every BetBy venue.
    venues: rawVenues === '' ? [...BETBY_VENUES] : configuredVenues,
    resyncMs: Math.max(30_000, envNum(env, 'BETBY_LIVE_CURSOR_RESYNC_MS', 300_000)),
    staleMs: Math.max(0, envNum(env, 'BETBY_LIVE_CURSOR_STALE_MS', 120_000)),
    eventTtlMs: Math.max(0, Math.min(86_400_000,
      envNum(env, 'BETBY_LIVE_CURSOR_EVENT_TTL_MS', 60_000))),
    snapshotSyncMs: Math.max(0, Math.min(300_000,
      envNum(env, 'BETBY_LIVE_CURSOR_SNAPSHOT_SYNC_MS', 5_000))),
    retryMs: Math.max(0, envNum(env, 'BETBY_LIVE_CURSOR_RETRY_MS', 10_000)),
    maxDeltasPerCycle: Math.max(1, Math.min(100, envNum(env, 'BETBY_LIVE_CURSOR_MAX_DELTAS', 20))),
    cycleBudgetMs: Math.max(250, Math.min(30_000, envNum(env, 'BETBY_LIVE_CURSOR_CYCLE_MS', 1_500))),
    maxDeltaBytes: Math.max(256_000, envNum(env, 'BETBY_LIVE_CURSOR_MAX_DELTA_BYTES', 8_000_000)),
    maxEvents: Math.max(1_000, envNum(env, 'BETBY_LIVE_CURSOR_MAX_EVENTS', 50_000)),
    cursorTimeoutMs: Math.max(500, envNum(env, 'BETBY_LIVE_CURSOR_TIMEOUT_MS', 5_000)),
    fullTimeoutMs: Math.max(5_000, envNum(env, 'BETBY_LIVE_CURSOR_FULL_TIMEOUT_MS', 20_000)),
    fullBudgetMs: Math.max(10_000, envNum(env, 'BETBY_LIVE_CURSOR_FULL_BUDGET_MS', 60_000)),
    maxChunks: Math.max(1, envNum(env, 'BETBY_LIVE_CURSOR_MAX_CHUNKS', 40)),
    gapMs: Math.max(0, envNum(env, 'BETBY_LIVE_CURSOR_GAP_MS', 50)),
    mergeMode,
  };
}

// ---------------------------------------------------------------------------
// Small JSON helpers and state
// ---------------------------------------------------------------------------

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function cloneJson<T>(value: T): T {
  return structuredClone(value);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function versionOf(chunk: unknown): number | null {
  return numberOrNull(asObject(chunk)?.version);
}

function generatedOf(chunk: unknown): number | null {
  return numberOrNull(asObject(chunk)?.generated);
}

function lastChunkVersion(chunks: readonly unknown[]): number | null {
  for (let i = chunks.length - 1; i >= 0; i -= 1) {
    const version = versionOf(chunks[i]);
    if (version !== null) return version;
  }
  return null;
}

/** `top_events_versions` + `rest_events_versions` of the live version list. */
function snapshotVersionsOf(manifest: unknown): number[] {
  const root = asObject(manifest);
  if (!root) return [];
  const collect = (value: unknown): number[] =>
    Array.isArray(value)
      ? value.filter((entry): entry is number => numberOrNull(entry) !== null)
      : [];
  return [...new Set([
    ...collect(root.top_events_versions),
    ...collect(root.rest_events_versions),
  ])];
}

export interface BetbyLiveCursorApplyStats {
  eventsAdded: number;
  eventsUpdated: number;
  eventsDeleted: number;
  marketsDeleted: number;
  version: number | null;
  generatedAt: number | null;
}

interface StateMeta {
  receivedAt: number;
  versions?: number[];
  bytes?: number;
  latencyMs?: number;
  generated?: number | null;
}

/**
 * One complete live book. This is intentionally a live-only copy of the
 * merge semantics from `BetbyCursorState`; the shadow stays untouched and the
 * production path does not import the diagnostic module.
 */
export class BetbyLiveCursorState {
  readonly events = new Map<string, JsonObject>();
  /** Real BetBy `generated` of the chunk that last carried the event. */
  private readonly generatedByEvent = new Map<string, number>();
  /**
   * Local observation time of the last mention, including chunks whose BetBy
   * payload had no `generated`. Used only for TTL, never as a source stamp.
   */
  private readonly lastMentionedByEvent = new Map<string, number>();
  /** Events removed by the TTL rather than by a venue tombstone. */
  private readonly expiredEvents = new Map<string, number>();
  private readonly deletedEvents = new Map<string, number>();
  private readonly deletedMarkets = new Map<string, number>();
  /** Specifier-level tombstones: `${eventId}:${marketId}:${specifier}`. */
  private readonly deletedSpecifiers = new Map<string, number>();
  private sports: JsonObject = {};
  private categories: JsonObject = {};
  private tournaments: JsonObject = {};
  private sportSlugs: Record<string, string> = {};

  cursor: number | null = null;
  stateGeneratedAt: number | null = null;
  baselineVersions: number[] = [];
  appliedChunks = 0;
  appliedDeltas = 0;
  bytes = 0;

  constructor(
    readonly venue: VenueKey,
    readonly mergeMode: BetbyLiveCursorMergeMode = 'spec',
  ) {}

  /** Replace the complete state with a full snapshot. */
  reset(chunks: readonly unknown[], meta: StateMeta): void {
    this.events.clear();
    this.generatedByEvent.clear();
    this.lastMentionedByEvent.clear();
    // Keep the TTL tombstone memory across resets: an event that was aged out
    // and is absent from the fresh snapshot must stay classified as expired,
    // not as a brand-new gap, until the venue actually mentions it again.
    this.deletedEvents.clear();
    this.deletedMarkets.clear();
    this.sports = {};
    this.categories = {};
    this.tournaments = {};
    this.sportSlugs = {};
    this.cursor = lastChunkVersion(chunks);
    this.stateGeneratedAt = null;
    this.baselineVersions = [...(meta.versions ?? [])];
    this.appliedChunks = 0;
    this.appliedDeltas = 0;
    this.bytes = meta.bytes ?? 0;

    for (const chunk of chunks) {
      // Never invent a source timestamp: `generated` is the only value that
      // may become RawQuote.sourceUpdatedAt. `receivedAt` is only a local TTL
      // fallback for a chunk that did not carry one.
      const generated = generatedOf(chunk) ?? meta.generated ?? null;
      const mentionedAt = generated ?? meta.receivedAt;
      this.absorbMaps(chunk);
      const events = asObject(asObject(chunk)?.events);
      if (events) {
        for (const [id, event] of Object.entries(events)) {
          if (event === null) {
            this.deleteEvent(id, mentionedAt);
            continue;
          }
          const eventObject = asObject(event);
          if (!eventObject) continue;
          this.mergeEvent(id, eventObject, generated, mentionedAt, 'snapshot');
        }
      }
      this.appliedChunks += 1;
      this.stateGeneratedAt = Math.max(this.stateGeneratedAt ?? 0, mentionedAt);
    }
  }

  /** Merge one delta chunk and advance the cursor it advertises. */
  applyDelta(chunk: unknown, meta: StateMeta): BetbyLiveCursorApplyStats {
    const generated = generatedOf(chunk) ?? meta.generated ?? null;
    const mentionedAt = generated ?? meta.receivedAt;
    const version = versionOf(chunk);
    const events = asObject(asObject(chunk)?.events);
    const stats: BetbyLiveCursorApplyStats = {
      eventsAdded: 0,
      eventsUpdated: 0,
      eventsDeleted: 0,
      marketsDeleted: 0,
      version,
      generatedAt: generated,
    };

    this.absorbMaps(chunk);
    if (events) {
      for (const [id, event] of Object.entries(events)) {
        if (event === null) {
          if (this.deleteEvent(id, mentionedAt)) stats.eventsDeleted += 1;
          continue;
        }
        const eventObject = asObject(event);
        if (!eventObject) continue;
        const existed = this.events.has(id);
        const merged = this.mergeEvent(id, eventObject, generated, mentionedAt, this.mergeMode);
        stats.eventsUpdated += 1;
        stats.marketsDeleted += merged.marketsDeleted;
        if (!existed) stats.eventsAdded += 1;
      }
    }

    if (version !== null) this.cursor = version;
    this.appliedChunks += 1;
    this.appliedDeltas += 1;
    this.bytes += meta.bytes ?? 0;
    this.stateGeneratedAt = Math.max(this.stateGeneratedAt ?? 0, mentionedAt);
    return stats;
  }

  /**
   * Merge one snapshot chunk discovered through the version list, without
   * replacing the whole state or moving the delta cursor. The version list is
   * the only place a just-added event may appear before the delta chain
   * mentions it. An older snapshot never overwrites a newer delta.
   */
  applySnapshotChunk(chunk: unknown, meta: StateMeta): BetbyLiveCursorApplyStats {
    const generated = generatedOf(chunk) ?? meta.generated ?? null;
    const mentionedAt = generated ?? meta.receivedAt;
    const version = versionOf(chunk);
    const events = asObject(asObject(chunk)?.events);
    const stats: BetbyLiveCursorApplyStats = {
      eventsAdded: 0,
      eventsUpdated: 0,
      eventsDeleted: 0,
      marketsDeleted: 0,
      version,
      generatedAt: generated,
    };

    this.absorbMaps(chunk);
    if (events) {
      for (const [id, event] of Object.entries(events)) {
        if (event === null) {
          if (this.deleteEvent(id, mentionedAt)) stats.eventsDeleted += 1;
          continue;
        }
        const eventObject = asObject(event);
        if (!eventObject) continue;
        const existingGenerated = this.generatedByEvent.get(id);
        if (
          existingGenerated !== undefined
          && (generated === null || existingGenerated > generated)
        ) {
          continue;
        }
        const existed = this.events.has(id);
        const merged = this.mergeEvent(id, eventObject, generated, mentionedAt, 'snapshot');
        stats.eventsUpdated += 1;
        stats.marketsDeleted += merged.marketsDeleted;
        if (!existed) stats.eventsAdded += 1;
      }
    }

    this.appliedChunks += 1;
    this.bytes += meta.bytes ?? 0;
    this.stateGeneratedAt = Math.max(this.stateGeneratedAt ?? 0, mentionedAt);
    return stats;
  }

  eventCount(): number {
    return this.events.size;
  }

  rawMarketCount(): number {
    let count = 0;
    for (const event of this.events.values()) {
      count += Object.keys(asObject(event.markets) ?? {}).length;
    }
    return count;
  }

  deletedEventSet(): Set<string> {
    return new Set(this.deletedEvents.keys());
  }

  deletedMarketSet(): Set<string> {
    return new Set(this.deletedMarkets.keys());
  }

  deletedSpecifierSet(): Set<string> {
    return new Set(this.deletedSpecifiers.keys());
  }

  expiredEventSet(): Set<string> {
    return new Set(this.expiredEvents.keys());
  }

  generatedForEvent(id: string): number | undefined {
    return this.generatedByEvent.get(id);
  }

  /**
   * Remove events whose last mention (real `generated` when present) is older
   * than `ttlMs` at wall-clock `now`. Returns the number removed. The caller
   * must rebase in the same cycle so the venue can re-validate them; if the
   * rebase fails, the expired events stay unpublished instead of being
   * re-stamped as fresh.
   */
  expireEvents(now: number, ttlMs: number): number {
    if (ttlMs <= 0) return 0;
    let expired = 0;
    for (const id of this.events.keys()) {
      const basis = this.generatedByEvent.get(id) ?? this.lastMentionedByEvent.get(id);
      if (basis === undefined) continue;
      if (now - basis <= ttlMs) continue;
      this.events.delete(id);
      this.generatedByEvent.delete(id);
      this.lastMentionedByEvent.delete(id);
      this.remember(this.expiredEvents, id, now);
      expired += 1;
    }
    return expired;
  }

  /** Build a one-chunk capture the normal BetBy parser can consume. */
  toCapture(opts: {
    descriptions: unknown | null;
    brandId: string | null;
    lang: string | null;
  }): BetbyCapture {
    const synthetic: JsonObject = {
      version: this.cursor,
      generated: this.stateGeneratedAt,
      events: Object.fromEntries(this.events),
      sports: this.sports,
      categories: this.categories,
      tournaments: this.tournaments,
    };
    const capture = emptyCapture();
    capture.brandId = opts.brandId;
    capture.lang = opts.lang;
    capture.descriptions = opts.descriptions;
    capture.liveChunks.push(synthetic);
    // Authoritative per-event map: the synthetic chunk's single `generated`
    // is the newest one in the whole book and must not stamp quiet events.
    capture.generatedByEvent = {};
    for (const id of this.events.keys()) {
      const generated = this.generatedByEvent.get(id);
      if (generated !== undefined) capture.generatedByEvent[id] = generated;
    }
    capture.sportSlugs = { ...this.sportSlugs };
    capture.chunkCount = this.appliedChunks;
    capture.bytes = this.bytes;
    return capture;
  }

  toQuotes(opts: {
    descriptions: unknown | null;
    brandId: string | null;
    lang: string | null;
    sourceId: SourceId;
  }): RawQuote[] {
    return captureToQuotes(this.toCapture(opts), {
      sourceId: opts.sourceId,
      currency: 'USD',
      commissionRate: 0,
    });
  }

  private deleteEvent(id: string, mentionedAt: number): boolean {
    const had = this.events.delete(id);
    this.generatedByEvent.delete(id);
    this.lastMentionedByEvent.delete(id);
    this.expiredEvents.delete(id);
    if (had) this.remember(this.deletedEvents, id, mentionedAt);
    return had;
  }

  private mergeEvent(
    id: string,
    incoming: JsonObject,
    generated: number | null,
    mentionedAt: number,
    mode: BetbyLiveCursorMergeMode | 'snapshot',
  ): { marketsDeleted: number } {
    const existing = this.events.get(id);
    if (!existing) {
      this.events.set(id, cloneJson(incoming));
      if (generated !== null) this.generatedByEvent.set(id, generated);
      this.lastMentionedByEvent.set(id, mentionedAt);
      this.expiredEvents.delete(id);
      this.deletedEvents.delete(id);
      return { marketsDeleted: 0 };
    }

    let marketsDeleted = 0;
    const desc = asObject(incoming.desc);
    if (desc) {
      const oldDesc = asObject(existing.desc);
      existing.desc = oldDesc ? { ...oldDesc, ...cloneJson(desc) } : cloneJson(desc);
    }

    const incomingMarkets = asObject(incoming.markets);
    if (incomingMarkets) {
      const oldMarkets = asObject(existing.markets) ?? {};
      for (const [marketId, specs] of Object.entries(incomingMarkets)) {
        const marketKey = `${id}:${marketId}`;
        if (specs === null) {
          if (marketId in oldMarkets) {
            delete oldMarkets[marketId];
            this.remember(this.deletedMarkets, marketKey, mentionedAt);
            marketsDeleted += 1;
          }
          continue;
        }
        if (!asObject(specs)) continue;
        const oldSpecs = asObject(oldMarkets[marketId]);
        if (mode === 'snapshot' || mode === 'market' || !oldSpecs) {
          oldMarkets[marketId] = cloneJson(specs);
          for (const specifier of Object.keys(specs as JsonObject)) {
            this.deletedSpecifiers.delete(`${id}:${marketId}:${specifier}`);
          }
        } else {
          const target = { ...oldSpecs };
          for (const [specifier, outcomes] of Object.entries(specs as JsonObject)) {
            const specifierKey = `${id}:${marketId}:${specifier}`;
            if (outcomes === null) {
              delete target[specifier];
              this.remember(this.deletedSpecifiers, specifierKey, mentionedAt);
              continue;
            }
            if (!asObject(outcomes)) continue;
            target[specifier] = cloneJson(outcomes);
            this.deletedSpecifiers.delete(specifierKey);
          }
          oldMarkets[marketId] = target;
        }
        this.deletedMarkets.delete(marketKey);
      }
      existing.markets = oldMarkets;
    }

    for (const [key, value] of Object.entries(incoming)) {
      if (key === 'desc' || key === 'markets') continue;
      existing[key] = cloneJson(value);
    }

    if (generated !== null) {
      const previous = this.generatedByEvent.get(id) ?? 0;
      this.generatedByEvent.set(id, Math.max(previous, generated));
    }
    const previousMention = this.lastMentionedByEvent.get(id) ?? 0;
    this.lastMentionedByEvent.set(id, Math.max(previousMention, mentionedAt));
    this.expiredEvents.delete(id);
    this.deletedEvents.delete(id);
    return { marketsDeleted };
  }

  private absorbMaps(chunk: unknown): void {
    const root = asObject(chunk);
    if (!root) return;
    this.mergeMap('sports', root.sports);
    this.mergeMap('categories', root.categories);
    this.mergeMap('tournaments', root.tournaments);
  }

  private mergeMap(name: 'sports' | 'categories' | 'tournaments', value: unknown): void {
    const source = asObject(value);
    if (!source) return;
    const target = this[name];
    for (const [id, entry] of Object.entries(source)) {
      target[id] = cloneJson(entry);
      if (name !== 'sports') continue;
      const sport = asObject(entry);
      const slug = typeof sport?.slug === 'string'
        ? sport.slug
        : typeof sport?.name === 'string' ? sport.name : null;
      if (slug) this.sportSlugs[id] = slug;
    }
  }

  /** Keep tombstones bounded; oldest entries fall out first. */
  private remember(target: Map<string, number>, key: string, at: number): void {
    target.set(key, at);
    if (target.size > 10_000) {
      const oldest = target.keys().next().value;
      if (oldest !== undefined) target.delete(oldest);
    }
  }
}

// ---------------------------------------------------------------------------
// Cursor HTTP
// ---------------------------------------------------------------------------

interface CursorAnswer {
  ok: boolean;
  gone: boolean;
  timedOut: boolean;
  status: number;
  json: unknown | null;
  /** Digest of the raw body, used to distinguish a repeat from a new payload. */
  hash: string;
  bytes: number;
  latencyMs: number;
  receivedAt: number;
  error: string | null;
}

function headersFor(endpoint: BetbyEndpoint): Record<string, string> {
  return {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'en-US,en;q=0.9',
    origin: endpoint.pageOrigin,
    referer: `${endpoint.pageOrigin}/`,
    'user-agent': UA,
  };
}

function liveStreamBase(endpoint: BetbyEndpoint): string {
  return `${endpoint.apiOrigin.replace(/\/$/, '')}/api/v4/live/brand/${endpoint.brandId}/${endpoint.lang}`;
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface BetbyLiveCursorRuntime {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface BetbyLiveCursorSnapshot {
  quotes: RawQuote[];
  eventCount: number;
  eventIds: string[];
  generatedByEvent: Record<string, number>;
  rawMarketCount: number;
  deletedEvents: string[];
  deletedMarkets: string[];
  /** Specifier tombstones: `${eventId}:${marketId}:${specifier}`. */
  deletedSpecifiers: string[];
  /** Events intentionally aged out by the TTL, not venue tombstones. */
  expiredEvents: string[];
  stateGeneratedAt: number | null;
}

export type BetbyLiveCursorStatus =
  | 'baseline'
  | 'resync'
  | 'delta'
  | 'idle'
  | 'error';

export interface BetbyLiveCursorRead extends BetbyLiveCursorSnapshot {
  status: BetbyLiveCursorStatus;
  /**
   * True when `quotes` is a complete state and may be published. The previous
   * complete state stays publishable during a transient cursor/full read
   * failure; a first partial baseline is never publishable.
   */
  publish: boolean;
  /** The delta chain did not reach an idle heartbeat in this cycle. */
  behind: boolean;
  /** The state is older than `staleMs` or is waiting for a rebase. */
  stale: boolean;
  reason: string | null;
  notes: string[];
  cursor: number | null;
  baselineAt: number | null;
  stateAgeMs: number | null;
  /** Delta chunks applied in this cycle. */
  appliedThisCycle: number;
  /** Cumulative applied deltas. */
  appliedDeltas: number;
  baselines: number;
  resyncs: number;
  deletedEventsTotal: number;
  deletedMarketsTotal: number;
  /** Cumulative events expired by the TTL. */
  expiredEventsTotal: number;
  /** Events expired in this cycle. */
  expiredThisCycle: number;
  /** Snapshot chunks applied from the version list (new-event discovery). */
  snapshotSyncs: number;
  snapshotEventsAdded: number;
  /** Bytes downloaded by the snapshot sync (version list + chunks). */
  snapshotBytes: number;
  bytes: number;
  latencyMs: number;
}

interface ReadOptions {
  publish?: boolean;
  behind?: boolean;
  stale?: boolean;
  reason?: string | null;
  notes?: string[];
  bytes?: number;
  latencyMs?: number;
  appliedThisCycle?: number;
  expiredThisCycle?: number;
}

function emptySnapshot(): BetbyLiveCursorSnapshot {
  return {
    quotes: [],
    eventCount: 0,
    eventIds: [],
    generatedByEvent: {},
    rawMarketCount: 0,
    deletedEvents: [],
    deletedMarkets: [],
    deletedSpecifiers: [],
    expiredEvents: [],
    stateGeneratedAt: null,
  };
}

/**
 * One stateful live reader per worker. Construct it once and keep calling
 * `poll()`; the complete state lives in memory between calls.
 */
export class BetbyLiveCursorReader {
  private state: BetbyLiveCursorState | null = null;
  private baselineAt: number | null = null;
  private nextResyncAt = 0;
  private nextSnapshotSyncAt = 0;
  private nextAttemptAt = 0;
  private forceResync = false;
  private consecutiveErrors = 0;
  /** Snapshot versions already applied from the live version list. */
  private readonly fetchedSnapshotVersions = new Set<number>();
  /** Last cursor-answer version/body digest whose payload was applied once. */
  private lastAppliedAnswer: { version: number; hash: string } | null = null;
  private readonly knownVersions = new Set<number>();
  private baselines = 0;
  private resyncs = 0;
  private appliedDeltas = 0;
  private deletedEventsTotal = 0;
  private deletedMarketsTotal = 0;
  private expiredEventsTotal = 0;
  private snapshotSyncs = 0;
  private snapshotEventsAdded = 0;
  private snapshotBytes = 0;
  private lastReason: string | null = null;

  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly sourceId: SourceId;

  constructor(
    readonly endpoint: BetbyEndpoint,
    readonly config: BetbyLiveCursorConfig,
    private readonly descriptions: unknown | null,
    runtime: BetbyLiveCursorRuntime = {},
  ) {
    this.fetchImpl = runtime.fetchImpl ?? ((input, init) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL ? input.href : input.url;
      return fetchWithProxy(url, init, endpoint.venue);
    });
    this.sleep = runtime.sleep ?? sleepDefault;
    this.now = runtime.now ?? Date.now;
    this.sourceId = endpoint.venue as SourceId;
  }

  /** Current complete state as parser-shaped quotes. */
  snapshot(): BetbyLiveCursorSnapshot {
    const state = this.state;
    if (!state) return emptySnapshot();
    const quotes = state.toQuotes({
      descriptions: this.descriptions,
      brandId: this.endpoint.brandId,
      lang: this.endpoint.lang,
      sourceId: this.sourceId,
    }).filter((quote) => quote.metadata?.isLive === true);
    const generatedByEvent: Record<string, number> = {};
    const eventIds = [...state.events.keys()];
    for (const id of eventIds) {
      const generated = state.generatedForEvent(id);
      if (generated !== undefined) generatedByEvent[id] = generated;
    }
    return {
      quotes,
      eventCount: state.eventCount(),
      eventIds,
      generatedByEvent,
      rawMarketCount: state.rawMarketCount(),
      deletedEvents: [...state.deletedEventSet()],
      deletedMarkets: [...state.deletedMarketSet()],
      deletedSpecifiers: [...state.deletedSpecifierSet()],
      expiredEvents: [...state.expiredEventSet()],
      stateGeneratedAt: state.stateGeneratedAt,
    };
  }

  cursor(): number | null {
    return this.state?.cursor ?? null;
  }

  /**
   * Read-only diagnostic copy of one event's raw merged payload. Used by the
   * shadow to explain a missing quote (market/specifier present or empty);
   * never used by the live worker.
   */
  debugEvent(id: string): Record<string, unknown> | null {
    const event = this.state?.events.get(id);
    return event ? cloneJson(event) : null;
  }

  /**
   * Run one worker cycle: decide whether a rebase is due, otherwise follow the
   * cursor for a bounded number of deltas.
   */
  async poll(): Promise<BetbyLiveCursorRead> {
    let now = this.now();

    if (!this.state) {
      if (now < this.nextAttemptAt) {
        return this.readFromState('error', now, {
          publish: false,
          stale: true,
          reason: this.lastReason ?? 'baseline failed',
          notes: [`baseline retry in ${Math.max(0, this.nextAttemptAt - now)} ms`],
        });
      }
      return this.rebase(now, 'baseline');
    }

    /*
     * TTL first: an event the venue has not mentioned for too long must not be
     * republished as a fresh quote. We remove it, then immediately attempt a
     * complete rebase in the same poll so the venue can re-validate it. A
     * failed rebase leaves the expired events unpublished rather than
     * re-stamping them.
     */
    const expired = this.state.expireEvents(now, this.config.eventTtlMs);
    if (expired > 0) {
      this.expiredEventsTotal += expired;
      const message = `TTL expired ${expired} event(s) older than ${this.config.eventTtlMs} ms`;
      if (now < this.nextAttemptAt) {
        // A previous TTL/full read failed and its backoff is still active.
        // Keep the expired events unpublished instead of hammering the venue.
        return this.readFromState('error', now, {
          publish: true,
          behind: false,
          stale: true,
          reason: this.lastReason ?? 'rebase pending',
          notes: [`${message}; rebase retry in ${Math.max(0, this.nextAttemptAt - now)} ms`],
          expiredThisCycle: expired,
        });
      }
      const read = await this.rebase(now, 'ttl');
      read.expiredThisCycle = expired;
      read.notes = [message, ...read.notes];
      return read;
    }

    const stateAge = this.stateAge(now);
    const stale = this.config.staleMs > 0 && stateAge !== null && stateAge > this.config.staleMs;
    const due = this.forceResync || now >= this.nextResyncAt || stale;

    if (due) {
      if (now < this.nextAttemptAt && (this.forceResync || stale)) {
        return this.readFromState('error', now, {
          publish: true,
          behind: false,
          stale: true,
          reason: this.lastReason ?? 'rebase pending',
          notes: [`rebase retry in ${Math.max(0, this.nextAttemptAt - now)} ms`],
        });
      }
      if (now < this.nextAttemptAt) {
        // A periodic rebase failed recently; keep following the old, still
        // complete state until the retry window opens.
        return this.follow(now);
      }
      return this.rebase(now, this.forceResync ? 'forced' : stale ? 'stale' : 'interval');
    }

    /*
     * New events can appear in a fresh snapshot chunk before the delta chain
     * mentions them. Check the tiny version list on its own cadence and merge
     * only snapshot versions not seen yet; this is not a full rebase and does
     * not move the delta cursor.
     */
    await this.syncSnapshots(now);
    now = this.now();
    return this.follow(now);
  }

  /**
   * Apply newly published snapshot chunks from `/0`. Only chunks whose
   * version is not already known are downloaded; an older snapshot can never
   * overwrite a newer delta event (see `state.applySnapshotChunk`).
   */
  private async syncSnapshots(now: number): Promise<void> {
    const state = this.state;
    if (
      !state
      || this.config.snapshotSyncMs <= 0
      || now < this.nextSnapshotSyncAt
    ) {
      return;
    }
    this.nextSnapshotSyncAt = now + this.config.snapshotSyncMs;
    const timeoutMs = Math.max(
      250,
      Math.min(this.config.cursorTimeoutMs, this.config.cycleBudgetMs),
    );
    const manifest = await this.requestCursor(0, timeoutMs);
    this.snapshotBytes += manifest.bytes;
    if (!manifest.ok || manifest.json === null) return;

    const versions = snapshotVersionsOf(manifest.json).slice(0, this.config.maxChunks);
    for (const version of versions) {
      if (this.fetchedSnapshotVersions.has(version)) continue;
      const answer = await this.requestCursor(version, timeoutMs);
      this.snapshotBytes += answer.bytes;
      if (!answer.ok || answer.json === null) {
        // A gone snapshot cannot be re-read; the periodic rebase resolves it.
        if (answer.gone) this.rememberSnapshotVersion(version);
        continue;
      }
      const root = asObject(answer.json);
      if (!root) continue;
      const stats = state.applySnapshotChunk(root, {
        receivedAt: answer.receivedAt,
        bytes: answer.bytes,
        latencyMs: answer.latencyMs,
        generated: generatedOf(root),
      });
      this.snapshotSyncs += 1;
      this.snapshotEventsAdded += stats.eventsAdded;
      this.rememberSnapshotVersion(version);
    }
  }

  // -------------------------------------------------------------------------
  // Complete snapshot / rebase
  // -------------------------------------------------------------------------

  private async rebase(now: number, reason: string): Promise<BetbyLiveCursorRead> {
    const started = this.now();
    let result: Awaited<ReturnType<typeof fetchBetbyLiveHttp>>;
    try {
      result = await fetchBetbyLiveHttp(this.endpoint, {
        descriptions: this.descriptions ?? undefined,
        deltaHops: 0,
        gapMs: this.config.gapMs,
        budgetMs: this.config.fullBudgetMs,
        maxChunks: this.config.maxChunks,
        timeoutMs: this.config.fullTimeoutMs,
        fetchImpl: this.fetchImpl,
        sleep: this.sleep,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return this.failedRebase(now, reason, `full read threw: ${message}`, started);
    }

    const chunks = result.capture.liveChunks;
    if (result.networkFailure) {
      return this.failedRebase(
        now,
        reason,
        `network failure${result.notes.length ? `: ${result.notes.join('; ')}` : ''}`,
        started,
      );
    }
    if (result.partial) {
      return this.failedRebase(
        now,
        reason,
        `partial full read${result.notes.length ? `: ${result.notes.join('; ')}` : ''}`,
        started,
      );
    }
    if (chunks.length === 0) {
      return this.failedRebase(
        now,
        reason,
        `empty full read${result.notes.length ? `: ${result.notes.join('; ')}` : ''}`,
        started,
      );
    }

    const payloadBytes = chunks.reduce<number>(
      (sum, chunk) => sum + Buffer.byteLength(JSON.stringify(chunk), 'utf8'),
      0,
    );
    const candidate = new BetbyLiveCursorState(this.endpoint.venue, this.config.mergeMode);
    candidate.reset(chunks, {
      versions: result.versions,
      receivedAt: this.now(),
      bytes: payloadBytes,
    });
    if (candidate.cursor === null) {
      return this.failedRebase(now, reason, 'full snapshot has no cursor', started);
    }

    const wasBaseline = this.state === null;
    this.state = candidate;
    this.baselineAt = this.now();
    this.nextResyncAt = this.baselineAt + this.config.resyncMs;
    this.nextSnapshotSyncAt = this.config.snapshotSyncMs > 0
      ? this.baselineAt + this.config.snapshotSyncMs
      : 0;
    this.fetchedSnapshotVersions.clear();
    for (const version of result.versions) this.rememberSnapshotVersion(version);
    this.nextAttemptAt = 0;
    this.forceResync = false;
    this.consecutiveErrors = 0;
    this.lastAppliedAnswer = null;
    this.lastReason = null;
    if (wasBaseline) this.baselines += 1;
    else this.resyncs += 1;

    this.knownVersions.clear();
    for (const version of result.versions) this.rememberVersion(version);
    for (const chunk of chunks) {
      const version = versionOf(chunk);
      if (version !== null) this.rememberVersion(version);
    }

    const notes = [...result.notes];
    if (candidate.eventCount() > this.config.maxEvents) {
      notes.push(
        `state has ${candidate.eventCount()} events, above soft cap ${this.config.maxEvents}; keeping complete book`,
      );
    }
    const finishedAt = this.now();
    return this.readFromState(wasBaseline ? 'baseline' : 'resync', finishedAt, {
      publish: true,
      behind: false,
      stale: false,
      reason,
      notes,
      bytes: payloadBytes,
      latencyMs: finishedAt - started,
      appliedThisCycle: 0,
    });
  }

  private failedRebase(
    _now: number,
    reason: string,
    message: string,
    started: number,
  ): BetbyLiveCursorRead {
    this.consecutiveErrors += 1;
    this.nextAttemptAt = this.now() + this.config.retryMs;
    this.lastReason = message;
    // If we never had a complete state, or the state was explicitly marked
    // forced/stale, keep retrying the full read. A periodic rebase failure
    // leaves the old cursor usable until the backoff expires.
    if (this.state === null || reason === 'forced' || reason === 'stale' || reason === 'ttl') {
      this.forceResync = true;
    }
    const finishedAt = this.now();
    return this.readFromState('error', finishedAt, {
      publish: this.state !== null,
      behind: false,
      stale: this.state !== null,
      reason,
      notes: [`full read rejected: ${message}`],
      bytes: 0,
      latencyMs: finishedAt - started,
      appliedThisCycle: 0,
    });
  }

  // -------------------------------------------------------------------------
  // Cursor follow
  // -------------------------------------------------------------------------

  private async follow(startedAt: number): Promise<BetbyLiveCursorRead> {
    const state = this.state;
    if (!state || state.cursor === null) {
      this.forceResync = true;
      return this.readFromState('error', this.now(), {
        publish: state !== null,
        behind: false,
        stale: true,
        reason: 'state has no cursor',
        notes: ['state has no cursor; rebase required'],
      });
    }

    let applied = 0;
    let bytes = 0;
    let latencyMs = 0;
    let budgetExhausted = false;
    const notes: string[] = [];
    let lastVersion: number | null = state.cursor;

    for (let hop = 0; hop < this.config.maxDeltasPerCycle; hop += 1) {
      const remaining = this.config.cycleBudgetMs - (this.now() - startedAt);
      if (remaining <= 0) {
        budgetExhausted = true;
        notes.push(`cycle budget ${this.config.cycleBudgetMs} ms exhausted`);
        break;
      }
      const requested = state.cursor;
      if (requested === null) break;
      const answer = await this.requestCursor(
        requested,
        Math.max(250, Math.min(this.config.cursorTimeoutMs, remaining)),
      );
      bytes += answer.bytes;
      latencyMs += answer.latencyMs;

      if (answer.timedOut) {
        this.consecutiveErrors = 0;
        notes.push(`cursor ${requested} timed out after ${this.config.cursorTimeoutMs} ms`);
        return this.readFromState(applied > 0 ? 'delta' : 'idle', this.now(), {
          publish: true,
          behind: applied > 0,
          stale: this.isStateStale(this.now()),
          reason: null,
          notes,
          bytes,
          latencyMs,
          appliedThisCycle: applied,
        });
      }

      if (!answer.ok) {
        this.consecutiveErrors += 1;
        const gone = answer.gone;
        if (gone || this.consecutiveErrors >= 3) this.forceResync = true;
        if (gone) this.lastReason = `cursor ${requested} is gone (HTTP ${answer.status})`;
        else this.lastReason = `cursor ${requested}: ${answer.error ?? `HTTP ${answer.status}`}`;
        notes.push(this.lastReason);
        return this.readFromState('error', this.now(), {
          publish: true,
          behind: false,
          stale: true,
          reason: this.lastReason,
          notes,
          bytes,
          latencyMs,
          appliedThisCycle: applied,
        });
      }

      if (answer.bytes > this.config.maxDeltaBytes) {
        this.forceResync = true;
        this.lastReason = `delta ${answer.bytes} B exceeds ${this.config.maxDeltaBytes} B`;
        notes.push(this.lastReason);
        return this.readFromState('error', this.now(), {
          publish: true,
          behind: false,
          stale: true,
          reason: this.lastReason,
          notes,
          bytes,
          latencyMs,
          appliedThisCycle: applied,
        });
      }

      const root = asObject(answer.json);
      if (!root) {
        this.consecutiveErrors += 1;
        if (this.consecutiveErrors >= 3) this.forceResync = true;
        this.lastReason = `cursor ${requested} answer is not a JSON object`;
        notes.push(this.lastReason);
        return this.readFromState('error', this.now(), {
          publish: true,
          behind: false,
          stale: true,
          reason: this.lastReason,
          notes,
          bytes,
          latencyMs,
          appliedThisCycle: applied,
        });
      }

      const version = versionOf(root);
      if (version === null) {
        this.consecutiveErrors += 1;
        if (this.consecutiveErrors >= 3) this.forceResync = true;
        this.lastReason = `cursor ${requested} answer has no version`;
        notes.push(this.lastReason);
        return this.readFromState('error', this.now(), {
          publish: true,
          behind: false,
          stale: true,
          reason: this.lastReason,
          notes,
          bytes,
          latencyMs,
          appliedThisCycle: applied,
        });
      }

      if (version === requested) {
        /*
         * Normally this is the long-poll heartbeat: the server has nothing
         * beyond the cursor. A terminal chunk can however carry a payload
         * while advertising the same version. Apply such a payload once and
         * remember the answer; repeating it on the next request is then a
         * heartbeat, not a duplicate merge.
         */
        const answerEvents = asObject(root.events);
        const hasEvents = answerEvents !== null && Object.keys(answerEvents).length > 0;
        const alreadyApplied = this.lastAppliedAnswer?.version === version
          && this.lastAppliedAnswer.hash === answer.hash;
        if (hasEvents && !alreadyApplied) {
          const stats = state.applyDelta(root, {
            receivedAt: answer.receivedAt,
            bytes: answer.bytes,
            latencyMs: answer.latencyMs,
            generated: generatedOf(root),
          });
          this.appliedDeltas += 1;
          this.deletedEventsTotal += stats.eventsDeleted;
          this.deletedMarketsTotal += stats.marketsDeleted;
          this.lastAppliedAnswer = { version, hash: answer.hash };
          applied += 1;
          this.consecutiveErrors = 0;
          return this.readFromState('delta', this.now(), {
            publish: true,
            behind: false,
            stale: this.isStateStale(this.now()),
            reason: null,
            notes: [...notes, `terminal cursor answer ${version} applied without a version advance`],
            bytes,
            latencyMs,
            appliedThisCycle: applied,
          });
        }
        this.consecutiveErrors = 0;
        this.forceResync = false;
        return this.readFromState(applied > 0 ? 'delta' : 'idle', this.now(), {
          publish: true,
          behind: false,
          stale: this.isStateStale(this.now()),
          reason: null,
          notes,
          bytes,
          latencyMs,
          appliedThisCycle: applied,
        });
      }

      if (this.knownVersions.has(version)) {
        // A version we already applied cannot be merged again without
        // corrupting the state (duplicate prices / stale tombstones).
        this.forceResync = true;
        this.lastReason = `cursor chain rewound to known version ${version} (requested ${requested})`;
        notes.push(this.lastReason);
        return this.readFromState('error', this.now(), {
          publish: true,
          behind: false,
          stale: true,
          reason: this.lastReason,
          notes,
          bytes,
          latencyMs,
          appliedThisCycle: applied,
        });
      }

      const stats = state.applyDelta(root, {
        receivedAt: answer.receivedAt,
        bytes: answer.bytes,
        latencyMs: answer.latencyMs,
        generated: generatedOf(root),
      });
      this.appliedDeltas += 1;
      this.deletedEventsTotal += stats.eventsDeleted;
      this.deletedMarketsTotal += stats.marketsDeleted;
      this.rememberVersion(version);
      this.lastAppliedAnswer = { version, hash: answer.hash };
      lastVersion = version;
      applied += 1;
      this.consecutiveErrors = 0;

      if (state.eventCount() > this.config.maxEvents) {
        this.forceResync = true;
        notes.push(
          `state has ${state.eventCount()} events, above soft cap ${this.config.maxEvents}; rebase at next cycle`,
        );
        break;
      }
    }

    // The hop/cycle budget ran out before an idle heartbeat: the state is
    // complete at its current cursor, but it may not be at the head yet. Keep
    // it and continue next cycle; never replace it with a partial snapshot.
    const behind = budgetExhausted || applied >= this.config.maxDeltasPerCycle;
    if (behind) {
      notes.push(
        `followed ${applied} delta(s) and stopped at cursor ${lastVersion}; chain may still be ahead`,
      );
    }
    return this.readFromState(applied > 0 ? 'delta' : 'idle', this.now(), {
      publish: true,
      behind,
      stale: this.isStateStale(this.now()),
      reason: null,
      notes,
      bytes,
      latencyMs,
      appliedThisCycle: applied,
    });
  }

  private async requestCursor(requested: number, timeoutMs: number): Promise<CursorAnswer> {
    const started = this.now();
    const url = `${liveStreamBase(this.endpoint)}/${requested}`;
    try {
      const response = await this.fetchImpl(url, {
        headers: headersFor(this.endpoint),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const buffer = await response.arrayBuffer();
      const receivedAt = this.now();
      let json: unknown | null = null;
      if (buffer.byteLength > 0) {
        try {
          json = JSON.parse(new TextDecoder().decode(buffer)) as unknown;
        } catch {
          json = null;
        }
      }
      return {
        ok: response.ok,
        gone: response.status === 404 || response.status === 410,
        timedOut: false,
        status: response.status,
        json,
        hash: createHash('sha1').update(new Uint8Array(buffer)).digest('hex'),
        bytes: buffer.byteLength,
        latencyMs: receivedAt - started,
        receivedAt,
        error: response.ok ? null : `HTTP ${response.status}`,
      };
    } catch (error) {
      const receivedAt = this.now();
      const name = error instanceof Error ? error.name : '';
      return {
        ok: false,
        gone: false,
        timedOut: name === 'TimeoutError' || name === 'AbortError',
        status: 0,
        json: null,
        hash: '',
        bytes: 0,
        latencyMs: receivedAt - started,
        receivedAt,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // -------------------------------------------------------------------------
  // Snapshot / result helpers
  // -------------------------------------------------------------------------

  private stateAge(now: number): number | null {
    const generatedAt = this.state?.stateGeneratedAt;
    return generatedAt === null || generatedAt === undefined
      ? null
      : Math.max(0, now - generatedAt);
  }

  private isStateStale(now: number): boolean {
    if (this.config.staleMs <= 0) return false;
    const age = this.stateAge(now);
    return age !== null && age > this.config.staleMs;
  }

  private rememberVersion(version: number): void {
    this.knownVersions.add(version);
    if (this.knownVersions.size > 20_000) {
      const oldest = this.knownVersions.values().next().value;
      if (oldest !== undefined) this.knownVersions.delete(oldest);
    }
  }

  private rememberSnapshotVersion(version: number): void {
    this.fetchedSnapshotVersions.add(version);
    if (this.fetchedSnapshotVersions.size > 5_000) {
      const oldest = this.fetchedSnapshotVersions.values().next().value;
      if (oldest !== undefined) this.fetchedSnapshotVersions.delete(oldest);
    }
  }

  private readFromState(
    status: BetbyLiveCursorStatus,
    now: number,
    opts: ReadOptions = {},
  ): BetbyLiveCursorRead {
    const snapshot = this.snapshot();
    const stateAge = this.stateAge(now);
    const stale = opts.stale ?? this.isStateStale(now);
    return {
      ...snapshot,
      status,
      publish: opts.publish ?? snapshot.quotes.length > 0,
      behind: opts.behind ?? false,
      stale,
      reason: opts.reason ?? this.lastReason,
      notes: opts.notes ?? [],
      cursor: this.state?.cursor ?? null,
      baselineAt: this.baselineAt,
      stateAgeMs: stateAge,
      appliedThisCycle: opts.appliedThisCycle ?? 0,
      appliedDeltas: this.appliedDeltas,
      baselines: this.baselines,
      resyncs: this.resyncs,
      deletedEventsTotal: this.deletedEventsTotal,
      deletedMarketsTotal: this.deletedMarketsTotal,
      expiredEventsTotal: this.expiredEventsTotal,
      expiredThisCycle: opts.expiredThisCycle ?? 0,
      snapshotSyncs: this.snapshotSyncs,
      snapshotEventsAdded: this.snapshotEventsAdded,
      snapshotBytes: this.snapshotBytes,
      bytes: opts.bytes ?? 0,
      latencyMs: opts.latencyMs ?? 0,
    };
  }
}

/**
 * Build the stateful reader when the prototype flag targets this venue.
 * Returns null before any fetch/state/timer when the flag is off, so the
 * caller can keep the existing `fetchBetbyLiveHttp` path unchanged.
 */
export function createBetbyLiveCursorReader(
  endpoint: BetbyEndpoint | undefined,
  opts: {
    config?: BetbyLiveCursorConfig;
    descriptions: unknown | null;
    runtime?: BetbyLiveCursorRuntime;
    env?: NodeJS.ProcessEnv;
  },
): BetbyLiveCursorReader | null {
  if (!endpoint) return null;
  const config = opts.config ?? readBetbyLiveCursorConfig(opts.env);
  if (!config.enabled) return null;
  if (!config.venues.includes(endpoint.venue)) return null;
  return new BetbyLiveCursorReader(endpoint, config, opts.descriptions, opts.runtime);
}
