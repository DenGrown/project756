import type { Pipeline } from '../pipeline.js';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import {
  getLatestStatusUpdate,
  listCanonicalEventRefs,
  listCanonicalEvents,
  type CanonicalStatusUpdate,
} from './canonicalRegistry.js';
import {
  isCanonicalEventLive,
  isProviderSourcedStatus,
  providerIdFromStatusSource,
  type CanonicalEventRecord,
  type CanonicalEventRefRecord,
} from './eventStatus.js';
import { polymarketStatusServiceStatus } from './polymarketStatusService.js';
import { isCanonicalStatusFresh, CANONICAL_EVENT_VIEW_LIMIT } from './polymarketLiveStatus.js';

export type LiveStatusState = 'live' | 'no_live' | 'degraded' | 'disabled';
export type LiveProviderState = 'connected' | 'degraded' | 'disabled';

export interface LiveStatusProvider {
  id: string;
  displayName: string;
  configured: boolean;
  status: LiveProviderState;
  reason: string;
  lastSuccessAt: string | null;
  lastError: string | null;
  /** Last game/PING frame, when the provider is a push feed. */
  lastMessageAt?: string | null;
  /** Reconnect attempts observed by the push-feed client. */
  reconnects?: number;
}

export interface LiveStatusMarket {
  provider: string;
  externalEventId: string;
  externalMarketId: string | null;
}

export interface LiveStatusEvent {
  id: string;
  sport: string;
  kind: CanonicalEventRecord['kind'];
  title: string;
  league: string | null;
  scheduledStartAt: string | null;
  status: CanonicalEventRecord['status'];
  statusSource: string | null;
  statusUpdatedAt: string | null;
  statusDetail: string | null;
  marketCount: number;
  markets: LiveStatusMarket[];
}

export interface NoLiveMatchMarket extends LiveStatusMarket {
  canonicalEventId: string;
  title: string;
  status: CanonicalEventRecord['status'];
  statusSource: string | null;
  statusUpdatedAt: string | null;
  scheduledStartAt: string | null;
  reason: string;
}

export interface LiveStatusResponse {
  generatedAt: string;
  timezone: 'UTC';
  status: LiveStatusState;
  /** True only when `status === 'live'`. */
  live: boolean;
  enabled: boolean;
  /** Phase 3 flag: live worker may use provider status instead of schedule. */
  gatingEnabled: boolean;
  /** True when the latest provider status observation is within the window. */
  statusFresh: boolean;
  statusMaxAgeMs: number;
  /** Why gating is active/inert; never used as a status by itself. */
  gatingReason: string;
  providers: LiveStatusProvider[];
  liveMatchEventCount: number;
  liveMatchMarketCount: number;
  liveEvents: LiveStatusEvent[];
  noLiveMatchMarkets: NoLiveMatchMarket[];
  reason: string;
  lastStatusUpdateAt: string | null;
  lastStatusUpdate: CanonicalStatusUpdate | null;
}

export interface BuildLiveStatusInput {
  enabled: boolean;
  now: Date;
  events: CanonicalEventRecord[];
  refs: CanonicalEventRefRecord[];
  providers: LiveStatusProvider[];
  lastStatusUpdate?: CanonicalStatusUpdate | null;
  /** Defaults to config.eventStatus.liveGating.enabled. */
  gatingEnabled?: boolean;
  /** Defaults to config.eventStatus.maxAgeMs. */
  statusMaxAgeMs?: number;
  /** Set when the registry could not be read; the API must not pretend empty. */
  dbError?: string | null;
}

function providerSummary(providers: LiveStatusProvider[]): string {
  if (providers.length === 0) return 'no providers are configured';
  return providers
    .map((provider) => `${provider.displayName}: ${provider.status} (${provider.reason})`)
    .join('; ');
}

export function reasonForNoLiveMarket(
  event: CanonicalEventRecord,
  now: Date,
  statusMaxAgeMs: number = config.eventStatus.maxAgeMs,
): string {
  const source = event.statusSource ?? 'no source';
  switch (event.status) {
    case 'finished':
      return `Event status is finished (${source}); the market is not live.`;
    case 'canceled':
      return `Event status is canceled (${source}); the market is not live.`;
    case 'postponed':
      return `Event status is postponed (${source}); the market is not live.`;
    case 'paused':
      return `Event status is paused (${source}); the market is not live.`;
    case 'running': {
      if (!isProviderSourcedStatus(event.statusSource)) {
        return `Event is marked running but its status source (${source}) is not a connected provider; it is not treated as live.`;
      }
      if (!isCanonicalStatusFresh(event.statusUpdatedAt, now, statusMaxAgeMs)) {
        return `Provider status is stale or has no observation time (last update ${event.statusUpdatedAt ?? 'none'}); the market is not treated as live.`;
      }
      if (event.scheduledStartAt) {
        const startMs = Date.parse(event.scheduledStartAt);
        if (Number.isFinite(startMs) && startMs > now.getTime()) {
          return 'Provider marks the event running, but its scheduled start is still in the future; it is not treated as live.';
        }
      }
      return `Event is marked running by ${source}, but that provider is not connected.`;
    }
    case 'scheduled':
    default: {
      const startMs = event.scheduledStartAt ? Date.parse(event.scheduledStartAt) : Number.NaN;
      if (Number.isFinite(startMs) && startMs <= now.getTime()) {
        return 'Scheduled start has passed, but no provider confirmed the event is running.';
      }
      return 'Event is scheduled and has not started.';
    }
  }
}

