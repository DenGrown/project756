import type {
  ArbitrageOpportunity,
  CanonicalEvent,
  OddsQuote,
  ProcessingRunStats,
  RawQuote,
  SourceHealth,
  SourceId,
} from './domain/types.js';
import { nameMatchScore, normalizeQuote, swapHomeAway } from './normalization/normalize.js';
import { eligibleSportQuote } from './normalization/sports.js';
import { loadMatchReviews, matchEvents, type MatchReviewDecision } from './matching/eventMatcher.js';
import { runEngine } from './engine/arbitrage.js';
import { SourceRegistry } from './sources/registry.js';
import { persistRun, pruneStaleOpportunities, pruneStaleState } from './storage/repository.js';
import {
  historyLegsFresh,
  type OpportunityHistoryRecorder,
} from './storage/opportunityHistory.js';
import { createOpportunityHistoryRecorder } from './storage/opportunityHistoryStore.js';
import { log, metrics } from './monitoring/logger.js';
import { notifyArbitrage } from './monitoring/telegram.js';
import { config } from './config.js';
import { fxMapForBase, getUsdRubRate } from './rates/usdRub.js';
import { getDb, runMigrations, pruneHistory, pruneArbitrageHistory } from './db/index.js';
import { DurableAliasRegistry } from './matching/durableAliasRegistry.js';
import { acceptPushedSnapshot, freshLiveSnapshots, freshSnapshots, liveSnapshotStatus, snapshotStatus, SNAPSHOT_SOURCES } from './collectors/snapshots.js';
import type { SourceSnapshot } from './collectors/snapshots.js';
import { syncCanonicalRegistry } from './status/canonicalRegistry.js';
import {
  appendShadowJsonl,
  StableShadowRunner,
} from './matching/stableShadow.js';
import {
  isEventFinished,
  legSignatureOf,
  pickPinnedOpportunity,
  refreshPinnedSnapshot,
  type PinnedOpportunitySnapshot,
} from './pipeline/pinnedDetail.js';
import {
  activeStickyIds,
  collectStickyOpportunities,
} from './pipeline/stickyOpportunities.js';

export { isEventFinished };
export type { PinnedOpportunitySnapshot };

interface LiveQuoteTemplate {
  eventId: string;
  outcomeLabel: string;
  side: OddsQuote['side'];
  declaredOutcomes: string[];
  rawSide: RawQuote['side'];
  role: string | undefined;
}

/** Price-independent identity of one live ticket. */
function liveQuoteKey(raw: RawQuote): string {
  return [
    raw.sourceId,
    raw.externalEventId,
    raw.externalMarketId,
    raw.externalOutcomeId,
  ].join('\u0000');
}

/** A live row is usable only while every leg is inside the engine's live TTL. */
function liveRowFresh(row: ArbitrageOpportunity, now: Date): boolean {
  if (!row.isLive) return false;
  const maxAge = config.freshness.maxLiveQuoteAgeMs;
  return row.legs.every((leg) => {
    const observed = Date.parse(leg.observedAt);
    return Number.isFinite(observed) && now.getTime() - observed <= maxAge;
  });
}

/**
 * The pipeline:
 *   fetch -> normalize -> match events -> group markets -> find arbs
 *         -> validate -> store -> broadcast.
 *
 * A single source failing never aborts the run: each adapter is isolated, and
 * the failure is recorded as source health plus a run-level error.
 */
const HISTORY_PRUNE_INTERVAL_MS = Number(process.env.HISTORY_PRUNE_INTERVAL_MS ?? 3_600_000);

export interface PipelineState {
  quotes: OddsQuote[];
  events: CanonicalEvent[];
  opportunities: ArbitrageOpportunity[];
  lastRun: ProcessingRunStats | null;
  running: boolean;
  /** Last time the opportunity set was checked/merged. Drives SSE freshness. */
  seenAt: string | null;
}

export type PipelineListener = (state: PipelineState) => void;

export class Pipeline {
  readonly registry = new SourceRegistry();
  private readonly listeners = new Set<PipelineListener>();
  private readonly state: PipelineState = {
    quotes: [],
    events: [],
    opportunities: [],
    lastRun: null,
    running: false,
    seenAt: null,
  };
  /** Guards against two overlapping runs corrupting the picture. */
  private inFlight = false;
  /** A worker push arrived while a run was busy; run exactly once afterwards. */
  private runRequested = false;
  private runTimer: NodeJS.Timeout | null = null;
  private lastRunStartedAt = 0;
  /**
   * Canonical mapping learned from the last full matching pass. A live quote is
   * stable by venue/market/outcome, not by price, so a fast tick can reuse the
   * full lane's event id and orientation without re-running matchEvents.
   */
  private readonly liveTemplate = new Map<string, LiveQuoteTemplate>();
  private readonly liveStickySeen = new Map<string, number>();
  private liveFastRows: ArbitrageOpportunity[] = [];
  private liveFastAt = 0;
  private liveRunRequested = false;
  private liveRunTimer: NodeJS.Timeout | null = null;
  private liveInFlight = false;
  private lastLiveFastLogAt = 0;
  private lastFx: Record<string, number> | undefined;
  /** Which unexpired worker batches produced the last successful hub result. */
  private lastHubBatches: string | null = null;
  /** Disk sample throttle; the live view is served from memory. */
  private lastPersistAt = 0;
  /** Old odds-history rows are dropped once an hour, never on every cycle. */
  private lastHistoryPruneAt = 0;
  /**
   * opportunity id -> when it was first seen. The engine rebuilds opportunities
   * every cycle with a fresh timestamp, so without this the UI could not tell a
   * signal that has held for three minutes from one that just appeared - and
   * "confirm after N seconds" would be impossible.
   */
  private firstSeen = new Map<string, string>();
  /**
   * Opportunity ids that were already visible in the public feed. They are
   * rebuilt even when their ROI drops below the reporting floor, so the UI can
   * update the same card instead of removing it and adding it back a moment
   * later. The map value is the last cycle that built the row; active negative
   * rows keep refreshing it, unbuildable ids expire after a TTL.
   */
  private readonly stickySeen = new Map<string, number>();
  /**
   * Open detail views, keyed by the opportunity id the client opened. The
   * snapshot may follow a current row in the same market family when the
   * selected venue pair changes. Pinning alone does not publish the row; the
   * normal sticky rule may still carry a row that was visible before. Pinned
   * rows are rebuilt even when their ROI turns negative, and on close the
   * client deletes the pin so the extra work stops.
   */
  private readonly pinnedDetails = new Map<string, PinnedOpportunitySnapshot>();
  /**
   * Re-pin after a backend restart. A client can supply the market family it
   * still has open; the next engine cycle then rebuilds the current row (even a
   * negative one) and the pending pin becomes a normal snapshot.
   */
  private readonly pendingPins = new Map<string, {
    marketKey: string;
    /** Legs supplied by the client after a restart, so the pair is not swapped. */
    legSignature: string | null;
    since: string;
  }>();
  private readonly historyRecorder: OpportunityHistoryRecorder;
  /**
   * Stable-id prototype state. Lazily created and only used while
   * CANONICAL_ID_STABLE=true. It never feeds the engine, API or persistence.
   */
  private stableIdShadow: StableShadowRunner | null = null;
  private stableIdDurable: DurableAliasRegistry | null = null;

