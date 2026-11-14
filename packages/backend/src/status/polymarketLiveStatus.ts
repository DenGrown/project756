import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import {
  listCanonicalEventRefs,
  listCanonicalEvents,
} from './canonicalRegistry.js';
import {
  isCanonicalEventLive,
  isProviderSourcedStatus,
  type CanonicalEventKind,
  type CanonicalEventRecord,
  type CanonicalEventStatus,
} from './eventStatus.js';

/**
 * Phase 3 read path for Polymarket live gating.
 *
 * The Polymarket live worker is a separate process from the API that owns the
 * sports WebSocket, so it cannot ask Phase 2A's in-memory service for status.
 * Instead it reads the durable canonical registry through one shared view per
 * cache window. The registry is still written only by the Phase 2A service;
 * nothing here starts a sports socket or infers a status from the schedule.
 *
 * A status is trusted only when it has a provider source AND is fresh. An
 * unknown/stale/future/finished/canceled/postponed/paused event is never live.
 */

const POLYMARKET_PROVIDER = 'polymarket';
const DEFAULT_CACHE_MS = 5_000;
/**
 * The canonical registry is no longer small (9k+ events on a normal day). The
 * old hard limit of 5,000 left live running fixtures outside the view, so the
 * status gate could see only old scheduled rows and declare every live market
 * stale. Keep a generous bounded read; the row count is cheap compared with the
 * per-event refs already loaded below.
 */
export const CANONICAL_EVENT_VIEW_LIMIT = 50_000;

export interface CanonicalLiveStatusDecision {
  canonicalEventId: string | null;
  kind: CanonicalEventKind | null;
  /** Null unless both provider-sourced and fresh. */
  status: CanonicalEventStatus | null;
  statusSource: string | null;
  statusUpdatedAt: string | null;
  scheduledStartAt: string | null;
  providerSourced: boolean;
  fresh: boolean;
  live: boolean;
  /** Human-readable reason; API/worker logs use it verbatim. */
  reason: string;
}

export interface PolymarketLiveStatusView {
  builtAtMs: number;
  enabled: boolean;
  maxAgeMs: number;
  events: CanonicalEventRecord[];
  /** Polymarket gameId/event id -> canonical event. */
  byExternalId: Map<string, CanonicalEventRecord>;
  totalEvents: number;
  freshProviderStatusCount: number;
  latestStatusUpdateAt: string | null;
  dbError: string | null;
}

export interface PolymarketLiveStatusSnapshot {
  generatedAt: string;
  enabled: boolean;
  statusFresh: boolean;
  totalEvents: number;
  freshProviderStatusCount: number;
  liveMatchCount: number;
  latestStatusUpdateAt: string | null;
  maxAgeMs: number;
  dbError: string | null;
  reason: string;
}

export interface PolymarketLiveStatusGate {
  readonly enabled: boolean;
  resolve(
    gameId: string | null,
    externalEventId: string,
    now: Date,
  ): CanonicalLiveStatusDecision;
  snapshot(now: Date): PolymarketLiveStatusSnapshot;
}

export interface PolymarketLiveStatusReaderOptions {
  db?: DatabaseSync;
  /** EVENT_STATUS_ENABLED. When false this reader never reports a live status. */
  enabled?: boolean;
  maxAgeMs?: number;
  cacheMs?: number;
}