/**
 * Pure response builder. The route and tests share it, so the no-live contract
 * cannot drift between an empty database and a mocked one.
 */
function latestStatusUpdateFromEvents(
  events: CanonicalEventRecord[],
): CanonicalStatusUpdate | null {
  let latest: CanonicalStatusUpdate | null = null;
  for (const event of events) {
    if (!event.statusUpdatedAt) continue;
    if (latest === null || event.statusUpdatedAt > latest.statusUpdatedAt) {
      latest = {
        canonicalEventId: event.id,
        status: event.status,
        statusSource: event.statusSource,
        statusUpdatedAt: event.statusUpdatedAt,
        statusDetail: event.statusDetail,
      };
    }
  }
  return latest;
}

export function buildLiveStatus(input: BuildLiveStatusInput): LiveStatusResponse {
  const generatedAt = input.now.toISOString();
  const lastStatusUpdate = input.lastStatusUpdate !== undefined
    ? input.lastStatusUpdate
    : latestStatusUpdateFromEvents(input.events);
  const gatingEnabled = input.gatingEnabled ?? config.eventStatus.liveGating.enabled;
  const statusMaxAgeMs = input.statusMaxAgeMs ?? config.eventStatus.maxAgeMs;
  const statusFresh = input.enabled && !input.dbError &&
    isCanonicalStatusFresh(lastStatusUpdate?.statusUpdatedAt, input.now, statusMaxAgeMs);
  let gatingReason: string;
  if (!gatingEnabled) {
    gatingReason = 'EVENT_STATUS_LIVE_GATING=false; the live worker keeps schedule-based live selection.';
  } else if (!input.enabled) {
    gatingReason = 'EVENT_STATUS_LIVE_GATING=true but EVENT_STATUS_ENABLED=false; no provider status can be trusted.';
  } else if (!statusFresh) {
    gatingReason = 'Live gating is on, but no fresh provider status is available; no live markets are emitted.';
  } else {
    gatingReason = 'Live gating uses fresh provider status; the schedule is never proof of live.';
  }
  const base = {
    generatedAt,
    timezone: 'UTC' as const,
    gatingEnabled,
    statusFresh,
    statusMaxAgeMs,
    gatingReason,
    providers: input.providers,
    lastStatusUpdateAt: lastStatusUpdate?.statusUpdatedAt ?? null,
    lastStatusUpdate,
  };

  if (!input.enabled) {
    return {
      ...base,
      status: 'disabled',
      live: false,
      enabled: false,
      liveMatchEventCount: 0,
      liveMatchMarketCount: 0,
      liveEvents: [],
      noLiveMatchMarkets: [],
      reason: 'Event status registry is disabled (EVENT_STATUS_ENABLED=false); no live match events are reported.',
    };
  }

  if (input.dbError) {
    return {
      ...base,
      status: 'degraded',
      live: false,
      enabled: true,
      liveMatchEventCount: 0,
      liveMatchMarketCount: 0,
      liveEvents: [],
      noLiveMatchMarkets: [],
      reason: `Canonical event registry is unavailable: ${input.dbError}. No live match events are reported.`,
    };
  }

  const connectedProviders = new Set(
    input.providers.filter((provider) => provider.status === 'connected').map((provider) => provider.id),
  );
  if (connectedProviders.size === 0) {
    return {
      ...base,
      status: 'degraded',
      live: false,
      enabled: true,
      liveMatchEventCount: 0,
      liveMatchMarketCount: 0,
      liveEvents: [],
      noLiveMatchMarkets: [],
      reason: `No live-status provider is connected: ${providerSummary(input.providers)}. No live match events are reported.`,
    };
  }

  const refsByEvent = new Map<string, CanonicalEventRefRecord[]>();
  for (const ref of input.refs) {
    const list = refsByEvent.get(ref.canonicalEventId) ?? [];
    list.push(ref);
    refsByEvent.set(ref.canonicalEventId, list);
  }

  const liveRecords = input.events.filter((event) => {
    if (!isCanonicalEventLive(event, input.now)) return false;
    if (!isCanonicalStatusFresh(event.statusUpdatedAt, input.now, statusMaxAgeMs)) return false;
    const providerId = providerIdFromStatusSource(event.statusSource);
    return providerId !== null && connectedProviders.has(providerId);
  });
  const liveIds = new Set(liveRecords.map((event) => event.id));

  const liveEvents: LiveStatusEvent[] = liveRecords.map((event) => {
    const refs = refsByEvent.get(event.id) ?? [];
    const markets = refs.map((ref) => ({
      provider: ref.provider,
      externalEventId: ref.externalEventId,
      externalMarketId: ref.externalMarketId,
    }));
    return {
      id: event.id,
      sport: event.sport,
      kind: event.kind,
      title: event.title,
      league: event.league,
      scheduledStartAt: event.scheduledStartAt,
      status: event.status,
      statusSource: event.statusSource,
      statusUpdatedAt: event.statusUpdatedAt,
      statusDetail: event.statusDetail,
      marketCount: new Set(
        refs
          .filter((ref) => ref.externalMarketId)
          .map((ref) => `${ref.provider}|${ref.externalEventId}|${ref.externalMarketId}`),
      ).size,
      markets,
    };
  });

  const liveMarketIds = new Set<string>();
  for (const event of liveRecords) {
    for (const ref of refsByEvent.get(event.id) ?? []) {
      if (!ref.externalMarketId) continue;
      liveMarketIds.add(`${ref.provider}|${ref.externalEventId}|${ref.externalMarketId}`);
    }
  }

  const noLiveMatchMarkets: NoLiveMatchMarket[] = [];
  for (const event of input.events) {
    if (event.kind !== 'match' || liveIds.has(event.id)) continue;
    const refs = refsByEvent.get(event.id) ?? [];
    for (const ref of refs) {
      noLiveMatchMarkets.push({
        canonicalEventId: event.id,
        title: event.title,
        provider: ref.provider,
        externalEventId: ref.externalEventId,
        externalMarketId: ref.externalMarketId,
        status: event.status,
        statusSource: event.statusSource,
        statusUpdatedAt: event.statusUpdatedAt,
        scheduledStartAt: event.scheduledStartAt,
        reason: reasonForNoLiveMarket(event, input.now, statusMaxAgeMs),
      });
      if (noLiveMatchMarkets.length >= 500) break;
    }
    if (noLiveMatchMarkets.length >= 500) break;
  }

  if (liveEvents.length > 0) {
    return {
      ...base,
      status: 'live',
      live: true,
      enabled: true,
      liveMatchEventCount: liveEvents.length,
      liveMatchMarketCount: liveMarketIds.size,
      liveEvents,
      noLiveMatchMarkets,
      reason: `${liveEvents.length} canonical match event(s) have a running status from a connected provider.`,
    };
  }

  return {
    ...base,
    status: 'no_live',
    live: false,
    enabled: true,
    liveMatchEventCount: 0,
    liveMatchMarketCount: 0,
    liveEvents: [],
    noLiveMatchMarkets,
    reason: input.events.length === 0
      ? 'No canonical events are registered yet; there is no live match data to report.'
      : 'No canonical match event has a running status from a connected provider.',
  };
}