  constructor() {
    runMigrations();
    this.historyRecorder = createOpportunityHistoryRecorder();
  }

  onUpdate(listener: PipelineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  snapshot(): PipelineState {
    return {
      quotes: this.state.quotes,
      events: this.state.events,
      opportunities: this.state.opportunities,
      lastRun: this.state.lastRun,
      running: this.state.running,
      seenAt: this.state.seenAt,
    };
  }

  /**
   * Receives a collector snapshot over IPC before the durable SQLite commit.
   * The snapshot is cached for `freshSnapshots()` and schedules a coalesced
   * pipeline run, so a busy DB cannot delay the visible feed.
   */
  ingestPushedSnapshot(snapshot: SourceSnapshot, role: 'prematch' | 'live'): void {
    const result = acceptPushedSnapshot(role, snapshot);
    if (result !== 'accepted') return;
    log.debug('pipeline', 'collector snapshot pushed', {
      sourceId: snapshot.sourceId,
      role,
      quotes: snapshot.quotes.length,
    });
    if (role === 'live') {
      // The full scheduler still refreshes prematch and the canonical template;
      // live rows get their own event-driven fast pass.
      this.requestLiveRun();
    } else {
      this.requestRun();
    }
  }

  /** Coalesced event-driven run trigger used by the collector IPC channel. */
  requestRun(): void {
    if (!config.scheduler.enabled) return;
    this.runRequested = true;
    if (this.inFlight || this.runTimer) return;
    const delay = Math.max(0, this.lastRunStartedAt + 100 - Date.now());
    this.runTimer = setTimeout(() => {
      this.runTimer = null;
      if (!this.runRequested) return;
      this.runRequested = false;
      void this.run();
    }, delay);
    this.runTimer.unref?.();
  }

  /** Stop a pending push-triggered run; used during graceful shutdown/tests. */
  stop(): void {
    if (this.runTimer) {
      clearTimeout(this.runTimer);
      this.runTimer = null;
    }
    if (this.liveRunTimer) {
      clearTimeout(this.liveRunTimer);
      this.liveRunTimer = null;
    }
    this.runRequested = false;
    this.liveRunRequested = false;
  }

  /** Coalesce live pushes into one fast tick. */
  private requestLiveRun(): void {
    this.liveRunRequested = true;
    if (this.liveRunTimer) return;
    this.liveRunTimer = setTimeout(() => {
      this.liveRunTimer = null;
      if (!this.liveRunRequested) return;
      this.liveRunRequested = false;
      this.runLiveFast(new Date());
    }, 25);
    this.liveRunTimer.unref?.();
  }

  /**
   * Recompute only live opportunities from the latest live snapshots.
   *
   * Canonical event ids, outcome labels and home/away orientation are copied
   * from the last full pipeline pass. New live tickets wait for the next full
   * pass instead of inventing a different evt-* id from a live-only match.
   */
  private runLiveFast(now: Date): void {
    if (this.liveInFlight || this.liveTemplate.size === 0) return;
    this.liveInFlight = true;
    try {
      const snapshots = freshLiveSnapshots(now)
        .filter((snapshot) => config.enabledSources.includes(snapshot.sourceId))
        .sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt));
      if (snapshots.length === 0) return;

      const knownEvents = new Set(this.state.events.map((event) => event.id));
      const byTicket = new Map<string, OddsQuote>();
      const eventIds = new Set<string>();
      for (const snapshot of snapshots) {
        for (const quote of snapshot.quotes) {
          if (quote.sourceId !== snapshot.sourceId) continue;
          const accepted = eligibleSportQuote(
            { ...quote, metadata: { ...quote.metadata, isLive: true } },
            now,
            config.sports.enabled,
          );
          if (!accepted) continue;
          const normalized = normalizeQuote(accepted, {
            observedAt: new Date(snapshot.capturedAt),
          });
          if (!normalized.isArbitrageEligible) continue;
          const key = liveQuoteKey(normalized.raw);
          const template = this.liveTemplate.get(key);
          if (!template || !knownEvents.has(template.eventId)) continue;
          normalized.canonicalEventId = template.eventId;
          normalized.outcomeLabel = template.outcomeLabel;
          normalized.side = template.side;
          normalized.declaredOutcomes = [...template.declaredOutcomes];
          normalized.raw = {
            ...normalized.raw,
            side: template.rawSide,
            metadata: normalized.raw.metadata
              ? { ...normalized.raw.metadata, role: template.role }
              : normalized.raw.metadata,
          };
          byTicket.set(key, normalized);
          eventIds.add(template.eventId);
        }
      }
      if (byTicket.size === 0) return;

      const events = this.state.events.filter((event) => eventIds.has(event.id));
      const trackedIds = new Set<string>(activeStickyIds(this.liveStickySeen, now));
      const trackedKeys = new Set<string>();
      for (const pinned of this.pinnedDetails.values()) {
        if (!pinned.opportunity.isLive) continue;
        trackedIds.add(pinned.opportunity.id);
        if (pinned.opportunity.marketKey) trackedKeys.add(pinned.opportunity.marketKey);
      }

      const engine = runEngine({
        quotes: [...byTicket.values()],
        events,
        reachableSources: new Set(snapshots.map((snapshot) => snapshot.sourceId)),
        now,
        fx: this.lastFx,
        trackedOpportunityIds: trackedIds,
        trackedMarketKeys: trackedKeys,
      });
      const sticky = collectStickyOpportunities(
        this.liveStickySeen,
        engine.opportunities,
        engine.trackedOpportunities,
        now,
      );
      const liveRows = [...engine.opportunities, ...sticky].filter((row) => row.isLive);
      const seenAt = now.toISOString();
      for (const row of liveRows) {
        const first = this.firstSeen.get(row.id) ?? seenAt;
        this.firstSeen.set(row.id, first);
        row.detectedAt = first;
        row.lastSeenAt = seenAt;
      }
      this.liveFastRows = liveRows;
      this.liveFastAt = now.getTime();
      this.state.opportunities = [
        ...this.state.opportunities.filter((row) => !row.isLive),
        ...liveRows,
      ];
      if (!this.state.seenAt || Date.parse(seenAt) >= Date.parse(this.state.seenAt)) {
        this.state.seenAt = seenAt;
      }
      for (const pinned of this.pinnedDetails.values()) {
        if (!pinned.opportunity.isLive) continue;
        refreshPinnedSnapshot(pinned, liveRows, this.state.events, now);
      }
      log.debug('pipeline', 'live fast tick', {
        quotes: byTicket.size,
        events: events.length,
        rows: liveRows.length,
        ms: Date.now() - now.getTime(),
      });
      if (now.getTime() - this.lastLiveFastLogAt >= 10_000) {
        this.lastLiveFastLogAt = now.getTime();
        log.info('pipeline', 'live fast lane', {
          ms: Date.now() - now.getTime(),
          quotes: byTicket.size,
          events: events.length,
          rows: liveRows.length,
          template: this.liveTemplate.size,
        });
      }
      this.emit();
    } catch (error) {
      log.warn('pipeline', 'live fast tick failed', error);
    } finally {
      this.liveInFlight = false;
    }
  }

  sourceHealth(): SourceHealth[] {
    return this.registry.allHealth();
  }

  /**
   * Pin one opportunity for an open detail. The current row is captured, and
   * from the next cycle onward the engine is asked to rebuild it even when it
   * is no longer profitable. The optional leg signature identifies the actual
   * bookmaker/outcome/side tickets, so this id cannot silently resolve to a
   * different source pair. Returns null only when neither the live state nor an
   * existing pin knows the id.
   */
  pinOpportunity(
    id: string,
    now: Date = new Date(),
    marketKey?: string,
    legSignature?: string,
  ): PinnedOpportunitySnapshot | null {
    const existing = this.pinnedDetails.get(id) ?? null;
    const requestedSignature = legSignature?.trim() || null;
    const current = this.state.opportunities.find((opportunity) => opportunity.id === id
      && (!requestedSignature || legSignatureOf(opportunity.legs) === requestedSignature)) ?? null;
    if (!current && !existing) {
      const family = marketKey?.trim();
      if (family) {
        this.pendingPins.set(id, {
          marketKey: family,
          legSignature: requestedSignature,
          since: now.toISOString(),
        });
      }
      return null;
    }
    this.pendingPins.delete(id);

    const opportunity = current ?? existing!.opportunity;
    const event = this.state.events.find((candidate) => candidate.id === opportunity.canonicalEventId);
    const snapshot: PinnedOpportunitySnapshot = {
      opportunity,
      event: event ?? existing?.event ?? null,
      pinnedAt: existing?.pinnedAt ?? now.toISOString(),
      updatedAt: now.toISOString(),
      stale: current ? false : existing!.stale,
      eventFinished: isEventFinished(event ?? existing?.event, opportunity, now),
    };
    this.pinnedDetails.set(id, snapshot);
    return { ...snapshot };
  }

  unpinOpportunity(id: string): boolean {
    const pending = this.pendingPins.delete(id);
    const pinned = this.pinnedDetails.delete(id);
    return pinned || pending;
  }

  /** Latest pinned snapshot, including a stale one when its source vanished. */
  pinnedDetail(id: string, now: Date = new Date()): PinnedOpportunitySnapshot | null {
    const snapshot = this.pinnedDetails.get(id);
    if (!snapshot) return null;
    const event = this.state.events.find((candidate) => candidate.id === snapshot.opportunity.canonicalEventId);
    if (event) snapshot.event = event;
    snapshot.eventFinished = isEventFinished(snapshot.event, snapshot.opportunity, now);
    return { ...snapshot };
  }

  pinnedIds(): string[] {
    return [...this.pinnedDetails.keys()];
  }

  /**
   * Apply a human review decision to the current in-memory events and tell
   * subscribers. The durable record lives in `event_match_reviews`; on the next
   * cycle `matchEvents` re-applies it from there.
   */
  applyEventReview(
    eventId: string,
    decision: MatchReviewDecision,
    note?: string | null,
  ): CanonicalEvent | null {
    const event = this.state.events.find((candidate) => candidate.id === eventId);
    if (!event) return null;

    event.reviewStatus = decision;
    if (decision === 'confirmed') event.confidence = 1;
    const reason = event.matchReason.replace(/; human review (?:confirmed|rejected)$/, '');
    event.matchReason = `${reason}; human review ${decision}${note ? ` (${note})` : ''}`;
    event.updatedAt = new Date().toISOString();

    // A rejected pairing must disappear from the current result immediately,
    // not only after the next engine cycle.
    if (decision === 'rejected') {
      this.state.opportunities = this.state.opportunities.filter(
        (opportunity) => opportunity.canonicalEventId !== eventId,
      );
    }

    this.emit();
    return event;
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener(this.snapshot());
      } catch (err) {
        log.error('pipeline', 'listener failed', err);
      }
    }
  }

  /** Collect raw quotes from every pollable source. */
  private async collect(
    now: Date,
    force: boolean,
  ): Promise<{ raws: RawQuote[]; errors: string[]; polledAny: boolean;
    observedAtBySource: Map<string, string>; hubBatches?: string }> {
    const raws: RawQuote[] = [];
    const errors: string[] = [];
    const observedAtBySource = new Map<string, string>();

    if (config.collectors.mode === 'hub') {
      const snapshots = freshSnapshots(now);
      const liveSnapshots = freshLiveSnapshots(now);
      const statuses = snapshotStatus(now);
      const liveStatuses = liveSnapshotStatus(now);
      const signatureOf = (items: typeof snapshots, kind: string): string[] =>
        items
          .filter((snapshot) => config.enabledSources.includes(snapshot.sourceId))
          .map((snapshot) => `${snapshot.sourceId}:${kind}:${snapshot.batchId}`);
      const hubBatches = [
        ...signatureOf(snapshots, 'prematch'),
        ...signatureOf(liveSnapshots, 'live'),
      ].sort().join('|');
      if (this.state.lastRun && hubBatches === this.lastHubBatches) {
        return { raws, errors, polledAny: false, observedAtBySource, hubBatches };
      }
      const hasAnySnapshot = (sourceId: SourceId): boolean =>
        statuses.some((status) => status.sourceId === sourceId) ||
        liveStatuses.some((status) => status.sourceId === sourceId);
      for (const sourceId of SNAPSHOT_SOURCES) {
        if (!config.enabledSources.includes(sourceId) || hasAnySnapshot(sourceId)) continue;
        this.registry.updateHealth(sourceId, {
          status: 'disconnected',
          statusReason: 'Waiting for an independent local collector snapshot.',
          quotesLastRun: 0,
        });
      }
      for (const status of statuses) {
        if (!config.enabledSources.includes(status.sourceId)) continue;
        const current = this.registry.getHealth(status.sourceId);
        const valid = status.fresh && status.count > 0;
        const live = liveStatuses.find((entry) => entry.sourceId === status.sourceId);
        const liveFresh = live?.fresh === true && live.count > 0;
        this.registry.updateHealth(status.sourceId, {
          status: valid ? 'connected' : 'degraded',
          statusReason: valid
            ? liveFresh
              ? 'Fresh prematch + live snapshot from an independent local collector.'
              : 'Fresh prematch snapshot from an independent local collector.'
            : 'Collector snapshot expired or empty; prices excluded from current comparisons.',
          officiallyConnected: false,
          lastFetchAt: status.receivedAt,
          lastSuccessAt: status.count > 0 ? status.capturedAt : current?.lastSuccessAt ?? null,
          quotesLastRun: valid ? status.count : 0,
          lastError: valid ? null : 'Collector snapshot expired or empty.',
        });
      }
      for (const snapshot of snapshots) {
        if (!config.enabledSources.includes(snapshot.sourceId)) continue;
        observedAtBySource.set(snapshot.sourceId, snapshot.capturedAt);
        let eligibleCount = 0;
        for (const quote of snapshot.quotes) {
          if (quote.sourceId !== snapshot.sourceId) continue;
          const accepted = eligibleSportQuote(quote, now, config.sports.enabled);
          if (accepted) {
            raws.push(accepted);
            eligibleCount += 1;
          }
        }
        if (eligibleCount === 0) {
          this.registry.updateHealth(snapshot.sourceId, {
            status: 'degraded', quotesLastRun: 0,
            statusReason: 'Collector snapshot has no upcoming eligible sports quotes.',
            lastError: 'No eligible prematch prices in current snapshot.',
          });
        } else {
          this.registry.updateHealth(snapshot.sourceId, { quotesLastRun: eligibleCount });
        }
      }
      /*
       * Live snapshots are read independently of prematch. A missing live
       * snapshot never degrades a source whose prematch book is fresh, and a
       * live price is only usable for the short live TTL.
       */
      for (const snapshot of liveSnapshots) {
        if (!config.enabledSources.includes(snapshot.sourceId)) continue;
        observedAtBySource.set(`${snapshot.sourceId}:live`, snapshot.capturedAt);
        for (const quote of snapshot.quotes) {
          if (quote.sourceId !== snapshot.sourceId) continue;
          // The live table is authoritative: force the live flag so a snapshot
          // written without it still lands in the live engine group.
          const accepted = eligibleSportQuote(
            { ...quote, metadata: { ...quote.metadata, isLive: true } },
            now,
            config.sports.enabled,
          );
          if (accepted) raws.push(accepted);
        }
      }
      for (const sourceId of SNAPSHOT_SOURCES) {
        const health = this.registry.getHealth(sourceId);
        if (!health || !config.enabledSources.includes(sourceId) || health.status !== 'degraded') continue;
        errors.push(`${this.registry.displayName(sourceId)}: ${health.lastError ?? health.statusReason}`);
      }
      // Recompute even when every snapshot expired: old opportunities must
      // disappear rather than survive in the UI indefinitely.
      return { raws, errors, polledAny: true, observedAtBySource, hubBatches };
    }

    const adapters = this.registry.pollable(force);
    const polledAny = adapters.length > 0;

    await Promise.all(
      adapters.map(async (adapter) => {
        const started = Date.now();
        try {
          const quotes = await adapter.fetchQuotes(now);
          const accepted: RawQuote[] = [];
          for (const quote of quotes) {
            const eligible = eligibleSportQuote(quote, now, config.sports.enabled);
            if (eligible) accepted.push(eligible);
          }
          if (adapter.kind === 'browser_session' && accepted.length === 0) {
            throw new Error(
              `Sportsbook loaded but produced no eligible prematch sports quotes ` +
                `(${quotes.length} raw prices). Check the sportsbook and its locale/profile.`,
            );
          }
          raws.push(...accepted);

          const viaSession = adapter.kind === 'browser_session';
          this.registry.updateHealth(adapter.id, {
            status: 'connected',
            statusReason: viaSession
              ? 'Prematch sports odds read in a browser session (not an official API).'
              : 'Fetched successfully from the official endpoint.',
            officiallyConnected: !viaSession,
            lastFetchAt: now.toISOString(),
            lastSuccessAt: now.toISOString(),
            latencyMs: Date.now() - started,
            quotesLastRun: accepted.length,
            lastError: null,
            isDemo: false,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'unknown error';
          errors.push(`${adapter.displayName}: ${message}`);

          const current = this.registry.getHealth(adapter.id);
          this.registry.updateHealth(adapter.id, {
            status: 'degraded',
            statusReason: `Fetch failed: ${message}`,
            officiallyConnected: false,
            lastFetchAt: now.toISOString(),
            latencyMs: Date.now() - started,
            quotesLastRun: 0,
            errorCount: (current?.errorCount ?? 0) + 1,
            lastError: message,
            isDemo: false,
          });
          metrics.inc('sourceErrors');
          log.warn('pipeline', `source ${adapter.id} failed`, { error: message });
        } finally {
          this.registry.markPolled(adapter.id);
        }
      }),
    );

    return { raws, errors, polledAny, observedAtBySource };
  }

  /**
   * Execute one full cycle. Safe to call concurrently: the second call no-ops.
   *
   * `force` bypasses per-source rate limiting. Without it, a run that starts
   * while every source is still inside its minimum interval would collect
   * nothing, and we must NOT treat that as "there are no opportunities" and wipe
   * the screen.
   */
  async run(opts: { force?: boolean } = {}): Promise<ProcessingRunStats | null> {
    if (this.inFlight) {
      log.debug('pipeline', 'run already in progress, skipping');
      return null;
    }
    if (this.runTimer) {
      clearTimeout(this.runTimer);
      this.runTimer = null;
    }
    this.inFlight = true;
    this.lastRunStartedAt = Date.now();
    this.runRequested = false;
    this.state.running = true;
    this.emit();

    const startedAt = new Date();
    const clockStart = Date.now();
    const errors: string[] = [];

    try {
      // Refresh connectivity for sources that are not polled this cycle.
      if (config.collectors.mode !== 'hub') void this.refreshConnectivity(startedAt);

      const { raws, errors: fetchErrors, polledAny, observedAtBySource, hubBatches } = await this.collect(
        startedAt,
        opts.force === true,
      );
      errors.push(...fetchErrors);

      /*
       * Critical: if every source was skipped by rate limiting, this cycle has
       * no fresh information at all. Publishing the empty result would delete
       * every opportunity from the UI and from the database. We keep the
       * previous state instead and report the cycle as skipped.
       */
      if (!polledAny && raws.length === 0) {
        log.debug('pipeline', config.collectors.mode === 'hub'
          ? 'no new collector snapshot, cycle skipped'
          : 'all sources inside their rate-limit window, cycle skipped');
        return {
          startedAt: startedAt.toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - clockStart,
          quotesFetched: 0,
          quotesNormalized: 0,
          quotesRejected: 0,
          eventsMatched: 0,
          eventsNeedingReview: 0,
          marketsCompared: 0,
          unsupportedMarkets: 0,
          opportunitiesFound: 0,
          staleQuotes: 0,
          errors,
        };
      }

      metrics.inc('quotesFetched', raws.length);

      const timings: Record<string, number> = {};
      let t = Date.now();
      const mark = (name: string) => {
        const now = Date.now();
        timings[name] = now - t;
        t = now;
      };

      // Yield to the event loop between phases so the HTTP API can answer while
      // a large cycle is being computed.
      const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

      // Normalize.
      const quotes: OddsQuote[] = [];
      let quotesRejected = 0;
      for (const raw of raws) {
        const observedKey = raw.metadata?.isLive === true ? `${raw.sourceId}:live` : raw.sourceId;
        const observedAt = config.collectors.mode === 'hub'
          ? new Date(observedAtBySource.get(observedKey) ?? observedAtBySource.get(raw.sourceId) ?? startedAt)
          : startedAt;
        const quote = normalizeQuote(raw, { observedAt });
        if (!quote.isArbitrageEligible) quotesRejected += 1;
        quotes.push(quote);
      }
      metrics.inc('quotesNormalized', quotes.length);
      metrics.inc('quotesRejected', quotesRejected);
      mark('normalize');
      await breathe();

      // Match events, applying durable human review decisions.
      const matching = matchEvents(quotes, await loadMatchReviews());
      const eventById = new Map(matching.events.map((event) => [event.id, event]));
      for (let i = 0; i < quotes.length; i += 1) {
        const quote = quotes[i]!;
        const eventId = matching.assignment.get(quote.id);
        if (eventId) quote.canonicalEventId = eventId;
        /*
         * A venue that lists the two teams in the opposite order publishes its
         * home/away roles relative to its own title. Swapping them here means
         * the whole engine keeps working in canonical roles, instead of pairing
         * the same team on both legs of a basket.
         */
        let current = matching.reversedQuoteIds.has(quote.id) ? swapHomeAway(quote) : quote;
        /*
         * Defensive correction for a delayed/merged candidate: the candidate's
         * reverse-order flag is not always enough when a Kalshi event and a
         * bookmaker event merge after the first pass. The venue's real
         * competitorName must agree with the canonical home/away role. This
         * caught a false Kalshi-Noir + Olimpbet-Noir basket.
         */
        const event = current.canonicalEventId ? eventById.get(current.canonicalEventId) : null;
        const competitor = current.raw.metadata?.competitorName;
        const label = current.outcomeLabel.toLowerCase();
        if (
          event && event.participants.length === 2 &&
          typeof competitor === 'string' && competitor.trim() !== '' &&
          label !== 'draw'
        ) {
          const homeScore = nameMatchScore(competitor, event.participants[0]!);
          const awayScore = nameMatchScore(competitor, event.participants[1]!);
          const roleShouldFlip =
            (label === 'home' && awayScore >= 0.6 && awayScore > homeScore) ||
            (label === 'away' && homeScore >= 0.6 && homeScore > awayScore);
          if (roleShouldFlip) current = swapHomeAway(current);
        }
        quotes[i] = current;
      }
      /*
       * Build the price-independent live mapping while the full matcher is
       * authoritative. The fast lane reuses these ids/orientations instead of
       * calling matchEvents on a live-only subset, which would produce
       * different evt-* ids for the same fixture.
       */
      this.liveTemplate.clear();
      for (const quote of quotes) {
        if (quote.raw.metadata?.isLive !== true || !quote.canonicalEventId) continue;
        this.liveTemplate.set(liveQuoteKey(quote.raw), {
          eventId: quote.canonicalEventId,
          outcomeLabel: quote.outcomeLabel,
          side: quote.side,
          declaredOutcomes: [...quote.declaredOutcomes],
          rawSide: quote.raw.side,
          role: typeof quote.raw.metadata?.role === 'string' ? quote.raw.metadata.role : undefined,
        });
      }
      metrics.inc('eventsMatched', matching.events.length);
      mark('match');
      await breathe();

      /*
       * Stable canonical-id prototype. This block is inert unless
       * CANONICAL_ID_STABLE=true. It computes `evt2-*` ids in memory and logs a
       * comparison only; the public/current matching result above remains the
       * sole input to the registry, engine, persistence and API.
       */
      if (config.matching.stableCanonicalIds.enabled) {
        try {
          if (!this.stableIdShadow) {
            this.stableIdDurable = config.matching.stableCanonicalIds.durableAliases
              ? new DurableAliasRegistry(getDb())
              : null;
            this.stableIdShadow = new StableShadowRunner({
              bucketMs: config.matching.stableCanonicalIds.timeBucketMs,
              ...(this.stableIdDurable ? { registry: this.stableIdDurable } : {}),
            });
          }
          const shadow = this.stableIdShadow.run(quotes, matching, startedAt);
          const persisted = this.stableIdDurable?.flush();
          log.info('pipeline', 'stable canonical-id shadow', {
            quotes: shadow.summary.quotes,
            oldEvents: shadow.summary.oldEvents,
            stableEvents: shadow.summary.stableEvents,
            oneToOne: shadow.summary.oneToOne,
            manyToOne: shadow.summary.manyToOne,
            oneToMany: shadow.summary.oneToMany,
            duplicateOldIdsCollapsed: shadow.summary.duplicateOldIdsCollapsed,
            extraStableIdsSplit: shadow.summary.extraStableIdsSplit,
            conflicts: shadow.summary.conflicts,
            untimedEvents: shadow.summary.untimedEvents,
            mergedUnknownTournament: shadow.summary.mergedUnknownTournament,
            durableAliases: this.stableIdDurable?.enabled ?? false,
            ...(persisted ? { persistedAliases: persisted } : {}),
          });
          const jsonlPath = config.matching.stableCanonicalIds.shadowJsonlPath;
          if (jsonlPath) {
            appendShadowJsonl(jsonlPath, {
              kind: 'pipeline-shadow',
              startedAt: startedAt.toISOString(),
              summary: shadow.summary,
              samples: shadow.summary.examples,
            });
          }
        } catch (err) {
          log.warn('pipeline', 'stable canonical-id shadow failed', err);
        }
        mark('stable-shadow');
      }

      /*
       * Phase 1 registry write path. It is off by default and never feeds back
       * into matching, `eligibleSportQuote`, the engine or the public `isLive`
       * flag; it only records the matcher id, provider refs and a neutral
       * `scheduled` status for later verification.
       */
      if (config.eventStatus.enabled) {
        try {
          const synced = syncCanonicalRegistry(matching.events, quotes, startedAt);
          log.debug('pipeline', 'canonical registry synced', synced);
        } catch (err) {
          log.warn('pipeline', 'failed to sync canonical event registry', err);
        }
      }

      // Find arbitrages.
      const reachable = new Set<SourceId>(
        this.registry
          .allHealth()
          .filter((h) => h.status === 'connected')
          .map((h) => h.sourceId),
      );

      /*
       * Native stakes need the real USD/RUB rate for RUB bookmakers (Winline,
       * PARI, Fonbet, Olimpbet, 1win). The rate service is cached and never
       * fabricates a value; if both providers fail, native stakes stay null
       * while the ROI (which is FX-independent) is still computed.
       */
      const usdRub = await getUsdRubRate().catch(() => null);
      const fx = usdRub ? fxMapForBase(config.engine.currency, usdRub) : undefined;
      this.lastFx = fx;

      /*
       * A pin is keyed by the id the client opened, but the market family is
       * tracked too so a negative update is still built when the selected
       * source pair is no longer the best row. The family only finds candidates;
       * the pinned ticket signature decides whether one is allowed to replace
       * the open row.
       *
       * Recently visible rows are tracked by exact id. They stay on the feed
       * when the ROI falls below the reporting floor, so a price move updates
       * the existing card instead of making it disappear. Pinned-only rows are
       * still kept out of the general list.
       */
      const stickyIds = activeStickyIds(this.stickySeen, startedAt);
      const trackedOpportunityIds = new Set([
        ...this.pinnedDetails.keys(),
        ...this.pendingPins.keys(),
        ...stickyIds,
      ]);
      const trackedMarketKeys = new Set<string>();
      for (const pinned of this.pinnedDetails.values()) {
        if (pinned.opportunity.id) trackedOpportunityIds.add(pinned.opportunity.id);
        const marketKey = pinned.opportunity.marketKey;
        if (marketKey) trackedMarketKeys.add(marketKey);
      }
      for (const pending of this.pendingPins.values()) {
        trackedMarketKeys.add(pending.marketKey);
      }

      const engine = runEngine({
        quotes,
        events: matching.events,
        reachableSources: reachable,
        now: startedAt,
        fx,
        trackedOpportunityIds,
        trackedMarketKeys,
      });
      /*
       * Keep previously visible rows in the feed while their prices are still
       * being rebuilt, even if ROI crossed below zero. Only rows that were
       * already shown can become sticky; this is not diagnostic mode and it
       * does not flood the list with never-profitable combinations.
       */
      const stickyOpportunities = collectStickyOpportunities(
        this.stickySeen,
        engine.opportunities,
        engine.trackedOpportunities,
        startedAt,
      );
      const feedOpportunities = [...engine.opportunities, ...stickyOpportunities];
      mark('engine');
      await breathe();

      /*
       * Opportunity history is append-only and durable, but only when a price
       * or the ROI actually moved. Pinned rows are included so an open detail
       * keeps its chart through a negative move; stale legs are never written.
       */
      const historyCandidates = new Map<string, ArbitrageOpportunity>();
      for (const opportunity of [...engine.opportunities, ...engine.trackedOpportunities]) {
        historyCandidates.set(opportunity.id, opportunity);
      }
      let historyPoints = 0;
      for (const opportunity of historyCandidates.values()) {
        const maxAge = opportunity.isLive
          ? config.freshness.maxLiveQuoteAgeMs
          : config.freshness.maxQuoteAgeMs;
        if (!historyLegsFresh(opportunity, startedAt, maxAge)) continue;
        try {
          if (this.historyRecorder.record(opportunity, startedAt)) historyPoints += 1;
        } catch (err) {
          log.warn('pipeline', 'failed to append opportunity history', err);
        }
      }
      if (historyPoints > 0) {
        log.debug('pipeline', 'recorded opportunity history points', { points: historyPoints });
      }

      /*
       * Refresh every open detail from this cycle. The exact id wins only when
       * its ticket signature still matches. The same market family is searched
       * as a fallback, but a different source pair is never allowed to replace
       * the pinned tickets. When no matching candidate exists (source down,
       * event rejected, no complete basket) the last snapshot is kept and
       * marked stale.
       */
      const liveById = new Map(historyCandidates);
      const currentRows = [...liveById.values()];
      /*
       * The fast lane owns live rows between full passes. Use its fresher rows
       * when refreshing open details so a live pin is not rolled back to the
       * full-lane snapshot that was already superseded by a pushed tick.
       */
      const freshFastRows = this.liveFastRows.filter((row) => liveRowFresh(row, startedAt));
      const fastIds = new Set(freshFastRows.map((row) => row.id));
      const pinnedRows = freshFastRows.length > 0
        ? [
          ...currentRows.filter((row) => !row.isLive || (!fastIds.has(row.id) && liveRowFresh(row, startedAt))),
          ...freshFastRows,
        ]
        : currentRows;
      /*
       * A pin registered after a backend restart has only the market family the
       * client still had open. Once this cycle rebuilt that family (including a
       * negative tracked row), promote it to a normal live snapshot.
       */
      for (const [id, pending] of this.pendingPins) {
        const current = pickPinnedOpportunity(
          id,
          {
            marketKey: pending.marketKey,
            legSignature: pending.legSignature,
          },
          pinnedRows,
        );
        if (!current) continue;
        const event = matching.events.find(
          (candidate) => candidate.id === current.canonicalEventId,
        ) ?? null;
        this.pinnedDetails.set(id, {
          opportunity: current,
          event,
          pinnedAt: pending.since,
          updatedAt: startedAt.toISOString(),
          stale: false,
          eventFinished: isEventFinished(event, current, startedAt),
        });
        this.pendingPins.delete(id);
      }
      for (const pinned of this.pinnedDetails.values()) {
        refreshPinnedSnapshot(pinned, pinnedRows, matching.events, startedAt);
      }

      metrics.inc('marketsCompared', engine.marketsCompared);
      metrics.inc('unsupportedMarkets', engine.unsupportedMarkets);
      metrics.inc('staleQuotes', engine.staleQuotes);
      metrics.inc('opportunitiesFound', engine.opportunities.length);

      const finishedAt = new Date();
      const stats: ProcessingRunStats = {
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs: Date.now() - clockStart,
        quotesFetched: raws.length,
        quotesNormalized: quotes.length,
        quotesRejected,
        eventsMatched: matching.events.length,
        eventsNeedingReview: matching.needsReview,
        marketsCompared: engine.marketsCompared,
        unsupportedMarkets: engine.unsupportedMarkets,
        opportunitiesFound: engine.opportunities.length,
        staleQuotes: engine.staleQuotes,
        errors,
      };

      // Store, then drop opportunities that are no longer real.
      /*
       * Persisting ~20k quotes plus history is the second-largest cost of a
       * cycle. Live prices and the SSE/API view come from memory, so the disk
       * copy only needs to be a periodic sample; writing it every cycle kept
       * the event loop blocked for seconds at a time.
       */
      const persistIntervalMs = Number(process.env.PERSIST_INTERVAL_MS ?? 120_000);
      const nowMs = Date.now();
      if (nowMs - this.lastPersistAt >= persistIntervalMs) {
        this.lastPersistAt = nowMs;
        persistRun({
          quotes,
          events: matching.events,
          opportunities: engine.opportunities,
          stats,
          sourceHealth: this.registry.allHealth(),
        });
        pruneStaleOpportunities(engine.opportunities.map((o) => o.id));
        // Trim current-state tables so dead sources cannot slow every query.
        const pruned = pruneStaleState();
        if (pruned > 0) log.debug('pipeline', 'pruned stale state rows', { pruned });
        /*
         * History retention was configured but never enforced: nothing called
         * pruneHistory except a manual POST, so odds_quote_history grew without
         * bound (334 MB database + an 85 MB WAL after one night). Once an hour
         * is enough to keep the 72h window honest.
         */
        if (nowMs - this.lastHistoryPruneAt >= HISTORY_PRUNE_INTERVAL_MS) {
          this.lastHistoryPruneAt = nowMs;
          const removedHistory = pruneHistory();
          const removedArbitrageHistory = pruneArbitrageHistory();
          if (removedHistory > 0 || removedArbitrageHistory > 0) {
            log.info('pipeline', 'pruned old history', {
              removedHistory,
              removedArbitrageHistory,
            });
          }
        }
        mark('persist');
      } else {
        mark('persist:skipped');
      }
      /*
       * `heapUsedMb` is the V8 heap that actually hit its limit when the
       * backend died overnight ("Reached heap limit"); RSS hides that because
       * it also counts native SQLite and fetch buffers. Watch the slope.
       */
      const memory = process.memoryUsage();
      log.info('pipeline', 'phase timings', {
        ...timings,
        quotes: quotes.length,
        events: matching.events.length,
        rssMb: Math.round(memory.rss / 1048576),
        heapUsedMb: Math.round(memory.heapUsed / 1048576),
        heapTotalMb: Math.round(memory.heapTotal / 1048576),
      });

      this.state.quotes = quotes;
      this.state.events = matching.events;

      /*
       * Keep the first-seen time for every opportunity that is still live. The
       * engine stamps every row with "now", which is correct for a single run
       * but useless for "this arb has held for two minutes". Rebuilding the map
       * from the current rows also keeps it from growing.
       */
      const seenAt = new Date().toISOString();
      const firstSeen = new Map<string, string>();
      const freshFastLive = this.liveFastRows.filter((row) => liveRowFresh(row, startedAt));
      const stateFastIds = new Set(freshFastLive.map((row) => row.id));
      const stateRows = freshFastLive.length > 0
        ? [
          ...feedOpportunities.filter((row) => !row.isLive),
          ...feedOpportunities.filter((row) => row.isLive
            && !stateFastIds.has(row.id)
            && liveRowFresh(row, startedAt)),
          ...freshFastLive,
        ]
        : feedOpportunities;
      for (const opportunity of stateRows) {
        const first = this.firstSeen.get(opportunity.id) ?? seenAt;
        firstSeen.set(opportunity.id, first);
        opportunity.detectedAt = first;
        opportunity.lastSeenAt = seenAt;
      }
      this.firstSeen = firstSeen;

      this.state.opportunities = stateRows;
      if (!this.state.seenAt || Date.parse(seenAt) >= Date.parse(this.state.seenAt)) {
        this.state.seenAt = seenAt;
      }
      this.state.lastRun = stats;
      if (hubBatches !== undefined) this.lastHubBatches = hubBatches;
      metrics.inc('runs');

      log.info('pipeline', 'run complete', {
        durationMs: stats.durationMs,
        quotes: stats.quotesNormalized,
        opportunities: stats.opportunitiesFound,
        sticky: stickyOpportunities.length,
        errors: errors.length,
      });

      this.emit();

      // Fire-and-forget: Telegram latency must never block the cycle.
      void notifyArbitrage(this.alertableOpportunities(engine.opportunities, startedAt))
        .catch(() => undefined);

      return stats;
    } catch (err) {
      log.error('pipeline', 'run failed', err);
      return null;
    } finally {
      this.inFlight = false;
      this.state.running = false;
      this.emit();
      if (this.runRequested) {
        this.runRequested = false;
        this.requestRun();
      }
    }
  }

  /**
   * Only alert on opportunities whose every source is currently answering and
   * whose last success is inside the engine's freshness window. A source can
   * stay "connected" from an older success while its snapshot is expired; its
   * last price must not be presented as a live arbitrage.
   */
  private alertableOpportunities(
    opportunities: ArbitrageOpportunity[],
    now: Date,
  ): ArbitrageOpportunity[] {
    return opportunities.filter((opportunity) =>
      opportunity.legs.every((leg) => {
        const health = this.registry.getHealth(leg.sourceId);
        if (!health || health.status !== 'connected') return false;
        const lastSuccess = health.lastSuccessAt ? Date.parse(health.lastSuccessAt) : Number.NaN;
        if (!Number.isFinite(lastSuccess)) return false;
        const maxAge = opportunity.isLive
          ? config.freshness.maxLiveQuoteAgeMs
          : config.freshness.maxQuoteAgeMs;
        return now.getTime() - lastSuccess <= maxAge;
      }),
    );
  }

  /**
   * Probe configured sources that were skipped this cycle (rate limited) so
   * their status stays truthful.
   */
  private async refreshConnectivity(now: Date): Promise<void> {
    if (config.scheduler.minSourceIntervalMs <= 0) return;
    // Only probe sources that are currently marked degraded AND whose adapter
    // can decide reachability on its own. Browser-session scrapers cannot be
    // probed, so they stay as the fetch path left them.
    const degraded = this.registry
      .allHealth()
      .filter(
        (h) =>
          h.status === 'degraded' &&
          h.officiallyConnected === false &&
          this.registry.get(h.sourceId)?.probeable !== false,
      )
      .map((h) => h.sourceId);

    await Promise.all(
      degraded.map(async (id) => {
        const adapter = this.registry.get(id);
        if (!adapter) return;
        try {
          const health = await adapter.checkConnection(now);
          if (health.status === 'connected') {
            // Recovered: allow it back into the polling rotation.
            this.registry.updateHealth(id, {
              status: 'connected',
              statusReason: 'Official endpoint reachable again.',
              officiallyConnected: true,
              lastSuccessAt: now.toISOString(),
              latencyMs: health.latencyMs,
              lastError: null,
            });
          } else {
            this.registry.updateHealth(id, {
              status: 'degraded',
              statusReason: health.statusReason,
              lastError: health.lastError,
            });
          }
        } catch {
          /* probing is best-effort; the fetch path already records the error */
        }
      }),
    );
  }
}
