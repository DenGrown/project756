/**
 * BetBy cursor shadow (prematch or in-play).
 *
 * Purpose: measure whether a stateful `version -> next cursor` follower can
 * replace the current "download the version list, every chunk, then a few
 * delta hops" read for BetBy white-labels (Duel, Riobet, Roobet, BC.Game,
 * 500 Casino) without changing the public feed.
 *
 * This module is deliberately standalone:
 *
 *  - it is NOT imported by the production pipeline, registry, API or workers;
 *  - it only reads the same public JSON the sportsbook page reads;
 *  - it never publishes quotes, never writes live_snapshots, odds history or
 *    any production table;
 *  - with `BETBY_CURSOR_SHADOW` unset/false `startBetbyCursorShadow()` returns
 *    null before any timer, socket, file or database is created.
 *
 * The shadow keeps a full snapshot as its baseline, then follows the cursor
 * advertised by the newest chunk. Deltas are merged into an in-memory event
 * store with explicit rules observed on the live payloads:
 *
 *   events[id] === null       -> delete the event;
 *   event.desc                -> merge description fields;
 *   event.markets[id] === null-> delete that market;
 *   event.markets[id]         -> merge/replace market specs;
 *   event without markets     -> prices did not change, keep the old markets.
 *
 * Every comparison builds both sides through the same production parser
 * (`parsePrematch` + `captureToQuotes`) and reports events, quote/market keys,
 * prices, coverage and source-generated freshness. Divergence is logged with
 * capped samples; full JSONL/SQLite audit is opt-in and must point at a temp
 * path.
 *
 * Main decision later: wiring is one call to `startBetbyCursorShadow()` and
 * `handle.stop()` at shutdown. Until that call exists the flag has no effect
 * on the running product.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { RawQuote, SourceId } from '../domain/types.js';
import { config } from '../config.js';
import { log } from '../monitoring/logger.js';
import { sportEnabled } from '../normalization/sports.js';
import { fetchWithProxy } from '../sources/http.js';
import {
  emptyCapture,
  captureToQuotes,
  type BetbyCapture,
} from './betby-collect.js';
import { parsePrematch, type BetbyEvent } from './betby.js';
import {
  BETBY_ENDPOINTS,
  fetchBetbyBookHttp,
  fetchBetbyLiveHttp,
  type BetbyEndpoint,
} from './betby-http.js';
import type { VenueKey } from './venues.js';

export type BetbyCursorShadowKind = 'prematch' | 'live';
export type BetbyCursorMergeMode = 'spec' | 'market';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface BetbyCursorShadowConfig {
  enabled: boolean;
  venues: VenueKey[];
  kind: BetbyCursorShadowKind;
  /** How often a full read is compared with the cursor state. */
  compareMs: number;
  /** Full snapshot rebase interval; limits stale-market accumulation. */
  resyncMs: number;
  /** Extra delay after an empty cursor answer, to avoid a tight loop. */
  pollMs: number;
  /** Per-request timeout; cursor GET is a long poll. */
  timeoutMs: number;
  /** Hard budget for one full read. */
  readBudgetMs: number;
  maxChunks: number;
  /** Delta hops used by the comparison's full read (current prod default 3). */
  fullDeltaHops: number;
  /** Politeness gap inside the full reader. */
  gapMs: number;
  /** Reject a single delta larger than this and rebase instead. */
  maxDeltaBytes: number;
  /** Quote divergence above this percentage is logged as a warning. */
  divergencePct: number;
  mergeMode: BetbyCursorMergeMode;
  descriptionsTtlMs: number;
  /** Canonical sport scope used for both sides of the comparison. */
  sports: string[];
  /** Optional JSONL audit path (temp only). */
  outFile: string | null;
  /** Optional SQLite audit path (temp only). */
  dbFile: string | null;
  /** Run for a bounded time; 0 = until stop(). */
  durationMs: number;
}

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
  const known = new Set(Object.keys(BETBY_ENDPOINTS) as VenueKey[]);
  return [...new Set(value.split(',').map((part) => part.trim()).filter(Boolean))]
    .filter((venue): venue is VenueKey => known.has(venue as VenueKey));
}

/**
 * Read the flag and tuning from the environment. `BETBY_CURSOR_SHADOW` is the
 * only switch; everything else has a conservative default. Nothing is started
 * here.
 */
export function readBetbyCursorShadowConfig(
  env: NodeJS.ProcessEnv = process.env,
): BetbyCursorShadowConfig {
  const configuredVenues = venueList(
    envStr(env, 'BETBY_CURSOR_SHADOW_VENUES', 'duel,riobet'),
  );
  const sports = envStr(
    env,
    'BETBY_CURSOR_SHADOW_SPORTS',
    config.sports.enabled.join(','),
  ).split(',').map((value) => value.trim()).filter(Boolean);
  const kind = envStr(env, 'BETBY_CURSOR_SHADOW_KIND', 'prematch').toLowerCase() === 'live'
    ? 'live' : 'prematch';
  const mergeMode = envStr(env, 'BETBY_CURSOR_SHADOW_MERGE', 'spec').toLowerCase() === 'market'
    ? 'market' : 'spec';
  const outFile = envStr(env, 'BETBY_CURSOR_SHADOW_OUT', '');
  const dbFile = envStr(env, 'BETBY_CURSOR_SHADOW_DB', '');

  return {
    enabled: envBool(env, 'BETBY_CURSOR_SHADOW', false),
    venues: configuredVenues.length > 0 ? configuredVenues : ['duel', 'riobet'],
    kind,
    compareMs: Math.max(5_000, envNum(env, 'BETBY_CURSOR_SHADOW_COMPARE_MS', 60_000)),
    resyncMs: Math.max(60_000, envNum(env, 'BETBY_CURSOR_SHADOW_RESYNC_MS', 600_000)),
    pollMs: Math.max(0, envNum(env, 'BETBY_CURSOR_SHADOW_POLL_MS', 250)),
    timeoutMs: Math.max(5_000, envNum(env, 'BETBY_CURSOR_SHADOW_TIMEOUT_MS', 30_000)),
    readBudgetMs: Math.max(10_000, envNum(env, 'BETBY_CURSOR_SHADOW_READ_BUDGET_MS', 60_000)),
    maxChunks: Math.max(1, envNum(env, 'BETBY_CURSOR_SHADOW_MAX_CHUNKS', 40)),
    fullDeltaHops: Math.max(0, envNum(env, 'BETBY_CURSOR_SHADOW_FULL_DELTA_HOPS', 3)),
    gapMs: Math.max(0, envNum(env, 'BETBY_CURSOR_SHADOW_GAP_MS', 50)),
    maxDeltaBytes: Math.max(256_000, envNum(env, 'BETBY_CURSOR_SHADOW_MAX_DELTA_BYTES', 8_000_000)),
    divergencePct: Math.max(0, envNum(env, 'BETBY_CURSOR_SHADOW_DIVERGENCE_PCT', 0.5)),
    mergeMode,
    descriptionsTtlMs: Math.max(60_000, envNum(env, 'BETBY_CURSOR_SHADOW_DESCRIPTIONS_TTL_MS', 6 * 60 * 60_000)),
    sports,
    outFile: outFile ? resolve(outFile) : null,
    dbFile: dbFile ? resolve(dbFile) : null,
    durationMs: Math.max(0, envNum(env, 'BETBY_CURSOR_SHADOW_DURATION_MS', 0)),
  };
}

// ---------------------------------------------------------------------------
// Small JSON helpers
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

