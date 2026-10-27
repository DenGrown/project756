import Fastify from 'fastify';
import cors from '@fastify/cors';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pipeline } from '../pipeline.js';
import { config } from '../config.js';
import { log, metrics } from '../monitoring/logger.js';
import { getDb, pruneHistory } from '../db/index.js';
import { requestCollectorRefresh, SNAPSHOT_SOURCES, snapshotStatus, liveSnapshotStatus } from '../collectors/snapshots.js';
import type { CollectorSupervisor } from '../collectors/supervisor.js';
import type { MatchReviewDecision } from '../matching/eventMatcher.js';

/**
 * HTTP API.
 *
 * Every response has a stable envelope, every query parameter is validated,
 * and errors are shaped consistently. Live updates are delivered over SSE,
 * which needs no client library and survives proxies cleanly.
 */

const sourceIdSchema = z.enum([
  'polymarket',
  'kalshi',
  'pinnacle',
  'bcgame',
  'gamdom',
  'riobet',
  'duel',
  'roobet',
  'olimpbet',
  'pari',
  'fonbet',
  'shuffle',
  'winline',
  'csgopositive',
  'vbet',
]);

const paginationSchema = z.object({  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

function ok<T>(reply: FastifyReply, data: T, extra: Record<string, unknown> = {}) {  return reply.send({ ok: true, data, ...extra });
}

function fail(reply: FastifyReply, status: number, message: string, details?: unknown) {
  return reply.status(status).send({ ok: false, error: { message, details } });
}

/** Expensive full-scan count, refreshed at most once a minute. */
let historyCountCache = { value: 0, at: 0 };
function historyRowCount(): number {
  const now = Date.now();
  if (now - historyCountCache.at < 60_000) return historyCountCache.value;
  try {
    const row = getDb().prepare('SELECT COUNT(*) AS c FROM odds_quote_history').get() as { c: number };
    historyCountCache = { value: Number(row.c), at: now };
  } catch {
    /* keep the last known value */
  }
  return historyCountCache.value;
}

/**
 * The wildcard content-type parser below hands us the raw body string, so POST
 * handlers that accept JSON must parse it themselves.
 */
function parseJsonBody(body: unknown): unknown {
  if (typeof body !== 'string') return body;
  if (body.trim() === '') return {};
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** Minimal fixed-window rate limiter for our own API. */
function rateLimiter(limitPerMinute: number) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (request: FastifyRequest, reply: FastifyReply, done: (err?: Error) => void) => {
    const key = request.ip;
    const now = Date.now();
    const entry = hits.get(key);

    if (!entry || now > entry.resetAt) {
      hits.set(key, { count: 1, resetAt: now + 60_000 });
      return done();
    }
    entry.count += 1;
    if (entry.count > limitPerMinute) {
      reply.header('retry-after', Math.ceil((entry.resetAt - now) / 1000));
      return done(new Error('Rate limit exceeded'));
    }
    done();
  };
}

export async function buildServer(
  pipeline: Pipeline,
  supervisor: CollectorSupervisor | null = null,
): Promise<FastifyInstance> {
  const app = Fastify({
    // We do our own structured logging.
    loggerInstance: undefined,
    logger: false,
  });

  await app.register(cors, { origin: config.server.corsOrigin });

  app.addHook('onRequest', rateLimiter(config.server.rateLimitPerMinute));

  /*
   * These POST endpoints take no body, and clients differ on whether they send
   * a Content-Type at all. Accept anything rather than rejecting the request
   * with 415 before the handler ever runs.
   */
  app.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => {
    done(null, body);
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    if (error.message === 'Rate limit exceeded') {
      return fail(reply, 429, error.message);
    }

    // Preserve Fastify's own status codes (400/415/404...) instead of
    // flattening every failure into a 500.
    const status = typeof error.statusCode === 'number' ? error.statusCode : 500;
    if (status >= 500) {
      log.error('api', 'unhandled error', error);
    } else {
      log.debug('api', 'request rejected', { status, message: error.message });
    }
    return fail(reply, status, error.message);
  });

  // ---------------------------------------------------------------- health
  app.get('/api/health', async (_request, reply) => {
    const state = pipeline.snapshot();
    return ok(reply, {
      status: 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      schedulerEnabled: config.scheduler.enabled,
      pollIntervalMs: config.collectors.mode === 'hub'
        ? config.collectors.hubIntervalMs : config.scheduler.intervalMs,
      collectorMode: config.collectors.mode,
      database: 'sqlite',
      running: state.running,
    });
  });

  // --------------------------------------------------------------- sources
  app.get('/api/sources', async (_request, reply) => {
    const health = pipeline.sourceHealth();
    return ok(reply, health, {
      meta: {
        total: health.length,
        connected: health.filter((h) => h.status === 'connected').length,
        demo: health.filter((h) => h.isDemo).length,
        disconnected: health.filter((h) => h.status === 'disconnected').length,
      },
    });
  });

  app.get('/api/collectors', async (_request, reply) => {
    const now = new Date();
    const snapshots = new Map(
      snapshotStatus(now)
        .filter((entry) => config.enabledSources.includes(entry.sourceId))
        .map((entry) => [entry.sourceId, entry]),
    );
    const workers = new Map(
      (supervisor?.status() ?? []).map((worker) => [`${worker.sourceId}:${worker.role}`, worker]),
    );

    // Always show every enabled snapshot source, even before its first
    // snapshot exists, so an operator can see a worker that never started.
    const entries = SNAPSHOT_SOURCES
      .filter((sourceId) => config.enabledSources.includes(sourceId))
      .map((sourceId) => {
        const snapshot = snapshots.get(sourceId);
        return {
          sourceId,
          capturedAt: snapshot?.capturedAt ?? null,
          receivedAt: snapshot?.receivedAt ?? null,
          count: snapshot?.count ?? 0,
          fresh: snapshot?.fresh ?? false,
          worker: workers.get(`${sourceId}:prematch`) ?? null,
          liveWorker: workers.get(`${sourceId}:live`) ?? null,
        };
      });

    return ok(reply, entries, {
      meta: {
        supervisor: supervisor ? (supervisor.isActive() ? 'active' : 'stopped') : 'inactive',
      },
    });
  });

  app.get('/api/collectors/live', async (_request, reply) => {
    const now = new Date();
    const snapshots = new Map(
      liveSnapshotStatus(now)
        .filter((entry) => config.enabledSources.includes(entry.sourceId))
        .map((entry) => [entry.sourceId, entry]),
    );
    const workers = new Map(
      (supervisor?.status() ?? [])
        .filter((worker) => worker.role === 'live')
        .map((worker) => [worker.sourceId, worker]),
    );

    // Mirror /api/collectors: list every enabled snapshot source so a live
    // worker that never produced a snapshot is still visible.
    const entries = SNAPSHOT_SOURCES
      .filter((sourceId) => config.enabledSources.includes(sourceId))
      .map((sourceId) => {
        const snapshot = snapshots.get(sourceId);
        return {
          sourceId,
          capturedAt: snapshot?.capturedAt ?? null,
          receivedAt: snapshot?.receivedAt ?? null,
          count: snapshot?.count ?? 0,
          fresh: snapshot?.fresh ?? false,
          worker: workers.get(sourceId) ?? null,
        };
      });

    return ok(reply, entries, {
      meta: {
        maxAgeMs: config.collectors.maxLiveSnapshotAgeMs,
        supervisor: supervisor ? (supervisor.isActive() ? 'active' : 'stopped') : 'inactive',
      },
    });
  });

  app.post('/api/collectors/:source/restart', async (request, reply) => {
    const params = z.object({ source: sourceIdSchema }).safeParse(request.params);
    if (!params.success) return fail(reply, 400, 'Invalid source', params.error.flatten());

    const source = params.data.source;
    if (!SNAPSHOT_SOURCES.includes(source)) {
      return fail(reply, 400, `${source} does not support collector workers`);
    }

    requestCollectorRefresh([source]);
    const workerRestarted = supervisor?.restartWorker(source) ?? false;

    return ok(reply, {
      source,
      refreshRequested: true,
      workerRestarted,
      supervisor: supervisor ? (supervisor.isActive() ? 'active' : 'stopped') : 'inactive',
    });
  });

  // ---------------------------------------------------------------- events
  app.get('/api/events', async (request, reply) => {
    const parsed = paginationSchema.safeParse(request.query);
    if (!parsed.success) return fail(reply, 400, 'Invalid query', parsed.error.flatten());

    const { limit, offset } = parsed.data;
    const events = pipeline.snapshot().events;
    const page = events.slice(offset, offset + limit);

    return ok(reply, page, { meta: { total: events.length, limit, offset } });
  });

  // --------------------------------------------------------------- matches
  const matchStatusSchema = z.enum(['auto', 'needs_review', 'confirmed', 'rejected']);

  app.get('/api/matches', async (request, reply) => {
    const query = z
      .object({
        status: matchStatusSchema.optional(),
        multiSourceOnly: z
          .preprocess(
            (value) => value === true || value === 'true' || value === '1',
            z.boolean(),
          )
          .default(false),
        limit: z.coerce.number().int().min(1).max(1000).default(200),
      })
      .safeParse(request.query);
    if (!query.success) return fail(reply, 400, 'Invalid query', query.error.flatten());

    let matches = [...pipeline.snapshot().events];
    if (query.data.status) {
      matches = matches.filter((event) => event.reviewStatus === query.data.status);
    }
    if (query.data.multiSourceOnly) {
      matches = matches.filter((event) => event.externalRefs.length > 1);
    }

    // Multi-source pairs first: those are the ones that can produce an arb.
    // Within the same source count, lower confidence needs attention first.
    matches.sort((a, b) =>
      b.externalRefs.length - a.externalRefs.length || a.confidence - b.confidence);

    const { limit } = query.data;
    return ok(reply, matches.slice(0, limit), {
      meta: {
        total: matches.length,
        limit,
        status: query.data.status ?? null,
        multiSourceOnly: query.data.multiSourceOnly,
      },
    });
  });

  app.post('/api/matches/:id/review', async (request, reply) => {
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    if (!params.success) return fail(reply, 400, 'Invalid id');

    const body = z
      .object({
        decision: z.enum(['confirmed', 'rejected']),
        note: z.string().max(2000).optional(),
        reviewer: z.string().min(1).max(200).optional(),
      })
      .safeParse(parseJsonBody(request.body));
    if (!body.success) return fail(reply, 400, 'Invalid review', body.error.flatten());

    const { id } = params.data;
    const event = pipeline.snapshot().events.find((candidate) => candidate.id === id);
    if (!event) return fail(reply, 404, `Match ${id} not found`);

    const decision: MatchReviewDecision = body.data.decision;
    const now = new Date().toISOString();
    getDb()
      .prepare(
        `INSERT INTO event_match_reviews
           (canonical_event_id, decision, reviewer, note, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, decision, body.data.reviewer ?? 'operator', body.data.note ?? null, now);

    const updated = pipeline.applyEventReview(id, decision, body.data.note ?? null);
    if (updated) {
      getDb()
        .prepare(
          'UPDATE events SET review_status = ?, confidence = ?, match_reason = ?, updated_at = ? WHERE id = ?',
        )
        .run(updated.reviewStatus, updated.confidence, updated.matchReason, updated.updatedAt, id);
    }
    return ok(reply, updated);
  });

  // ------------------------------------------------------------------ odds
  app.get('/api/odds', async (request, reply) => {
    const query = z
      .object({
        eventId: z.string().optional(),
        source: sourceIdSchema.optional(),
        marketType: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(500).default(200),
        offset: z.coerce.number().int().min(0).default(0),
      })
      .safeParse(request.query);

    if (!query.success) return fail(reply, 400, 'Invalid query', query.error.flatten());

    let odds = pipeline.snapshot().quotes;
    if (query.data.eventId) odds = odds.filter((q) => q.canonicalEventId === query.data.eventId);
    if (query.data.source) odds = odds.filter((q) => q.sourceId === query.data.source);

    const { limit, offset } = query.data;
    return ok(reply, odds.slice(offset, offset + limit), {
      meta: { total: odds.length, limit, offset },
    });
  });

  // ------------------------------------------------------------ arbitrage
  app.get('/api/arbitrage', async (request, reply) => {
    const query = z
      .object({
        source: sourceIdSchema.optional(),
        minRoi: z.coerce.number().optional(),
        sort: z.enum(['roi', 'freshness', 'confidence']).default('roi'),
        // The UI filters client-side so the ROI slider can go negative; it needs
        // the whole set, not just the top page.
        limit: z.coerce.number().int().min(1).max(2000).default(60),
        offset: z.coerce.number().int().min(0).default(0),
      })
      .safeParse(request.query);

    if (!query.success) return fail(reply, 400, 'Invalid query', query.error.flatten());

    let items = pipeline.snapshot().opportunities;

    if (query.data.source) {
      items = items.filter((o) => o.legs.some((l) => l.sourceId === query.data.source));
    }
    if (query.data.minRoi !== undefined) {
      items = items.filter((o) => o.grossRoiPercent >= query.data.minRoi!);
    }

    /*
     * The default ROI sort must agree with the engine: an implausible mixed
     * basket (usually two different markets) is kept but pushed to the bottom
     * instead of heading the list as a double-digit headline.
     */
    const effectiveRoi = (o: (typeof items)[number]): number =>
      o.netRoiPercent ?? o.grossRoiPercent;
    const implausible = (o: (typeof items)[number]): boolean => {
      const mixed = o.legs.some((l) => l.oddsType === 'contract_price')
        && o.legs.some((l) => l.oddsType !== 'contract_price');
      return mixed && effectiveRoi(o) > config.engine.mixedMaxPlausibleRoiPercent;
    };

    const sorted = [...items].sort((a, b) => {
      if (query.data.sort === 'freshness') {
        return (a.oldestLegAgeSeconds ?? 0) - (b.oldestLegAgeSeconds ?? 0);
      }
      if (query.data.sort === 'confidence') return b.confidence - a.confidence;
      const rank = Number(implausible(a)) - Number(implausible(b));
      if (rank !== 0) return rank;
      return effectiveRoi(b) - effectiveRoi(a);
    });

    const { limit, offset } = query.data;
    return ok(reply, sorted.slice(offset, offset + limit), {
      meta: {
        total: sorted.length,
        limit,
        offset,
        sort: query.data.sort,
        /*
         * Thresholds the UI must apply itself: it sorts and filters the whole
         * set client-side, so it needs the same floors the server enforces.
         */
        thresholds: {
          minPredictionMarketVolumeUsd: config.engine.minPredictionMarketVolumeUsd,
          requirePredictionVolume: config.engine.requirePredictionVolume,
          mixedMaxPlausibleRoiPercent: config.engine.mixedMaxPlausibleRoiPercent,
        },
      },
    });
  });

  app.get('/api/arbitrage/:id', async (request, reply) => {
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    if (!params.success) return fail(reply, 400, 'Invalid id');

    const found = pipeline.snapshot().opportunities.find((o) => o.id === params.data.id);
    if (!found) return fail(reply, 404, `Opportunity ${params.data.id} not found`);

    const event = pipeline.snapshot().events.find((e) => e.id === found.canonicalEventId);

    return ok(reply, {
      ...found,
      event,
      // The inputs behind every number, so the result can be checked by hand.
      calculation: {
        formula: 'S = sum(cost per unit payout); bookmaker: 1/K, contract: price/payout; gross ROI = (1/S - 1) * 100',
        legs: found.legs.map((l) => ({
          source: l.sourceId,
          outcome: l.outcomeLabel,
          value: l.quote,
          oddsType: l.oddsType,
          inverseOdds: l.decimalOdds ? Number((1 / l.decimalOdds).toFixed(6)) : null,
          stake: l.stake,
        })),
      },
    });
  });

  // --------------------------------------------------------------- history
  app.get('/api/history', async (request, reply) => {
    const query = z
      .object({
        outcomeId: z.string().optional(),
        source: sourceIdSchema.optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
      })
      .safeParse(request.query);

    if (!query.success) return fail(reply, 400, 'Invalid query', query.error.flatten());

    const db = getDb();
    const { limit } = query.data;

    let sql =
      'SELECT quote_id, source_id, outcome_id, decimal_odds, contract_price, observed_at FROM odds_quote_history';
    const params: string[] = [];
    const where: string[] = [];

    if (query.data.outcomeId) {
      where.push('outcome_id = ?');
      params.push(query.data.outcomeId);
    }
    if (query.data.source) {
      where.push('source_id = ?');
      params.push(query.data.source);
    }
    if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
    sql += ' ORDER BY recorded_at DESC, id DESC LIMIT ?';
    params.push(String(limit));

    const rows = db.prepare(sql).all(...params);

    return ok(reply, rows, { meta: { count: rows.length } });
  });

  // ----------------------------------------------------------------- stats
  app.get('/api/stats', async (_request, reply) => {
    const state = pipeline.snapshot();
    const health = pipeline.sourceHealth();

    /*
     * COUNT(*) over the current-state and history tables is a full scan and
     * used to take seconds while a cycle was running. The live numbers come
     * from memory; the persisted history count is cached for a minute.
     */
    const counts = {
      events: state.events.length,
      quotes: state.quotes.length,
      historyRows: historyRowCount(),
      opportunities: state.opportunities.length,
    };

    return ok(reply, {
      ...counts,
      current: {
        quotes: state.quotes.length,
        events: state.events.length,
        opportunities: state.opportunities.length,
      },
      lastRun: state.lastRun,
      counters: metrics.snapshot(),
      sources: {
        total: health.length,
        connected: health.filter((h) => h.status === 'connected').length,
        demo: health.filter((h) => h.isDemo).length,
        degraded: health.filter((h) => h.status === 'degraded').length,
        disconnected: health.filter((h) => h.status === 'disconnected').length,
      },
      retentionHours: config.scheduler.retentionHours,
      /*
       * The engine's active switches, so an empty list can be explained without
       * guessing: "0 rows" is expected when diagnostics are off and nothing is
       * profitable right now, and a bug otherwise.
       */
      engine: {
        includeNonArbitrage: config.engine.includeNonArbitrage,
        diagnosticFloorRoiPercent: config.engine.diagnosticFloorRoiPercent,
        minGrossRoiPercent: config.engine.minGrossRoiPercent,
        requirePredictionVolume: config.engine.requirePredictionVolume,
        minPredictionMarketVolumeUsd: config.engine.minPredictionMarketVolumeUsd,
        requireLiquidity: config.engine.requireLiquidity,
        depthProbeUsd: config.engine.depthProbeUsd,
      },
    });
  });

  /**
   * Trigger a cycle immediately. `force` bypasses the per-source rate limit so
   * an operator pressing the button always gets fresh numbers instead of an
   * empty, rate-limited no-op.
   */
  app.post('/api/run', async (_request, reply) => {
    if (config.collectors.mode === 'hub') {
      const sources = SNAPSHOT_SOURCES.filter((source) => config.enabledSources.includes(source));
      requestCollectorRefresh(sources);
      return ok(reply, { requested: sources, message: 'Workers will refresh independently.' });
    }
    const stats = await pipeline.run({ force: true });
    if (!stats) {
      return fail(reply, 409, 'A pipeline cycle is already running.');
    }
    return ok(reply, stats);
  });

  // ------------------------------------------------------------ maintenance
  app.post('/api/maintenance/prune', async (_request, reply) => {
    const removed = pruneHistory();
    return ok(reply, { removedHistoryRows: removed });
  });

  // ------------------------------------------------------------------ SSE
  /**
   * Hard cap on bytes buffered for one SSE client. Above this the client is
   * clearly not reading (a paused tab keeps the socket open), and buffering
   * more is how a stream turns into a heap limit crash.
   */
  const SSE_MAX_BUFFERED_BYTES = Number(process.env.SSE_MAX_BUFFERED_BYTES ?? 4_194_304);

  app.get('/api/stream', (request, reply) => {
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    const send = (event: string, data: unknown) => {
      reply.raw.write(`event: ${event}\n`);
      reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    send('snapshot', {
      opportunities: pipeline.snapshot().opportunities,
      sources: pipeline.sourceHealth(),
      lastRun: pipeline.snapshot().lastRun,
    });

    /*
     * `pipeline.emit()` fires both when a run STARTS and when it finishes, so a
     * naive subscription would clear the client's "streaming" indicator on
     * every cycle start. We suppress any frame whose payload is byte-identical
     * to the previous one and only announce real changes.
     */
    let lastPayload = '';

    const push = (event: string) => {
      /*
       * A client that stops reading (a sleeping laptop, a backgrounded tab)
       * makes Node buffer every frame in the socket. The backend died overnight
       * with a full V8 heap, so a stalled stream is not allowed to accumulate
       * without bound: past the limit the frame is dropped - the client gets a
       * fresh snapshot on the next cycle anyway.
       */
      if (reply.raw.writableLength > SSE_MAX_BUFFERED_BYTES) return;
      const payload = JSON.stringify({
        opportunities: pipeline.snapshot().opportunities,
        sources: pipeline.sourceHealth(),
        lastRun: pipeline.snapshot().lastRun,
      });
      if (event === 'update' && payload === lastPayload) return;
      lastPayload = payload;
      send(event, JSON.parse(payload));
    };

    push('snapshot');

    const unsubscribe = pipeline.onUpdate(() => push('update'));

    // Comment frames keep intermediaries from closing an idle connection.
    const heartbeat = setInterval(() => reply.raw.write(': ping\n\n'), 20_000);

    request.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  return app;
}