function normalizeId(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/**
 * True only for a parseable status timestamp whose age is within the window.
 * A timestamp in the future is treated as stale/unknown rather than trusted.
 */
export function isCanonicalStatusFresh(
  statusUpdatedAt: string | null | undefined,
  now: Date,
  maxAgeMs: number = config.eventStatus.maxAgeMs,
): boolean {
  if (!statusUpdatedAt) return false;
  const updatedMs = Date.parse(statusUpdatedAt);
  if (!Number.isFinite(updatedMs)) return false;
  const age = now.getTime() - updatedMs;
  return age >= 0 && age <= Math.max(0, maxAgeMs);
}

function latestStatusUpdateAt(events: readonly CanonicalEventRecord[]): string | null {
  let latest: string | null = null;
  for (const event of events) {
    if (!event.statusUpdatedAt) continue;
    if (latest === null || event.statusUpdatedAt > latest) latest = event.statusUpdatedAt;
  }
  return latest;
}

/**
 * One database read produces the whole status view. `resolve()` then becomes a
 * pure map lookup, so the adapter does not run one SQL query per Gamma event.
 */
export function buildPolymarketLiveStatusView(
  now: Date,
  db: DatabaseSync = getDb(),
  options: { enabled?: boolean; maxAgeMs?: number } = {},
): PolymarketLiveStatusView {
  const enabled = options.enabled ?? config.eventStatus.enabled;
  const maxAgeMs = options.maxAgeMs ?? config.eventStatus.maxAgeMs;
  const events = listCanonicalEvents(db, CANONICAL_EVENT_VIEW_LIMIT);
  const refs = listCanonicalEventRefs(db);
  const eventById = new Map(events.map((event) => [event.id, event]));
  const byExternalId = new Map<string, CanonicalEventRecord>();
  const eventLevelKeys = new Set<string>();

  for (const ref of refs) {
    if (ref.provider.trim().toLowerCase() !== POLYMARKET_PROVIDER) continue;
    const event = eventById.get(ref.canonicalEventId);
    if (!event) continue;
    const key = ref.externalEventId.trim();
    if (!key) continue;

    const eventLevel = ref.externalMarketId === null || ref.externalMarketId === '';
    if (eventLevel) {
      byExternalId.set(key, event);
      eventLevelKeys.add(key);
    } else if (!eventLevelKeys.has(key) && !byExternalId.has(key)) {
      // Market-level refs are a fallback only; the event-level gameId ref is
      // the authoritative join key when both exist.
      byExternalId.set(key, event);
    }
  }

  let freshProviderStatusCount = 0;
  for (const event of events) {
    if (!isProviderSourcedStatus(event.statusSource)) continue;
    if (isCanonicalStatusFresh(event.statusUpdatedAt, now, maxAgeMs)) {
      freshProviderStatusCount += 1;
    }
  }

  return {
    builtAtMs: now.getTime(),
    enabled,
    maxAgeMs,
    events,
    byExternalId,
    totalEvents: events.length,
    freshProviderStatusCount,
    latestStatusUpdateAt: latestStatusUpdateAt(events),
    dbError: null,
  };
}

function findEvent(
  view: PolymarketLiveStatusView,
  gameId: string | null,
  externalEventId: string,
): CanonicalEventRecord | null {
  for (const key of [normalizeId(gameId), normalizeId(externalEventId)]) {
    if (!key) continue;
    const event = view.byExternalId.get(key);
    if (event) return event;
  }
  return null;
}

/**
 * Pure decision from a loaded view. Deliberately returns `status: null` when
 * the row is not provider-sourced or not fresh: callers cannot accidentally
 * treat a schedule or a stale row as a live status.
 */
function emptyDecision(reason: string): CanonicalLiveStatusDecision {
  return {
    canonicalEventId: null,
    kind: null,
    status: null,
    statusSource: null,
    statusUpdatedAt: null,
    scheduledStartAt: null,
    providerSourced: false,
    fresh: false,
    live: false,
    reason,
  };
}

function decisionForEvent(
  view: PolymarketLiveStatusView,
  event: CanonicalEventRecord,
  now: Date,
): CanonicalLiveStatusDecision {
  const providerSourced = isProviderSourcedStatus(event.statusSource);
  const fresh = isCanonicalStatusFresh(event.statusUpdatedAt, now, view.maxAgeMs);
  const trustedStatus = providerSourced && fresh ? event.status : null;
  const base = {
    canonicalEventId: event.id,
    kind: event.kind,
    status: trustedStatus,
    statusSource: event.statusSource,
    statusUpdatedAt: event.statusUpdatedAt,
    scheduledStartAt: event.scheduledStartAt,
    providerSourced,
    fresh,
  };

  if (view.dbError) {
    return { ...base, live: false, reason: `Canonical event registry is unavailable: ${view.dbError}.` };
  }
  if (!view.enabled) {
    return {
      ...base,
      live: false,
      reason: 'Event status registry is disabled (EVENT_STATUS_ENABLED=false); live gating has no provider status.',
    };
  }
  if (event.kind !== 'match') {
    return {
      ...base,
      live: false,
      reason: `Canonical event kind is ${event.kind}, not match.`,
    };
  }
  if (!providerSourced) {
    return {
      ...base,
      live: false,
      reason: `Status source (${event.statusSource ?? 'none'}) is not a provider observation.`,
    };
  }
  if (!fresh) {
    return {
      ...base,
      live: false,
      reason: `Provider status is stale or has no observation time (last update ${event.statusUpdatedAt ?? 'none'}).`,
    };
  }
  if (event.status !== 'running') {
    return {
      ...base,
      live: false,
      reason: `Canonical status is ${event.status}, not running.`,
    };
  }
  if (event.scheduledStartAt) {
    const startMs = Date.parse(event.scheduledStartAt);
    if (Number.isFinite(startMs) && startMs > now.getTime()) {
      return {
        ...base,
        live: false,
        reason: `Provider marks the event running, but its scheduled start ${event.scheduledStartAt} is still in the future.`,
      };
    }
  }
  if (!isCanonicalEventLive(event, now)) {
    return {
      ...base,
      live: false,
      reason: 'Canonical event does not satisfy the live predicate.',
    };
  }

  return {
    ...base,
    live: true,
    reason: `Provider ${event.statusSource} reports the match as running.`,
  };
}

export function resolveCanonicalLiveStatus(
  view: PolymarketLiveStatusView,
  input: { gameId: string | null; externalEventId: string; now: Date },
): CanonicalLiveStatusDecision {
  if (!view.enabled) {
    return emptyDecision(
      'Event status registry is disabled (EVENT_STATUS_ENABLED=false); live gating has no provider status.',
    );
  }
  if (view.dbError) {
    return emptyDecision(`Canonical event registry is unavailable: ${view.dbError}.`);
  }

  const event = findEvent(view, input.gameId, input.externalEventId);
  if (!event) {
    return emptyDecision(
      `No canonical Polymarket event/ref for gameId=${input.gameId ?? 'null'} eventId=${input.externalEventId}.`,
    );
  }
  return decisionForEvent(view, event, input.now);
}

export function summarizePolymarketLiveStatus(
  view: PolymarketLiveStatusView,
  now: Date,
): PolymarketLiveStatusSnapshot {
  let liveMatchCount = 0;
  for (const event of view.events) {
    if (decisionForEvent(view, event, now).live) liveMatchCount += 1;
  }
  const statusFresh = view.freshProviderStatusCount > 0;
  let reason: string;
  if (!view.enabled) {
    reason = 'Event status registry is disabled (EVENT_STATUS_ENABLED=false); live gating cannot report live markets.';
  } else if (view.dbError) {
    reason = `Canonical event registry is unavailable: ${view.dbError}.`;
  } else if (view.totalEvents === 0) {
    reason = 'Canonical event registry is empty; no provider-backed live match is available.';
  } else if (!statusFresh) {
    reason = 'No fresh provider status is available; stale or schedule-only rows are not live.';
  } else if (liveMatchCount === 0) {
    reason = 'No canonical match event has a fresh provider status of running.';
  } else {
    reason = `${liveMatchCount} canonical match event(s) have a fresh provider status of running.`;
  }
  return {
    generatedAt: now.toISOString(),
    enabled: view.enabled,
    statusFresh,
    totalEvents: view.totalEvents,
    freshProviderStatusCount: view.freshProviderStatusCount,
    liveMatchCount,
    latestStatusUpdateAt: view.latestStatusUpdateAt,
    maxAgeMs: view.maxAgeMs,
    dbError: view.dbError,
    reason,
  };
}

function failedView(
  now: Date,
  enabled: boolean,
  maxAgeMs: number,
  error: unknown,
): PolymarketLiveStatusView {
  return {
    builtAtMs: now.getTime(),
    enabled,
    maxAgeMs,
    events: [],
    byExternalId: new Map(),
    totalEvents: 0,
    freshProviderStatusCount: 0,
    latestStatusUpdateAt: null,
    dbError: error instanceof Error ? error.message : 'unknown database error',
  };
}

/**
 * Process-local reader used by the Polymarket live worker and its adapter. It
 * owns exactly one SQLite connection (the shared `getDb()` singleton by
 * default) and one cached status view; it never opens a sports WebSocket.
 */
export class PolymarketLiveStatusReader implements PolymarketLiveStatusGate {
  readonly enabled: boolean;
  /** Injected connections are for tests; production opens a fresh read-only handle. */
  private readonly db: DatabaseSync | null;
  private readonly maxAgeMs: number;
  private readonly cacheMs: number;
  private cache: PolymarketLiveStatusView | null = null;

  constructor(options: PolymarketLiveStatusReaderOptions = {}) {
    this.db = options.db ?? null;
    this.enabled = options.enabled ?? config.eventStatus.enabled;
    this.maxAgeMs = Math.max(0, options.maxAgeMs ?? config.eventStatus.maxAgeMs);
    this.cacheMs = Math.max(0, options.cacheMs ?? DEFAULT_CACHE_MS);
  }

  private view(now: Date): PolymarketLiveStatusView {
    const timestamp = now.getTime();
    if (this.cache && timestamp - this.cache.builtAtMs < this.cacheMs) return this.cache;
    /*
     * Do not keep a long-lived read handle in the worker. A separate process
     * writes the canonical registry, and a read transaction left open on the
     * worker's shared connection can pin the status view to an old WAL snapshot
     * (the live worker then sees a running match as stale forever). A fresh
     * read-only handle per cache window always observes the latest commit.
     */
    let db = this.db;
    let owned = false;
    try {
      if (!db) {
        db = new DatabaseSync(resolve(config.db.file), { readOnly: true });
        owned = true;
      }
      this.cache = buildPolymarketLiveStatusView(now, db, {
        enabled: this.enabled,
        maxAgeMs: this.maxAgeMs,
      });
    } catch (error) {
      this.cache = failedView(now, this.enabled, this.maxAgeMs, error);
    } finally {
      if (owned && db) {
        try { db.close(); } catch { /* already closed */ }
      }
    }
    return this.cache;
  }

  resolve(
    gameId: string | null,
    externalEventId: string,
    now: Date,
  ): CanonicalLiveStatusDecision {
    return resolveCanonicalLiveStatus(this.view(now), {
      gameId,
      externalEventId,
      now,
    });
  }

  snapshot(now: Date): PolymarketLiveStatusSnapshot {
    return summarizePolymarketLiveStatus(this.view(now), now);
  }
}