function versionListOf(manifest: unknown): number[] {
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

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function sleepWithSignal(ms: number, signal: AbortSignal, sleep = sleepDefault): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolvePromise();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

function nowIso(now: number): string {
  return new Date(now).toISOString();
}

function ageMs(now: number, generatedAt: number | null): number | null {
  if (generatedAt === null) return null;
  return Math.max(0, now - generatedAt);
}

function ageStats(values: readonly number[]): {
  n: number;
  minMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
} {
  if (values.length === 0) {
    return { n: 0, minMs: null, p50Ms: null, p95Ms: null, maxMs: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number): number =>
    sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return {
    n: sorted.length,
    minMs: sorted[0]!,
    p50Ms: at(0.5),
    p95Ms: at(0.95),
    maxMs: sorted[sorted.length - 1]!,
  };
}

function eventIdFromExternalId(externalEventId: string): string {
  const separator = externalEventId.lastIndexOf('_');
  return separator >= 0 ? externalEventId.slice(separator + 1) : externalEventId;
}

// ---------------------------------------------------------------------------
// Stateful cursor store
// ---------------------------------------------------------------------------

interface StateChunkMeta {
  receivedAt: number;
  bytes?: number;
  latencyMs?: number;
  /** Fallback generation time when a chunk has no `generated` field. */
  generated?: number | null;
}

interface ApplyStats {
  eventUpdates: number;
  eventsAdded: number;
  eventsDeleted: number;
  marketsDeleted: number;
  generatedAt: number | null;
  version: number | null;
}

/**
 * In-memory event store for one BetBy stream (prematch or live).
 *
 * It intentionally does not import or mutate any production store. The
 * synthetic capture produced by `toCapture()` is fed to the same
 * `captureToQuotes()` the normal adapter uses, so the comparison measures the
 * actual parser output rather than a second interpretation.
 */
export class BetbyCursorState {
  readonly events = new Map<string, JsonObject>();
  private readonly generatedByEvent = new Map<string, number>();
  private readonly deletedEvents = new Map<string, number>();
  private readonly deletedMarkets = new Map<string, number>();
  private sports: JsonObject = {};
  private categories: JsonObject = {};
  private tournaments: JsonObject = {};
  private sportSlugs: Record<string, string> = {};

  cursor: number | null = null;
  stateGeneratedAt: number | null = null;
  lastDeltaGeneratedAt: number | null = null;
  baselineVersions: number[] = [];
  appliedChunks = 0;
  appliedDeltas = 0;
  bytes = 0;
  lastDeltaBytes = 0;
  lastDeltaLatencyMs: number | null = null;
  lastAnswerVersion: number | null = null;
  lastHeartbeatAt: number | null = null;
  stalledAnswers = 0;

  constructor(
    readonly venue: VenueKey,
    readonly kind: BetbyCursorShadowKind,
    readonly mergeMode: BetbyCursorMergeMode = 'spec',
  ) {}

  /** Replace the whole state with a full snapshot. */
  reset(chunks: readonly unknown[], meta: StateChunkMeta & { versions?: number[] }): void {
    this.events.clear();
    this.generatedByEvent.clear();
    this.deletedEvents.clear();
    this.deletedMarkets.clear();
    this.sports = {};
    this.categories = {};
    this.tournaments = {};
    this.sportSlugs = {};
    this.cursor = lastChunkVersion(chunks);
    this.stateGeneratedAt = null;
    this.lastDeltaGeneratedAt = null;
    this.baselineVersions = [...(meta.versions ?? [])];
    this.appliedChunks = 0;
    this.appliedDeltas = 0;
    this.bytes = meta.bytes ?? 0;
    this.lastDeltaBytes = 0;
    this.lastDeltaLatencyMs = null;
    this.lastAnswerVersion = null;
    this.lastHeartbeatAt = null;
    this.stalledAnswers = 0;

    for (const chunk of chunks) {
      const generated = generatedOf(chunk) ?? meta.generated ?? meta.receivedAt;
      this.absorbMaps(chunk);
      const events = asObject(asObject(chunk)?.events);
      if (events) {
        for (const [id, event] of Object.entries(events)) {
          if (event === null) {
            this.deleteEvent(id, generated);
            continue;
          }
          const eventObject = asObject(event);
          if (!eventObject) continue;
          this.mergeEvent(id, eventObject, generated, 'snapshot');
        }
      }
      this.appliedChunks += 1;
      this.stateGeneratedAt = Math.max(this.stateGeneratedAt ?? 0, generated);
    }
  }

  /** Merge one delta chunk and advance the cursor it advertises. */
  applyDelta(chunk: unknown, meta: StateChunkMeta): ApplyStats {
    const generated = generatedOf(chunk) ?? meta.generated ?? meta.receivedAt;
    const version = versionOf(chunk);
    const events = asObject(asObject(chunk)?.events);
    const stats: ApplyStats = {
      eventUpdates: 0,
      eventsAdded: 0,
      eventsDeleted: 0,
      marketsDeleted: 0,
      generatedAt: generated,
      version,
    };

    this.absorbMaps(chunk);
    if (events) {
      for (const [id, event] of Object.entries(events)) {
        if (event === null) {
          if (this.deleteEvent(id, generated)) stats.eventsDeleted += 1;
          continue;
        }
        const eventObject = asObject(event);
        if (!eventObject) continue;
        const existing = this.events.get(id);
        this.mergeEvent(id, eventObject, generated, this.mergeMode);
        stats.eventUpdates += 1;
        if (!existing) stats.eventsAdded += 1;
      }
    }

    this.lastAnswerVersion = version;
    if (version !== null && version !== this.cursor) {
      this.cursor = version;
      this.stalledAnswers = 0;
    }
    this.appliedChunks += 1;
    this.appliedDeltas += 1;
    this.bytes += meta.bytes ?? 0;
    this.lastDeltaBytes = meta.bytes ?? 0;
    this.lastDeltaLatencyMs = meta.latencyMs ?? null;
    this.lastDeltaGeneratedAt = generated;
    this.stateGeneratedAt = Math.max(this.stateGeneratedAt ?? 0, generated);
    return stats;
  }

  eventKeys(): Set<string> {
    return new Set(this.events.keys());
  }

  generatedForEvent(id: string): number | undefined {
    return this.generatedByEvent.get(id);
  }

  deletedEventSet(): Set<string> {
    return new Set(this.deletedEvents.keys());
  }

  deletedMarketSet(): Set<string> {
    return new Set(this.deletedMarkets.keys());
  }

  /**
   * This diagnostic state does not track specifier tombstones; the production
   * reader's snapshot carries the real set. Kept for a uniform comparison API.
   */
  deletedSpecifierSet(): Set<string> {
    return new Set();
  }

  /**
   * This diagnostic state has no TTL of its own; the production reader's
   * snapshot carries the real expired set. Kept for a uniform comparison API.
   */
  expiredEventSet(): Set<string> {
    return new Set();
  }

  rawMarketCount(): number {
    let count = 0;
    for (const event of this.events.values()) {
      count += Object.keys(asObject(event.markets) ?? {}).length;
    }
    return count;
  }

  /** Build a one-chunk capture that the normal BetBy parser can consume. */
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
    if (this.kind === 'live') capture.liveChunks.push(synthetic);
    else capture.prematchChunks.push(synthetic);
    capture.sportSlugs = { ...this.sportSlugs };
    capture.chunkCount = this.appliedChunks;
    capture.bytes = this.bytes;
    return capture;
  }

  toQuotes(opts: {
    descriptions: unknown | null;
    brandId: string | null;
    lang: string | null;
  }): RawQuote[] {
    return captureToQuotes(this.toCapture(opts), {
      sourceId: this.venue as SourceId,
      currency: 'USD',
      commissionRate: 0,
    });
  }

  private deleteEvent(id: string, generated: number): boolean {
    const had = this.events.delete(id);
    this.generatedByEvent.delete(id);
    if (had) this.remember(this.deletedEvents, id, generated);
    return had;
  }

  private mergeEvent(
    id: string,
    incoming: JsonObject,
    generated: number,
    mode: BetbyCursorMergeMode | 'snapshot',
  ): void {
    const existing = this.events.get(id);
    if (!existing) {
      this.events.set(id, cloneJson(incoming));
      this.generatedByEvent.set(id, generated);
      this.deletedEvents.delete(id);
      return;
    }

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
            this.remember(this.deletedMarkets, marketKey, generated);
          }
          continue;
        }
        if (!asObject(specs)) continue;
        const oldSpecs = asObject(oldMarkets[marketId]);
        if (mode === 'snapshot' || mode === 'market' || !oldSpecs) {
          oldMarkets[marketId] = cloneJson(specs);
        } else {
          const target = { ...oldSpecs };
          for (const [specifier, outcomes] of Object.entries(specs as JsonObject)) {
            if (outcomes === null) {
              delete target[specifier];
              continue;
            }
            if (!asObject(outcomes)) continue;
            target[specifier] = cloneJson(outcomes);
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

    const previous = this.generatedByEvent.get(id) ?? 0;
    this.generatedByEvent.set(id, Math.max(previous, generated));
    this.deletedEvents.delete(id);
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

  /** Keep deletion tombstones bounded; oldest entries fall out first. */
  private remember(target: Map<string, number>, key: string, at: number): void {
    target.set(key, at);
    if (target.size > 10_000) {
      const oldest = target.keys().next().value;
      if (oldest !== undefined) target.delete(oldest);
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP reader
// ---------------------------------------------------------------------------

interface FetchMetrics {
  requests: number;
  bytes: number;
  sumLatencyMs: number;
  maxLatencyMs: number;
  errors: number;
  urls: string[];
}

function emptyMetrics(): FetchMetrics {
  return { requests: 0, bytes: 0, sumLatencyMs: 0, maxLatencyMs: 0, errors: 0, urls: [] };
}

interface RequestResult {
  status: number;
  ok: boolean;
  json: unknown | null;
  bytes: number;
  latencyMs: number;
  receivedAt: number;
  error: string | null;
}

interface Runtime {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface VenueContext {
  cfg: BetbyCursorShadowConfig;
  endpoint: BetbyEndpoint;
  signal: AbortSignal;
  runId: string;
  runtime: Runtime;
  sink: ShadowSink;
}

function baseFetch(ctx: VenueContext): typeof fetch {
  return ctx.runtime.fetchImpl ?? ((input, init) =>
    fetchWithProxy(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      init,
      ctx.endpoint.venue,
    ));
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

function streamBase(endpoint: BetbyEndpoint, kind: BetbyCursorShadowKind): string {
  return `${endpoint.apiOrigin.replace(/\/$/, '')}/api/v4/${kind}/brand/${endpoint.brandId}/${endpoint.lang}`;
}

function descriptionsUrl(endpoint: BetbyEndpoint): string {
  return `${endpoint.apiOrigin.replace(/\/$/, '')}/api/v3/descriptions/brand/${endpoint.brandId}/markets/${endpoint.lang}`;
}

function instrumentedFetch(ctx: VenueContext, metrics: FetchMetrics): typeof fetch {
  const delegate = baseFetch(ctx);
  const now = ctx.runtime.now ?? Date.now;
  return async (input, init) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL ? input.href : input.url;
    const started = now();
    try {
      const response = await delegate(input, init);
      const headersAt = now();
      let bytes = 0;
      try {
        const buffer = await response.clone().arrayBuffer();
        bytes = buffer.byteLength;
      } catch {
        // A body read failure must not break the production reader; the
        // request is still counted without a byte figure.
      }
      const finishedAt = now();
      metrics.requests += 1;
      metrics.bytes += bytes;
      metrics.sumLatencyMs += finishedAt - started;
      metrics.maxLatencyMs = Math.max(metrics.maxLatencyMs, finishedAt - started);
      if (metrics.urls.length < 50) {
        metrics.urls.push(url.replace(ctx.endpoint.apiOrigin, ''));
      }
      void headersAt;
      return response;
    } catch (error) {
      metrics.requests += 1;
      metrics.errors += 1;
      throw error;
    }
  };
}

function requestSignal(timeoutMs: number, external: AbortSignal): AbortSignal {
  // Node >= 20 combines the per-request timeout with the run's stop signal.
  // No manual timer to leak when a request finishes early.
  return AbortSignal.any([AbortSignal.timeout(timeoutMs), external]);
}

async function requestJson(
  ctx: VenueContext,
  url: string,
  opts: { timeoutMs?: number; retries?: number } = {},
): Promise<RequestResult> {
  const timeoutMs = opts.timeoutMs ?? ctx.cfg.timeoutMs;
  const attempts = (opts.retries ?? 1) + 1;
  const now = ctx.runtime.now ?? Date.now;
  const sleep = ctx.runtime.sleep ?? sleepDefault;
  let lastError: string | null = null;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const started = now();
    try {
      const response = await baseFetch(ctx)(url, {
        headers: headersFor(ctx.endpoint),
        signal: requestSignal(timeoutMs, ctx.signal),
      });
      const buffer = await response.arrayBuffer();
      const receivedAt = now();
      let json: unknown | null = null;
      if (buffer.byteLength > 0) {
        try {
          json = JSON.parse(new TextDecoder().decode(buffer)) as unknown;
        } catch {
          json = null;
        }
      }
      if ((response.status === 429 || response.status >= 500) && attempt + 1 < attempts) {
        lastError = `HTTP ${response.status}`;
        await sleep(500);
        continue;
      }
      return {
        status: response.status,
        ok: response.ok,
        json,
        bytes: buffer.byteLength,
        latencyMs: receivedAt - started,
        receivedAt,
        error: response.ok ? null : `HTTP ${response.status}`,
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (attempt + 1 < attempts && !ctx.signal.aborted) {
        await sleep(400);
        continue;
      }
      return {
        status: 0,
        ok: false,
        json: null,
        bytes: 0,
        latencyMs: now() - started,
        receivedAt: now(),
        error: lastError,
      };
    }
  }

  return {
    status: 0,
    ok: false,
    json: null,
    bytes: 0,
    latencyMs: 0,
    receivedAt: now(),
    error: lastError ?? 'request failed',
  };
}

// ---------------------------------------------------------------------------
// Snapshots and comparison
// ---------------------------------------------------------------------------

export interface QuoteEntry {
  price: number;
  /** BetBy external market key used by the adapter (`event: mw` / `:map:N`). */
  marketId: string;
  /** Raw BetBy market id from metadata; tombstones use `${eventId}:${rawId}`. */
  rawMarketId: string | null;
  /** BetBy specifier (`''` for the base market, `mapnr=N` for map winners). */
  specifier: string;
  eventId: string;
  ageMs: number;
}

export interface QuoteSnapshot {
  events: Set<string>;
  quotes: Map<string, QuoteEntry>;
  markets: Set<string>;
  generatedAt: number | null;
  generatedAgeMs: number | null;
  quoteAges: ReturnType<typeof ageStats>;
  rawMarketCount: number;
  deletedEvents: Set<string>;
  deletedMarkets: Set<string>;
  /** Specifier tombstones: `${eventId}:${marketId}:${specifier}`. */
  deletedSpecifiers: Set<string>;
  /** Events intentionally aged out by the cursor TTL, not venue tombstones. */
  expiredEvents: Set<string>;
}

export interface SnapshotSummary {
  events: number;
  quotes: number;
  markets: number;
  rawMarkets: number;
  generatedAt: number | null;
  generatedAgeMs: number | null;
  quoteAge: ReturnType<typeof ageStats>;
  deletedEvents: number;
  deletedMarkets: number;
  deletedSpecifiers: number;
  expiredEvents: number;
}

export interface PriceDiffSample {
  key: string;
  full: number;
  cursor: number;
  absDiff: number;
  relDiff: number;
  fullAgeMs: number;
  cursorAgeMs: number;
}

export interface BetbyCursorComparison {
  at: string;
  venue: VenueKey;
  kind: BetbyCursorShadowKind;
  mode: 'baseline-fidelity' | 'full-read';
  cursor: number | null;
  deltasApplied: number;
  full: SnapshotSummary;
  cursorState: SnapshotSummary;
  events: {
    common: number;
    missingInCursor: number;
    extraInCursor: number;
    fullDeleted: number;
    /** Removed by the cursor's own event TTL (intentional age-out). */
    ttlExpired: number;
    sampleMissing: string[];
    sampleExtra: string[];
  };
  markets: {
    common: number;
    missingInCursor: number;
    extraInCursor: number;
    sampleMissing: string[];
    sampleExtra: string[];
  };
  quotes: {
    common: number;
    missingInCursor: number;
    extraInCursor: number;
    fullDeleted: number;
    /** Removed by the cursor's own event TTL (intentional age-out). */
    ttlExpired: number;
    sampleMissing: string[];
    sampleExtra: string[];
  };
  prices: {
    common: number;
    changed: number;
    changedPct: number;
    p50AbsDiff: number | null;
    p95AbsDiff: number | null;
    maxAbsDiff: number | null;
    samples: PriceDiffSample[];
  };
  coverage: {
    eventsPct: number;
    marketsPct: number;
    quotesPct: number;
  };
  freshness: {
    fullGeneratedAgeMs: number | null;
    cursorGeneratedAgeMs: number | null;
    fullQuoteP50AgeMs: number | null;
    cursorQuoteP50AgeMs: number | null;
    fullQuoteP95AgeMs: number | null;
    cursorQuoteP95AgeMs: number | null;
    basis: string;
  };
  divergence: {
    isDivergence: boolean;
    quoteDiffPct: number;
    eventDiffPct: number;
    thresholdPct: number;
    reasons: string[];
  };
}

function summarize(snapshot: QuoteSnapshot): SnapshotSummary {
  return {
    events: snapshot.events.size,
    quotes: snapshot.quotes.size,
    markets: snapshot.markets.size,
    rawMarkets: snapshot.rawMarketCount,
    generatedAt: snapshot.generatedAt,
    generatedAgeMs: snapshot.generatedAgeMs,
    quoteAge: snapshot.quoteAges,
    deletedEvents: snapshot.deletedEvents.size,
    deletedMarkets: snapshot.deletedMarkets.size,
    deletedSpecifiers: snapshot.deletedSpecifiers.size,
    expiredEvents: snapshot.expiredEvents.size,
  };
}

/**
 * Build the quote-side snapshot from production-shaped `RawQuote`s.
 * `events` is the full parsed event-id set (not only quoted events), so
 * coverage includes events that have no match-winner market.
 */
export function snapshotFromQuotes(
  quotes: readonly RawQuote[],
  events: ReadonlySet<string>,
  generatedByEvent: ReadonlyMap<string, number>,
  now: number,
  extras: {
    rawMarketCount?: number;
    deletedEvents?: ReadonlySet<string>;
    deletedMarkets?: ReadonlySet<string>;
    deletedSpecifiers?: ReadonlySet<string>;
    expiredEvents?: ReadonlySet<string>;
    generatedAt?: number | null;
  } = {},
): QuoteSnapshot {
  const quoteMap = new Map<string, QuoteEntry>();
  const markets = new Set<string>();
  const ages: number[] = [];
  for (const quote of quotes) {
    const price = typeof quote.rawValue === 'number' ? quote.rawValue : Number(quote.rawValue);
    if (!Number.isFinite(price)) continue;
    const eventId = eventIdFromExternalId(quote.externalEventId);
    const generatedAt = generatedByEvent.get(eventId);
    const age = generatedAt === undefined ? 0 : Math.max(0, now - generatedAt);
    quoteMap.set(quote.externalOutcomeId, {
      price,
      marketId: quote.externalMarketId,
      rawMarketId: typeof quote.metadata?.betbyMarketId === 'string'
        ? quote.metadata.betbyMarketId
        : null,
      specifier: quote.metadata?.mapMarket === true
        ? `mapnr=${String(quote.metadata?.mapNumber ?? '')}`
        : '',
      eventId,
      ageMs: age,
    });
    markets.add(quote.externalMarketId);
    ages.push(age);
  }
  const generatedAt = extras.generatedAt
    ?? (generatedByEvent.size > 0 ? Math.max(...generatedByEvent.values()) : null);
  return {
    events: new Set(events),
    quotes: quoteMap,
    markets,
    generatedAt,
    generatedAgeMs: ageMs(now, generatedAt),
    quoteAges: ageStats(ages),
    rawMarketCount: extras.rawMarketCount ?? 0,
    deletedEvents: new Set(extras.deletedEvents ?? []),
    deletedMarkets: new Set(extras.deletedMarkets ?? []),
    deletedSpecifiers: new Set(extras.deletedSpecifiers ?? []),
    expiredEvents: new Set(extras.expiredEvents ?? []),
  };
}

function collectKeys<T>(left: ReadonlyMap<string, T>, right: ReadonlyMap<string, T>): string[] {
  return [...left.keys()].filter((key) => !right.has(key));
}

function collectSetKeys(left: ReadonlySet<string>, right: ReadonlySet<string>): string[] {
  return [...left].filter((key) => !right.has(key));
}

function sample(values: readonly string[], limit = 8): string[] {
  return values.slice(0, limit);
}

function percentage(common: number, union: number): number {
  return union === 0 ? 100 : Number(((common / union) * 100).toFixed(3));
}

/**
 * Compare the full read (ground truth for one moment) with the cursor state.
 *
 * Events/quotes that the cursor explicitly deleted are reported separately as
 * `fullDeleted` rather than as missing coverage: the current full reader
 * (`parsePrematch`) ignores `null` tombstones inside its delta hops, so it can
 * legitimately still show an event the venue has removed.
 */
export function compareSnapshots(
  full: QuoteSnapshot,
  cursor: QuoteSnapshot,
  opts: { divergencePct: number; venue: VenueKey; kind: BetbyCursorShadowKind; mode: BetbyCursorComparison['mode']; now: number; cursorVersion: number | null; deltasApplied: number },
): BetbyCursorComparison {
  const missingQuoteKeys = collectKeys(full.quotes, cursor.quotes);
  const extraQuoteKeys = collectKeys(cursor.quotes, full.quotes);
  const fullDeletedQuoteKeys = missingQuoteKeys.filter((key) => {
    const entry = full.quotes.get(key)!;
    return cursor.deletedEvents.has(entry.eventId)
      || (entry.rawMarketId !== null
        && cursor.deletedMarkets.has(`${entry.eventId}:${entry.rawMarketId}`))
      || (entry.rawMarketId !== null
        && cursor.deletedSpecifiers.has(
          `${entry.eventId}:${entry.rawMarketId}:${entry.specifier}`,
        ));
  });
  const ttlExpiredQuoteKeys = missingQuoteKeys.filter((key) => {
    if (fullDeletedQuoteKeys.includes(key)) return false;
    const entry = full.quotes.get(key)!;
    return cursor.expiredEvents.has(entry.eventId);
  });
  const ttlExpiredQuoteSet = new Set(ttlExpiredQuoteKeys);
  const trulyMissingQuotes = missingQuoteKeys.filter(
    (key) => !fullDeletedQuoteKeys.includes(key) && !ttlExpiredQuoteSet.has(key),
  );

  const missingEventKeys = collectSetKeys(full.events, cursor.events);
  const extraEventKeys = collectSetKeys(cursor.events, full.events);
  const fullDeletedEventKeys = missingEventKeys.filter((key) => cursor.deletedEvents.has(key));
  const ttlExpiredEventKeys = missingEventKeys.filter(
    (key) => !cursor.deletedEvents.has(key) && cursor.expiredEvents.has(key),
  );
  const ttlExpiredEventSet = new Set(ttlExpiredEventKeys);
  const trulyMissingEvents = missingEventKeys.filter(
    (key) => !cursor.deletedEvents.has(key) && !ttlExpiredEventSet.has(key),
  );

  const missingMarketKeys = collectSetKeys(full.markets, cursor.markets);
  const extraMarketKeys = collectSetKeys(cursor.markets, full.markets);

  const priceDiffs: PriceDiffSample[] = [];
  let commonQuotes = 0;
  for (const [key, fullEntry] of full.quotes) {
    const cursorEntry = cursor.quotes.get(key);
    if (!cursorEntry) continue;
    commonQuotes += 1;
    const absDiff = Math.abs(fullEntry.price - cursorEntry.price);
    if (absDiff <= 1e-9) continue;
    priceDiffs.push({
      key,
      full: fullEntry.price,
      cursor: cursorEntry.price,
      absDiff,
      relDiff: fullEntry.price === 0 ? 0 : absDiff / Math.abs(fullEntry.price),
      fullAgeMs: fullEntry.ageMs,
      cursorAgeMs: cursorEntry.ageMs,
    });
  }
  const absoluteDiffs = priceDiffs.map((entry) => entry.absDiff).sort((a, b) => a - b);
  const at = (q: number): number | null =>
    absoluteDiffs.length === 0
      ? null
      : absoluteDiffs[Math.min(absoluteDiffs.length - 1, Math.floor(q * absoluteDiffs.length))]!;

  const allQuoteKeys = new Set([...full.quotes.keys(), ...cursor.quotes.keys()]);
  const allEventKeys = new Set([...full.events, ...cursor.events]);
  const quoteDiffPct = percentage(
    trulyMissingQuotes.length + extraQuoteKeys.length,
    allQuoteKeys.size,
  );
  const eventDiffPct = percentage(
    trulyMissingEvents.length + extraEventKeys.length,
    allEventKeys.size,
  );
  const reasons: string[] = [];
  if (trulyMissingQuotes.length > 0) reasons.push(`${trulyMissingQuotes.length} quote(s) missing in cursor`);
  if (extraQuoteKeys.length > 0) reasons.push(`${extraQuoteKeys.length} quote(s) only in cursor`);
  if (trulyMissingEvents.length > 0) reasons.push(`${trulyMissingEvents.length} event(s) missing in cursor`);
  if (extraEventKeys.length > 0) reasons.push(`${extraEventKeys.length} event(s) only in cursor`);

  return {
    at: nowIso(opts.now),
    venue: opts.venue,
    kind: opts.kind,
    mode: opts.mode,
    cursor: opts.cursorVersion,
    deltasApplied: opts.deltasApplied,
    full: summarize(full),
    cursorState: summarize(cursor),
    events: {
      common: full.events.size - missingEventKeys.length,
      missingInCursor: trulyMissingEvents.length,
      extraInCursor: extraEventKeys.length,
      fullDeleted: fullDeletedEventKeys.length,
      ttlExpired: ttlExpiredEventKeys.length,
      sampleMissing: sample(trulyMissingEvents),
      sampleExtra: sample(extraEventKeys),
    },
    markets: {
      common: full.markets.size - missingMarketKeys.length,
      missingInCursor: missingMarketKeys.length,
      extraInCursor: extraMarketKeys.length,
      sampleMissing: sample(missingMarketKeys),
      sampleExtra: sample(extraMarketKeys),
    },
    quotes: {
      common: commonQuotes,
      missingInCursor: trulyMissingQuotes.length,
      extraInCursor: extraQuoteKeys.length,
      fullDeleted: fullDeletedQuoteKeys.length,
      ttlExpired: ttlExpiredQuoteKeys.length,
      sampleMissing: sample(trulyMissingQuotes),
      sampleExtra: sample(extraQuoteKeys),
    },
    prices: {
      common: commonQuotes,
      changed: priceDiffs.length,
      changedPct: commonQuotes === 0 ? 0 : Number(((priceDiffs.length / commonQuotes) * 100).toFixed(3)),
      p50AbsDiff: at(0.5),
      p95AbsDiff: at(0.95),
      maxAbsDiff: absoluteDiffs.length === 0 ? null : absoluteDiffs[absoluteDiffs.length - 1]!,
      samples: priceDiffs
        .sort((a, b) => b.absDiff - a.absDiff)
        .slice(0, 8),
    },
    coverage: {
      eventsPct: percentage(full.events.size - missingEventKeys.length, allEventKeys.size),
      marketsPct: percentage(full.markets.size - missingMarketKeys.length, new Set([...full.markets, ...cursor.markets]).size),
      quotesPct: percentage(commonQuotes, allQuoteKeys.size),
    },
    freshness: {
      fullGeneratedAgeMs: full.generatedAgeMs,
      cursorGeneratedAgeMs: cursor.generatedAgeMs,
      fullQuoteP50AgeMs: full.quoteAges.p50Ms,
      cursorQuoteP50AgeMs: cursor.quoteAges.p50Ms,
      fullQuoteP95AgeMs: full.quoteAges.p95Ms,
      cursorQuoteP95AgeMs: cursor.quoteAges.p95Ms,
      basis: 'quote age = age of the source chunk that last mentioned the event; a full snapshot re-stamps unchanged events, a cursor updates only changed ones',
    },
    divergence: {
      isDivergence: quoteDiffPct > opts.divergencePct || eventDiffPct > opts.divergencePct,
      quoteDiffPct,
      eventDiffPct,
      thresholdPct: opts.divergencePct,
      reasons,
    },
  };
}

// ---------------------------------------------------------------------------
// Full read, cursor follow and snapshots
// ---------------------------------------------------------------------------

interface DescriptionsCache {
  value: unknown | null;
  at: number;
  retryAt: number;
  bytes: number;
  latencyMs: number;
}

type BetbyBookResult = Awaited<ReturnType<typeof fetchBetbyBookHttp>>;

interface BookRead {
  result: BetbyBookResult;
  chunks: unknown[];
  metrics: FetchMetrics;
  capture: BetbyCapture;
}

interface BaselineRead {
  state: BetbyCursorState;
  capture: BetbyCapture;
  chunks: unknown[];
  result: BetbyBookResult;
  metrics: FetchMetrics;
  startedAt: number;
  finishedAt: number;
  descriptions: DescriptionsCache;
}

interface FullRead {
  capture: BetbyCapture;
  chunks: unknown[];
  result: BetbyBookResult;
  metrics: FetchMetrics;
  snapshot: QuoteSnapshot;
  startedAt: number;
  finishedAt: number;
}

function nowOf(ctx: VenueContext): number {
  return (ctx.runtime.now ?? Date.now)();
}

function quoteContext(ctx: VenueContext): {
  sourceId: SourceId;
  currency: string;
  commissionRate: number;
} {
  return {
    sourceId: ctx.endpoint.venue as SourceId,
    currency: 'USD',
    commissionRate: 0,
  };
}

function quoteInScope(ctx: VenueContext, quote: RawQuote): boolean {
  if (ctx.cfg.kind === 'live' && quote.metadata?.isLive !== true) return false;
  return sportEnabled(quote.metadata?.sport, ctx.cfg.sports);
}

function generatedByEventFromChunks(
  chunks: readonly unknown[],
  fallback: number,
): Map<string, number> {
  const generated = new Map<string, number>();
  for (const chunk of chunks) {
    const at = generatedOf(chunk) ?? fallback;
    const events = asObject(asObject(chunk)?.events);
    if (!events) continue;
    for (const [id, event] of Object.entries(events)) {
      if (event === null) continue;
      generated.set(id, Math.max(generated.get(id) ?? 0, at));
    }
  }
  return generated;
}

function maxGenerated(chunks: readonly unknown[]): number | null {
  let max: number | null = null;
  for (const chunk of chunks) {
    const generated = generatedOf(chunk);
    if (generated !== null) max = Math.max(max ?? 0, generated);
  }
  return max;
}

function rawMarketCount(events: readonly BetbyEvent[]): number {
  let count = 0;
  for (const event of events) count += Object.keys(event.markets).length;
  return count;
}

function fullSnapshotFromCapture(
  ctx: VenueContext,
  capture: BetbyCapture,
  chunks: readonly unknown[],
  now: number,
): QuoteSnapshot {
  const events = parsePrematch([...chunks]);
  const eventIds = new Set(events.map((event) => event.id));
  const generated = generatedByEventFromChunks(chunks, now);
  const quotes = captureToQuotes(capture, quoteContext(ctx))
    .filter((quote) => quoteInScope(ctx, quote));
  return snapshotFromQuotes(quotes, eventIds, generated, now, {
    rawMarketCount: rawMarketCount(events),
    generatedAt: maxGenerated(chunks),
  });
}

function cursorSnapshotFromState(
  ctx: VenueContext,
  state: BetbyCursorState,
  descriptions: unknown | null,
  now: number,
): QuoteSnapshot {
  const quotes = state
    .toQuotes({
      descriptions,
      brandId: ctx.endpoint.brandId,
      lang: ctx.endpoint.lang,
    })
    .filter((quote) => quoteInScope(ctx, quote));
  const generated = new Map<string, number>();
  for (const id of state.eventKeys()) {
    const at = state.generatedForEvent(id);
    if (at !== undefined) generated.set(id, at);
  }
  return snapshotFromQuotes(quotes, state.eventKeys(), generated, now, {
    rawMarketCount: state.rawMarketCount(),
    deletedEvents: state.deletedEventSet(),
    deletedMarkets: state.deletedMarketSet(),
    deletedSpecifiers: state.deletedSpecifierSet(),
    expiredEvents: state.expiredEventSet(),
    generatedAt: state.stateGeneratedAt,
  });
}

async function ensureDescriptions(
  ctx: VenueContext,
  cache: DescriptionsCache,
): Promise<DescriptionsCache> {
  const now = nowOf(ctx);
  if (cache.value !== null && now - cache.at < ctx.cfg.descriptionsTtlMs) return cache;
  if (cache.value === null && now < cache.retryAt) return cache;

  const result = await requestJson(ctx, descriptionsUrl(ctx.endpoint), {
    timeoutMs: ctx.cfg.timeoutMs,
    retries: 1,
  });
  if (result.ok && result.json !== null) {
    cache.value = result.json;
    cache.at = now;
    cache.retryAt = 0;
    cache.bytes = result.bytes;
    cache.latencyMs = result.latencyMs;
  } else {
    cache.retryAt = now + 60_000;
    log.warn('collector', 'betby cursor shadow: descriptions did not answer', {
      venue: ctx.endpoint.venue,
      status: result.status,
      error: result.error,
    });
  }
  return cache;
}

async function readBook(
  ctx: VenueContext,
  deltaHops: number,
  descriptions: unknown | null,
): Promise<BookRead> {
  const metrics = emptyMetrics();
  const fetchImpl = instrumentedFetch(ctx, metrics);
  const options = {
    fetchImpl,
    deltaHops,
    gapMs: ctx.cfg.gapMs,
    budgetMs: ctx.cfg.readBudgetMs,
    maxChunks: ctx.cfg.maxChunks,
    timeoutMs: ctx.cfg.timeoutMs,
    descriptions,
  };
  const result = ctx.cfg.kind === 'live'
    ? await fetchBetbyLiveHttp(ctx.endpoint, options)
    : await fetchBetbyBookHttp(ctx.endpoint, options);
  const chunks = ctx.cfg.kind === 'live'
    ? result.capture.liveChunks
    : result.capture.prematchChunks;
  return { result, chunks, metrics, capture: result.capture };
}

async function readBaseline(
  ctx: VenueContext,
  descriptionsCache: DescriptionsCache,
): Promise<{ ok: true; read: BaselineRead } | { ok: false; error: string }> {
  const startedAt = nowOf(ctx);
  const descriptions = await ensureDescriptions(ctx, descriptionsCache);
  const read = await readBook(ctx, 0, descriptions.value);
  const finishedAt = nowOf(ctx);

  if (read.result.networkFailure) {
    return {
      ok: false,
      error: `network failure${read.result.notes.length ? `: ${read.result.notes.join('; ')}` : ''}`,
    };
  }
  if (read.chunks.length === 0) {
    return {
      ok: false,
      error: `empty baseline${read.result.notes.length ? `: ${read.result.notes.join('; ')}` : ''}`,
    };
  }

  const state = new BetbyCursorState(ctx.endpoint.venue, ctx.cfg.kind, ctx.cfg.mergeMode);
  state.reset(read.chunks, {
    versions: read.result.versions,
    receivedAt: finishedAt,
    bytes: read.metrics.bytes,
  });
  if (state.cursor === null) {
    return { ok: false, error: 'baseline has no cursor to follow' };
  }

  return {
    ok: true,
    read: {
      state,
      capture: read.capture,
      chunks: read.chunks,
      result: read.result,
      metrics: read.metrics,
      startedAt,
      finishedAt,
      descriptions,
    },
  };
}

async function readFull(
  ctx: VenueContext,
  descriptionsCache: DescriptionsCache,
): Promise<FullRead> {
  const startedAt = nowOf(ctx);
  const descriptions = await ensureDescriptions(ctx, descriptionsCache);
  const read = await readBook(ctx, ctx.cfg.fullDeltaHops, descriptions.value);
  const finishedAt = nowOf(ctx);
  return {
    capture: read.capture,
    chunks: read.chunks,
    result: read.result,
    metrics: read.metrics,
    snapshot: fullSnapshotFromCapture(ctx, read.capture, read.chunks, finishedAt),
    startedAt,
    finishedAt,
  };
}

interface FollowResult {
  ok: boolean;
  changed: boolean;
  advanced: boolean;
  code: 'delta' | 'heartbeat' | 'error' | 'gone' | 'too-large';
  error?: string;
  bytes: number;
  latencyMs: number;
  eventCount: number;
  generatedAt: number | null;
  sourceLagMs: number | null;
  version: number | null;
  deletedEvents: number;
}

async function followCursor(ctx: VenueContext, state: BetbyCursorState): Promise<FollowResult> {
  if (state.cursor === null) {
    return {
      ok: false, changed: false, advanced: false, code: 'error', error: 'state has no cursor',
      bytes: 0, latencyMs: 0, eventCount: 0, generatedAt: null, sourceLagMs: null,
      version: null, deletedEvents: 0,
    };
  }
  const requested = state.cursor;
  const result = await requestJson(ctx, `${streamBase(ctx.endpoint, ctx.cfg.kind)}/${requested}`, {
    timeoutMs: ctx.cfg.timeoutMs,
    retries: 0,
  });
  if (!result.ok) {
    return {
      ok: false, changed: false, advanced: false,
      code: result.status === 404 || result.status === 410 ? 'gone' : 'error',
      error: result.error ?? `HTTP ${result.status}`,
      bytes: result.bytes, latencyMs: result.latencyMs, eventCount: 0,
      generatedAt: null, sourceLagMs: null, version: null, deletedEvents: 0,
    };
  }
  if (result.bytes > ctx.cfg.maxDeltaBytes) {
    return {
      ok: false, changed: false, advanced: false, code: 'too-large',
      error: `delta ${result.bytes} B exceeds ${ctx.cfg.maxDeltaBytes} B`,
      bytes: result.bytes, latencyMs: result.latencyMs, eventCount: 0,
      generatedAt: generatedOf(result.json), sourceLagMs: null,
      version: versionOf(result.json), deletedEvents: 0,
    };
  }

  const json = asObject(result.json);
  if (!json) {
    return {
      ok: false, changed: false, advanced: false, code: 'error', error: 'cursor answer is not JSON',
      bytes: result.bytes, latencyMs: result.latencyMs, eventCount: 0,
      generatedAt: null, sourceLagMs: null, version: null, deletedEvents: 0,
    };
  }

  const version = versionOf(json);
  const generated = generatedOf(json);
  const events = asObject(json.events);
  const eventCount = events ? Object.keys(events).length : 0;
  const advanced = version !== null && version !== requested;

  if (advanced || (eventCount > 0 && version !== state.lastAnswerVersion)) {
    const stats = state.applyDelta(json, {
      receivedAt: result.receivedAt,
      bytes: result.bytes,
      latencyMs: result.latencyMs,
      generated,
    });
    if (!advanced) {
      state.stalledAnswers += 1;
      if (state.stalledAnswers >= 3) {
        return {
          ok: false, changed: false, advanced: false, code: 'error',
          error: `cursor ${requested} did not advance after ${state.stalledAnswers} answers`,
          bytes: result.bytes, latencyMs: result.latencyMs, eventCount,
          generatedAt: generated, sourceLagMs: null, version,
          deletedEvents: stats.eventsDeleted,
        };
      }
    }
    return {
      ok: true,
      changed: true,
      advanced,
      code: 'delta',
      bytes: result.bytes,
      latencyMs: result.latencyMs,
      eventCount,
      generatedAt: generated,
      sourceLagMs: generated === null ? null : Math.max(0, result.receivedAt - generated),
      version,
      deletedEvents: stats.eventsDeleted,
    };
  }

  state.lastHeartbeatAt = result.receivedAt;
  return {
    ok: true,
    changed: false,
    advanced: false,
    code: 'heartbeat',
    bytes: result.bytes,
    latencyMs: result.latencyMs,
    eventCount,
    generatedAt: generated,
    sourceLagMs: generated === null ? null : Math.max(0, result.receivedAt - generated),
    version,
    deletedEvents: 0,
  };
}

// ---------------------------------------------------------------------------
// Sinks
// ---------------------------------------------------------------------------

interface ShadowSink {
  emit(event: string, data: Record<string, unknown>): void;
  finish(status: string): void;
}

class NullSink implements ShadowSink {
  emit(): void {}
  finish(): void {}
}

class JsonlSink implements ShadowSink {
  private readonly path: string;
  private failures = 0;

  constructor(path: string, private readonly runId: string) {
    this.path = resolve(path);
    mkdirSync(dirname(this.path), { recursive: true });
  }

  emit(event: string, data: Record<string, unknown>): void {
    try {
      appendFileSync(
        this.path,
        `${JSON.stringify({ ts: new Date().toISOString(), runId: this.runId, event, ...data })}\n`,
        'utf8',
      );
    } catch (error) {
      this.failures += 1;
      if (this.failures <= 3) {
        log.warn('collector', 'betby cursor shadow: JSONL write failed', {
          path: this.path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  finish(status: string): void {
    this.emit('stop', { status });
  }
}

class SqliteSink implements ShadowSink {
  private readonly db: DatabaseSync;
  private readonly insert: ReturnType<DatabaseSync['prepare']>;
  private finished = false;

  constructor(path: string, private readonly runId: string, startedAt: string, configJson: string) {
    const resolved = resolve(path);
    mkdirSync(dirname(resolved), { recursive: true });
    this.db = new DatabaseSync(resolved);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS betby_cursor_shadow_runs (
        run_id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT,
        config_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS betby_cursor_shadow_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        at TEXT NOT NULL,
        venue TEXT,
        kind TEXT,
        event TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS betby_cursor_shadow_events_run
        ON betby_cursor_shadow_events(run_id, id);
    `);
    this.db.prepare(
      'INSERT OR REPLACE INTO betby_cursor_shadow_runs (run_id, started_at, status, config_json) VALUES (?, ?, ?, ?)',
    ).run(this.runId, startedAt, 'running', configJson);
    this.insert = this.db.prepare(
      'INSERT INTO betby_cursor_shadow_events (run_id, at, venue, kind, event, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
    );
  }

  emit(event: string, data: Record<string, unknown>): void {
    try {
      const venue = typeof data.venue === 'string' ? data.venue : null;
      const kind = typeof data.kind === 'string' ? data.kind : null;
      this.insert.run(
        this.runId,
        new Date().toISOString(),
        venue,
        kind,
        event,
        JSON.stringify(data),
      );
    } catch (error) {
      log.warn('collector', 'betby cursor shadow: SQLite write failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  finish(status: string): void {
    if (this.finished) return;
    this.finished = true;
    try {
      this.db.prepare(
        'UPDATE betby_cursor_shadow_runs SET finished_at = ?, status = ? WHERE run_id = ?',
      ).run(new Date().toISOString(), status, this.runId);
    } catch {
      // Closing the audit DB must never mask the run result.
    }
    this.db.close();
  }
}

function createSink(
  cfg: BetbyCursorShadowConfig,
  runId: string,
  startedAt: string,
): ShadowSink {
  const sinks: ShadowSink[] = [];
  if (cfg.outFile) {
    try {
      sinks.push(new JsonlSink(cfg.outFile, runId));
    } catch (error) {
      log.warn('collector', 'betby cursor shadow: cannot open JSONL audit', {
        path: cfg.outFile,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (cfg.dbFile) {
    try {
      sinks.push(new SqliteSink(cfg.dbFile, runId, startedAt, JSON.stringify(cfg)));
    } catch (error) {
      log.warn('collector', 'betby cursor shadow: cannot open SQLite audit', {
        path: cfg.dbFile,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (sinks.length === 0) return new NullSink();
  return {
    emit: (event, data) => {
      for (const sink of sinks) sink.emit(event, data);
    },
    finish: (status) => {
      for (const sink of sinks) sink.finish(status);
    },
  };
}

// ---------------------------------------------------------------------------
// Run summary
// ---------------------------------------------------------------------------

export interface BaselineSummary {
  at: string;
  cursor: number | null;
  versions: number[];
  versionsAvailable: number;
  versionsRead: number;
  chunks: number;
  events: number;
  rawMarkets: number;
  bytes: number;
  requests: number;
  latencyMs: number;
  partial: boolean;
  notes: string[];
  descriptionsBytes: number;
}

export interface DeltaSummary {
  count: number;
  bytes: number;
  maxBytes: number;
  catchUps: number;
  catchUpBytes: number;
  lastVersion: number | null;
  lastGeneratedAt: number | null;
  /** Includes the first catch-up delta, so its tail is intentionally wide. */
  sourceLag: ReturnType<typeof ageStats>;
  /** The same metric without catch-up-sized deltas. */
  sourceLagSteady: ReturnType<typeof ageStats>;
  /** HTTP wait includes the server's long poll (one delta cadence, ~4-5 s). */
  requestLatency: ReturnType<typeof ageStats>;
}

export interface FullReadSummary {
  at: string;
  bytes: number;
  requests: number;
  latencyMs: number;
  partial: boolean;
  notes: string[];
}

export interface VenueSummary {
  venue: VenueKey;
  kind: BetbyCursorShadowKind;
  status: 'running' | 'ok' | 'degraded' | 'error';
  startedAt: string;
  finishedAt: string | null;
  baselines: number;
  resyncs: number;
  baseline: BaselineSummary | null;
  deltas: DeltaSummary;
  fullReads: FullReadSummary[];
  comparisons: BetbyCursorComparison[];
  comparisonCount: number;
  worstComparison: BetbyCursorComparison | null;
  errors: string[];
  final: {
    cursor: number | null;
    events: number;
    rawMarkets: number;
    stateGeneratedAt: number | null;
    stateAgeMs: number | null;
    appliedDeltas: number;
  } | null;
}

export interface BetbyCursorShadowSummary {
  enabled: boolean;
  runId: string | null;
  startedAt: string;
  finishedAt: string;
  config: BetbyCursorShadowConfig | null;
  venues: VenueSummary[];
}

function emptyDeltaSummary(): DeltaSummary {
  return {
    count: 0,
    bytes: 0,
    maxBytes: 0,
    catchUps: 0,
    catchUpBytes: 0,
    lastVersion: null,
    lastGeneratedAt: null,
    sourceLag: ageStats([]),
    sourceLagSteady: ageStats([]),
    requestLatency: ageStats([]),
  };
}

function pushSample(target: number[], value: number, max = 2_000): void {
  target.push(value);
  if (target.length > max) target.shift();
}

function rememberComparison(summary: VenueSummary, comparison: BetbyCursorComparison): void {
  summary.comparisonCount += 1;
  summary.comparisons.push(comparison);
  if (summary.comparisons.length > 20) summary.comparisons.shift();
  if (
    summary.worstComparison === null ||
    comparison.divergence.quoteDiffPct > summary.worstComparison.divergence.quoteDiffPct
  ) {
    summary.worstComparison = comparison;
  }
}

function rememberError(summary: VenueSummary, message: string): void {
  summary.errors.push(message);
  if (summary.errors.length > 20) summary.errors.shift();
}

function baselineSummary(read: BaselineRead): BaselineSummary {
  return {
    at: nowIso(read.finishedAt),
    cursor: read.state.cursor,
    versions: read.result.versions,
    versionsAvailable: read.result.versionsAvailable,
    versionsRead: read.result.versionsRead,
    chunks: read.chunks.length,
    events: read.state.events.size,
    rawMarkets: read.state.rawMarketCount(),
    bytes: read.metrics.bytes,
    requests: read.metrics.requests,
    latencyMs: read.finishedAt - read.startedAt,
    partial: read.result.partial,
    notes: read.result.notes,
    descriptionsBytes: read.descriptions.bytes,
  };
}

function logComparison(comparison: BetbyCursorComparison): void {
  const payload = {
    venue: comparison.venue,
    kind: comparison.kind,
    mode: comparison.mode,
    cursor: comparison.cursor,
    deltasApplied: comparison.deltasApplied,
    fullQuotes: comparison.full.quotes,
    cursorQuotes: comparison.cursorState.quotes,
    missingQuotes: comparison.quotes.missingInCursor,
    extraQuotes: comparison.quotes.extraInCursor,
    fullDeletedQuotes: comparison.quotes.fullDeleted,
    missingEvents: comparison.events.missingInCursor,
    extraEvents: comparison.events.extraInCursor,
    fullDeletedEvents: comparison.events.fullDeleted,
    priceChanged: comparison.prices.changed,
    quoteCoveragePct: comparison.coverage.quotesPct,
    eventCoveragePct: comparison.coverage.eventsPct,
    fullGeneratedAgeMs: comparison.freshness.fullGeneratedAgeMs,
    cursorGeneratedAgeMs: comparison.freshness.cursorGeneratedAgeMs,
    fullQuoteP50AgeMs: comparison.freshness.fullQuoteP50AgeMs,
    cursorQuoteP50AgeMs: comparison.freshness.cursorQuoteP50AgeMs,
    reasons: comparison.divergence.reasons,
    sampleMissing: comparison.quotes.sampleMissing,
    sampleExtra: comparison.quotes.sampleExtra,
    samplePrices: comparison.prices.samples.slice(0, 3),
  };
  if (comparison.divergence.isDivergence) {
    log.warn('collector', 'betby cursor shadow divergence', payload);
  } else {
    log.info('collector', 'betby cursor shadow comparison', payload);
  }
}

// ---------------------------------------------------------------------------
// Venue loop
// ---------------------------------------------------------------------------

async function runVenue(ctx: VenueContext): Promise<VenueSummary> {
  const startedAt = nowOf(ctx);
  const summary: VenueSummary = {
    venue: ctx.endpoint.venue,
    kind: ctx.cfg.kind,
    status: 'running',
    startedAt: nowIso(startedAt),
    finishedAt: null,
    baselines: 0,
    resyncs: 0,
    baseline: null,
    deltas: emptyDeltaSummary(),
    fullReads: [],
    comparisons: [],
    comparisonCount: 0,
    worstComparison: null,
    errors: [],
    final: null,
  };
  const descriptionsCache: DescriptionsCache = {
    value: null,
    at: 0,
    retryAt: 0,
    bytes: 0,
    latencyMs: 0,
  };
  const sourceLagSamples: number[] = [];
  const steadySourceLagSamples: number[] = [];
  const latencySamples: number[] = [];

  let state: BetbyCursorState | null = null;
  let nextResyncAt = 0;
  let nextCompareAt = 0;
  let consecutiveFollowErrors = 0;

  try {
    while (!ctx.signal.aborted) {
      if (state === null) {
        const baseline = await readBaseline(ctx, descriptionsCache);
        if (!baseline.ok) {
          rememberError(summary, `baseline: ${baseline.error}`);
          ctx.sink.emit('error', {
            venue: ctx.endpoint.venue,
            kind: ctx.cfg.kind,
            phase: 'baseline',
            error: baseline.error,
          });
          log.warn('collector', 'betby cursor shadow: baseline failed', {
            venue: ctx.endpoint.venue,
            error: baseline.error,
          });
          await sleepWithSignal(5_000, ctx.signal, ctx.runtime.sleep);
          continue;
        }

        const read = baseline.read;
        state = read.state;
        summary.baselines += 1;
        summary.baseline = baselineSummary(read);
        ctx.sink.emit('baseline', {
          venue: ctx.endpoint.venue,
          kind: ctx.cfg.kind,
          ...summary.baseline,
        });
        log.info('collector', 'betby cursor shadow: baseline', {
          venue: ctx.endpoint.venue,
          kind: ctx.cfg.kind,
          ...summary.baseline,
        });

        // Apples-to-apples fidelity check: both sides are built from the same
        // snapshot chunks. Any non-zero diff here is a shadow implementation
        // bug, not a freshness difference.
        const now = nowOf(ctx);
        const fullSnapshot = fullSnapshotFromCapture(ctx, read.capture, read.chunks, now);
        const cursorSnapshot = cursorSnapshotFromState(ctx, state, read.descriptions.value, now);
        const fidelity = compareSnapshots(fullSnapshot, cursorSnapshot, {
          divergencePct: ctx.cfg.divergencePct,
          venue: ctx.endpoint.venue,
          kind: ctx.cfg.kind,
          mode: 'baseline-fidelity',
          now,
          cursorVersion: state.cursor,
          deltasApplied: 0,
        });
        rememberComparison(summary, fidelity);
        ctx.sink.emit('comparison', {
          venue: ctx.endpoint.venue,
          kind: ctx.cfg.kind,
          comparison: fidelity,
        });
        logComparison(fidelity);

        nextCompareAt = now + ctx.cfg.compareMs;
        nextResyncAt = now + ctx.cfg.resyncMs;
        consecutiveFollowErrors = 0;
        continue;
      }

      const now = nowOf(ctx);
      if (now >= nextResyncAt) {
        summary.resyncs += 1;
        ctx.sink.emit('resync', {
          venue: ctx.endpoint.venue,
          kind: ctx.cfg.kind,
          reason: 'interval',
          cursor: state.cursor,
        });
        log.info('collector', 'betby cursor shadow: rebase', {
          venue: ctx.endpoint.venue,
          reason: 'interval',
          cursor: state.cursor,
          deltas: state.appliedDeltas,
        });
        state = null;
        continue;
      }

      if (now >= nextCompareAt) {
        let full: FullRead | null = null;
        try {
          full = await readFull(ctx, descriptionsCache);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          rememberError(summary, `full comparison: ${message}`);
          ctx.sink.emit('error', {
            venue: ctx.endpoint.venue,
            kind: ctx.cfg.kind,
            phase: 'full-comparison',
            error: message,
          });
          log.warn('collector', 'betby cursor shadow: full comparison failed', {
            venue: ctx.endpoint.venue,
            error: message,
          });
          nextCompareAt = nowOf(ctx) + Math.min(ctx.cfg.compareMs, 30_000);
        }
        if (full && full.result.partial) {
          // A partial full read is not ground truth: comparing it would report
          // hundreds of missing events that are merely a network failure.
          log.warn('collector', 'betby cursor shadow: full comparison read was partial; skipping', {
            venue: ctx.endpoint.venue,
            notes: full.result.notes,
          });
          ctx.sink.emit('error', {
            venue: ctx.endpoint.venue,
            kind: ctx.cfg.kind,
            phase: 'full-comparison-partial',
            notes: full.result.notes,
            bytes: full.metrics.bytes,
            requests: full.metrics.requests,
            latencyMs: full.finishedAt - full.startedAt,
          });
          summary.fullReads.push({
            at: nowIso(nowOf(ctx)),
            bytes: full.metrics.bytes,
            requests: full.metrics.requests,
            latencyMs: full.finishedAt - full.startedAt,
            partial: true,
            notes: full.result.notes,
          });
          if (summary.fullReads.length > 20) summary.fullReads.shift();
          nextCompareAt = nowOf(ctx) + Math.min(ctx.cfg.compareMs, 30_000);
          full = null;
        }
        if (full) {
          const compareNow = nowOf(ctx);
          const cursorSnapshot = cursorSnapshotFromState(ctx, state, full.capture.descriptions, compareNow);
          const comparison = compareSnapshots(full.snapshot, cursorSnapshot, {
            divergencePct: ctx.cfg.divergencePct,
            venue: ctx.endpoint.venue,
            kind: ctx.cfg.kind,
            mode: 'full-read',
            now: compareNow,
            cursorVersion: state.cursor,
            deltasApplied: state.appliedDeltas,
          });
          rememberComparison(summary, comparison);
          summary.fullReads.push({
            at: nowIso(compareNow),
            bytes: full.metrics.bytes,
            requests: full.metrics.requests,
            latencyMs: full.finishedAt - full.startedAt,
            partial: full.result.partial,
            notes: full.result.notes,
          });
          if (summary.fullReads.length > 20) summary.fullReads.shift();
          ctx.sink.emit('comparison', {
            venue: ctx.endpoint.venue,
            kind: ctx.cfg.kind,
            fullRead: {
              bytes: full.metrics.bytes,
              requests: full.metrics.requests,
              latencyMs: full.finishedAt - full.startedAt,
              partial: full.result.partial,
              notes: full.result.notes,
              deltaHops: ctx.cfg.fullDeltaHops,
            },
            comparison,
          });
          logComparison(comparison);
          nextCompareAt = compareNow + ctx.cfg.compareMs;
        }
      }

      const follow = await followCursor(ctx, state);
      if (!follow.ok) {
        if (ctx.signal.aborted) break;
        rememberError(summary, `cursor: ${follow.error ?? follow.code}`);
        ctx.sink.emit('error', {
          venue: ctx.endpoint.venue,
          kind: ctx.cfg.kind,
          phase: 'cursor',
          code: follow.code,
          error: follow.error,
          cursor: state.cursor,
        });
        log.warn('collector', 'betby cursor shadow: cursor follow failed', {
          venue: ctx.endpoint.venue,
          code: follow.code,
          error: follow.error,
          cursor: state.cursor,
        });
        consecutiveFollowErrors += 1;
        if (follow.code === 'too-large' || consecutiveFollowErrors >= 3) {
          state = null;
          summary.resyncs += 1;
        } else {
          await sleepWithSignal(1_000, ctx.signal, ctx.runtime.sleep);
        }
        continue;
      }

      consecutiveFollowErrors = 0;
      if (!follow.changed) {
        await sleepWithSignal(ctx.cfg.pollMs, ctx.signal, ctx.runtime.sleep);
        continue;
      }

      summary.deltas.count += 1;
      summary.deltas.bytes += follow.bytes;
      summary.deltas.maxBytes = Math.max(summary.deltas.maxBytes, follow.bytes);
      const isCatchUp = follow.bytes > 500_000
        || follow.eventCount > 100
        || (follow.sourceLagMs !== null && follow.sourceLagMs > 5_000);
      if (isCatchUp) {
        summary.deltas.catchUps += 1;
        summary.deltas.catchUpBytes += follow.bytes;
      }
      summary.deltas.lastVersion = follow.version;
      summary.deltas.lastGeneratedAt = follow.generatedAt;
      if (follow.sourceLagMs !== null) {
        pushSample(sourceLagSamples, follow.sourceLagMs);
        summary.deltas.sourceLag = ageStats(sourceLagSamples);
        if (!isCatchUp) {
          pushSample(steadySourceLagSamples, follow.sourceLagMs);
          summary.deltas.sourceLagSteady = ageStats(steadySourceLagSamples);
        }
      }
      pushSample(latencySamples, follow.latencyMs);
      summary.deltas.requestLatency = ageStats(latencySamples);
      ctx.sink.emit('delta', {
        venue: ctx.endpoint.venue,
        kind: ctx.cfg.kind,
        bytes: follow.bytes,
        latencyMs: follow.latencyMs,
        eventCount: follow.eventCount,
        deletedEvents: follow.deletedEvents,
        advanced: follow.advanced,
        version: follow.version,
        generatedAt: follow.generatedAt,
        sourceLagMs: follow.sourceLagMs,
      });
    }
    summary.status = 'ok';
  } catch (error) {
    if (ctx.signal.aborted) {
      summary.status = 'ok';
    } else {
      summary.status = 'error';
      const message = error instanceof Error ? error.stack ?? error.message : String(error);
      rememberError(summary, message);
      ctx.sink.emit('error', {
        venue: ctx.endpoint.venue,
        kind: ctx.cfg.kind,
        phase: 'venue-loop',
        error: message,
      });
      log.error('collector', 'betby cursor shadow: venue loop failed', {
        venue: ctx.endpoint.venue,
        error: message,
      });
    }
  } finally {
    summary.finishedAt = nowIso(nowOf(ctx));
    if (state) {
      summary.final = {
        cursor: state.cursor,
        events: state.events.size,
        rawMarkets: state.rawMarketCount(),
        stateGeneratedAt: state.stateGeneratedAt,
        stateAgeMs: ageMs(nowOf(ctx), state.stateGeneratedAt),
        appliedDeltas: state.appliedDeltas,
      };
    }
    summary.status = ctx.signal.aborted && summary.status === 'ok' ? 'ok' : summary.status;
    ctx.sink.emit('venue-stop', {
      venue: ctx.endpoint.venue,
      kind: ctx.cfg.kind,
      status: summary.status,
      baselines: summary.baselines,
      resyncs: summary.resyncs,
      deltas: summary.deltas.count,
      comparisons: summary.comparisonCount,
      errors: summary.errors.length,
    });
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Public start/run API
// ---------------------------------------------------------------------------

export interface BetbyCursorShadowOptions {
  env?: NodeJS.ProcessEnv;
  config?: BetbyCursorShadowConfig;
  runtime?: Runtime;
}

function disabledSummary(startedAt: string, finishedAt: string): BetbyCursorShadowSummary {
  return {
    enabled: false,
    runId: null,
    startedAt,
    finishedAt,
    config: null,
    venues: [],
  };
}

async function execute(
  cfg: BetbyCursorShadowConfig,
  runtime: Runtime,
  signal: AbortSignal,
  runId: string,
): Promise<BetbyCursorShadowSummary> {
  const startedAt = nowIso((runtime.now ?? Date.now)());
  const sink = createSink(cfg, runId, startedAt);
  sink.emit('start', { config: cfg });
  log.info('collector', 'betby cursor shadow started', {
    runId,
    venues: cfg.venues,
    kind: cfg.kind,
    compareMs: cfg.compareMs,
    resyncMs: cfg.resyncMs,
    mergeMode: cfg.mergeMode,
  });

  const venueSummaries = await Promise.all(
    cfg.venues.map((venue) => {
      const endpoint = BETBY_ENDPOINTS[venue];
      if (!endpoint) {
        return Promise.resolve<VenueSummary>({
          venue,
          kind: cfg.kind,
          status: 'error',
          startedAt,
          finishedAt: startedAt,
          baselines: 0,
          resyncs: 0,
          baseline: null,
          deltas: emptyDeltaSummary(),
          fullReads: [],
          comparisons: [],
          comparisonCount: 0,
          worstComparison: null,
          errors: [`no BetBy endpoint configured for ${venue}`],
          final: null,
        });
      }
      const ctx: VenueContext = { cfg, endpoint, signal, runId, runtime, sink };
      return runVenue(ctx);
    }),
  );

  const finishedAt = nowIso((runtime.now ?? Date.now)());
  const failed = venueSummaries.some((summary) => summary.status === 'error');
  const status = signal.aborted ? 'stopped' : failed ? 'degraded' : 'ok';
  sink.finish(status);
  log.info('collector', 'betby cursor shadow stopped', {
    runId,
    status,
    venues: venueSummaries.map((summary) => ({
      venue: summary.venue,
      status: summary.status,
      baselines: summary.baselines,
      deltas: summary.deltas.count,
      comparisons: summary.comparisonCount,
      errors: summary.errors.length,
    })),
  });

  return {
    enabled: true,
    runId,
    startedAt,
    finishedAt,
    config: cfg,
    venues: venueSummaries,
  };
}

/**
 * Start the shadow in the background. Returns null immediately when the flag
 * is off; no fetch, timer, file or database is created in that case.
 *
 * Intended integration (main later):
 *   const shadow = startBetbyCursorShadow();
 *   ...
 *   await shadow?.stop();
 */
export function startBetbyCursorShadow(
  options: BetbyCursorShadowOptions = {},
): {
  enabled: true;
  runId: string;
  done: Promise<BetbyCursorShadowSummary>;
  stop: () => Promise<BetbyCursorShadowSummary>;
} | null {
  const cfg = options.config ?? readBetbyCursorShadowConfig(options.env);
  if (!cfg.enabled) return null;
  const controller = new AbortController();
  const runId = randomUUID();
  const done = execute(cfg, options.runtime ?? {}, controller.signal, runId);
  return {
    enabled: true,
    runId,
    done,
    stop: async () => {
      controller.abort();
      return done;
    },
  };
}

/** Await a bounded (or externally stopped) shadow run; used by the smoke tool. */
export async function runBetbyCursorShadow(
  options: BetbyCursorShadowOptions = {},
): Promise<BetbyCursorShadowSummary> {
  const cfg = options.config ?? readBetbyCursorShadowConfig(options.env);
  const now = (options.runtime?.now ?? Date.now)();
  if (!cfg.enabled) return disabledSummary(nowIso(now), nowIso(now));
  const controller = new AbortController();
  const timer = cfg.durationMs > 0
    ? setTimeout(() => controller.abort(), cfg.durationMs)
    : null;
  const runId = randomUUID();
  try {
    return await execute(cfg, options.runtime ?? {}, controller.signal, runId);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Standalone CLI (npx tsx src/session/betby-cursor-shadow.ts)
// ---------------------------------------------------------------------------

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const cfg = readBetbyCursorShadowConfig();
  if (!cfg.enabled) {
    console.log('BETBY_CURSOR_SHADOW is off; nothing to do.');
    process.exit(0);
  }
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const timer = cfg.durationMs > 0
    ? setTimeout(() => controller.abort(), cfg.durationMs)
    : null;
  const runId = randomUUID();
  execute(cfg, {}, controller.signal, runId)
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      if (timer) clearTimeout(timer);
      process.exitCode = summary.venues.some((venue) => venue.status === 'error') ? 1 : 0;
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}