function providerHealth(
  pipeline: Pipeline,
  id: string,
): ReturnType<Pipeline['sourceHealth']>[number] | null {
  try {
    return pipeline.sourceHealth().find((entry) => entry.sourceId === id) ?? null;
  } catch {
    return null;
  }
}

/** Honest provider catalogue for this deployment. Never invents a connection. */
export function liveStatusProviders(pipeline: Pipeline): LiveStatusProvider[] {
  const polymarketEnabled = config.enabledSources.includes('polymarket');
  const polymarketHealth = polymarketEnabled ? providerHealth(pipeline, 'polymarket') : null;
  let polymarket: LiveStatusProvider;
  if (!polymarketEnabled) {
    polymarket = {
      id: 'polymarket',
      displayName: 'Polymarket',
      configured: false,
      status: 'disabled',
      reason: 'Polymarket is not enabled in ENABLED_SOURCES.',
      lastSuccessAt: null,
      lastError: null,
    };
  } else if (polymarketHealth) {
    const connected = polymarketHealth.status === 'connected';
    polymarket = {
      id: 'polymarket',
      displayName: polymarketHealth.displayName,
      configured: true,
      status: connected ? 'connected' : 'degraded',
      reason: polymarketHealth.statusReason,
      lastSuccessAt: polymarketHealth.lastSuccessAt,
      lastError: polymarketHealth.lastError,
    };
  } else {
    polymarket = {
      id: 'polymarket',
      displayName: 'Polymarket',
      configured: true,
      status: 'degraded',
      reason: 'No Polymarket health has been observed yet; no live status is claimed.',
      lastSuccessAt: null,
      lastError: null,
    };
  }

  const service = polymarketStatusServiceStatus();
  let sportsWs: LiveStatusProvider;
  if (!service.enabled) {
    sportsWs = {
      id: 'polymarket-sports-ws',
      displayName: 'Polymarket Sports WS',
      configured: false,
      status: 'disabled',
      reason: 'Event status registry is disabled (EVENT_STATUS_ENABLED=false); the sports WebSocket is not started.',
      lastSuccessAt: null,
      lastError: null,
      lastMessageAt: null,
      reconnects: 0,
    };
  } else if (!service.wsEnabled) {
    sportsWs = {
      id: 'polymarket-sports-ws',
      displayName: 'Polymarket Sports WS',
      configured: false,
      status: 'disabled',
      reason: 'Polymarket sports WebSocket is disabled (POLYMARKET_SPORTS_WS_ENABLED=false); Gamma catalogue mapping may still run.',
      lastSuccessAt: null,
      lastError: null,
      lastMessageAt: null,
      reconnects: 0,
    };
  } else {
    const health = service.health;
    const connected = health.state === 'connected';
    const state: LiveProviderState = connected ? 'connected' : 'degraded';
    const reason = connected
      ? 'Sports WebSocket connected; live state comes only from provider frames.'
      : service.started
        ? `Sports WebSocket ${health.state}${health.lastError ? `: ${health.lastError}` : '; no live status is claimed.'}`
        : 'Sports WebSocket is enabled but the status service has not been started.';
    sportsWs = {
      id: 'polymarket-sports-ws',
      displayName: 'Polymarket Sports WS',
      configured: true,
      status: state,
      reason,
      lastSuccessAt: health.lastMessageAt ?? health.lastConnectedAt,
      lastError: health.lastError,
      lastMessageAt: health.lastMessageAt,
      reconnects: health.reconnects,
    };
  }

  const pandascoreConfig = config.eventStatus.pandascore;
  const hasToken = pandascoreConfig.token.trim() !== '';
  const pandascoreConfigured = pandascoreConfig.enabled && hasToken;
  let pandascoreReason: string;
  let pandascoreState: LiveProviderState;
  if (!pandascoreConfig.enabled) {
    pandascoreReason = hasToken
      ? 'PandaScore is disabled (PANDASCORE_ENABLED=false); no requests are made.'
      : 'PandaScore is optional and disabled (PANDASCORE_ENABLED=false); no token is configured and no requests are made.';
    pandascoreState = 'disabled';
  } else if (!hasToken) {
    pandascoreReason = 'PandaScore is enabled but PANDASCORE_TOKEN is empty; no requests are made.';
    pandascoreState = 'disabled';
  } else {
    pandascoreReason = 'PandaScore is configured but live polling is not implemented in Phase 1; no status was fetched.';
    pandascoreState = 'degraded';
  }

  return [
    polymarket,
    sportsWs,
    {
      id: 'pandascore',
      displayName: 'PandaScore',
      configured: pandascoreConfigured,
      status: pandascoreState,
      reason: pandascoreReason,
      lastSuccessAt: null,
      lastError: null,
    },
  ];
}

/**
 * Route service: reads the durable registry only when the flag is on, and
 * degrades honestly if SQLite or the table is unavailable.
 */
export function buildLiveStatusForPipeline(
  pipeline: Pipeline,
  now: Date = new Date(),
): LiveStatusResponse {
  const enabled = config.eventStatus.enabled;
  const providers = liveStatusProviders(pipeline);
  if (!enabled) {
    return buildLiveStatus({
      enabled,
      now,
      events: [],
      refs: [],
      providers,
      lastStatusUpdate: null,
    });
  }

  try {
    return buildLiveStatus({
      enabled,
      now,
      events: listCanonicalEvents(getDb(), CANONICAL_EVENT_VIEW_LIMIT),
      refs: listCanonicalEventRefs(),
      providers,
      lastStatusUpdate: getLatestStatusUpdate(),
      gatingEnabled: config.eventStatus.liveGating.enabled,
      statusMaxAgeMs: config.eventStatus.maxAgeMs,
    });
  } catch (error) {
    return buildLiveStatus({
      enabled,
      now,
      events: [],
      refs: [],
      providers,
      lastStatusUpdate: null,
      dbError: error instanceof Error ? error.message : 'unknown database error',
    });
  }
}
