import type {
  ArbitrageOpportunity,
  CanonicalEvent,
  OddsQuote,
  ProcessingRunStats,
  RawQuote,
  SourceHealth,
  SourceId,
} from './domain/types.js';
import { normalizeQuote, swapHomeAway } from './normalization/normalize.js';
import { eligibleSportQuote } from './normalization/sports.js';
import { loadMatchReviews, matchEvents, type MatchReviewDecision } from './matching/eventMatcher.js';
import { runEngine } from './engine/arbitrage.js';
import { SourceRegistry } from './sources/registry.js';
import { persistRun, pruneStaleOpportunities, pruneStaleState } from './storage/repository.js';
import { log, metrics } from './monitoring/logger.js';
import { notifyArbitrage } from './monitoring/telegram.js';
import { config } from './config.js';
import { runMigrations, pruneHistory } from './db/index.js';
import { freshLiveSnapshots, freshSnapshots, liveSnapshotStatus, snapshotStatus, SNAPSHOT_SOURCES } from './collectors/snapshots.js';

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
  };
  /** Guards against two overlapping runs corrupting the picture. */
  private inFlight = false;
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

  constructor() {
    runMigrations();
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
    };
  }

  sourceHealth(): SourceHealth[] {
    return this.registry.allHealth();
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
          const accepted = eligibleSportQuote(quote, now);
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
            const eligible = eligibleSportQuote(quote, now);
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
    this.inFlight = true;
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
        if (matching.reversedQuoteIds.has(quote.id)) quotes[i] = swapHomeAway(quote);
      }
      metrics.inc('eventsMatched', matching.events.length);
      mark('match');
      await breathe();

      // Find arbitrages.
      const reachable = new Set<SourceId>(
        this.registry
          .allHealth()
          .filter((h) => h.status === 'connected')
          .map((h) => h.sourceId),
      );

      const engine = runEngine({
        quotes,
        events: matching.events,
        reachableSources: reachable,
        now: startedAt,
      });
      mark('engine');
      await breathe();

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
          if (removedHistory > 0) {
            log.info('pipeline', 'pruned old odds history', { removedHistory });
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
      for (const opportunity of engine.opportunities) {
        const first = this.firstSeen.get(opportunity.id) ?? seenAt;
        firstSeen.set(opportunity.id, first);
        opportunity.detectedAt = first;
        opportunity.lastSeenAt = seenAt;
      }
      this.firstSeen = firstSeen;

      this.state.opportunities = engine.opportunities;
      this.state.lastRun = stats;
      if (hubBatches !== undefined) this.lastHubBatches = hubBatches;
      metrics.inc('runs');

      log.info('pipeline', 'run complete', {
        durationMs: stats.durationMs,
        quotes: stats.quotesNormalized,
        opportunities: stats.opportunitiesFound,
        errors: errors.length,
      });

      this.emit();

      // Fire-and-forget: Telegram latency must never block the cycle.
      void notifyArbitrage(engine.opportunities).catch(() => undefined);

      return stats;
    } catch (err) {
      log.error('pipeline', 'run failed', err);
      return null;
    } finally {
      this.inFlight = false;
      this.state.running = false;
      this.emit();
    }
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
