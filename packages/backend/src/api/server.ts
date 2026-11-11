import Fastify from 'fastify';
import cors from '@fastify/cors';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pipeline } from '../pipeline.js';
import type { ArbitrageOpportunity, SourceId } from '../domain/types.js';
import { repriceSizeCheckAtBankroll } from '../engine/depth.js';
import { buildFiftyFiftyScenario } from '../engine/fiftyFifty.js';
import {
  downsampleHistory,
} from '../storage/opportunityHistory.js';
import { queryOpportunityHistory } from '../storage/opportunityHistoryStore.js';
import { config } from '../config.js';
import { log, metrics } from '../monitoring/logger.js';
import { getDb, pruneHistory, pruneArbitrageHistory } from '../db/index.js';
import { requestCollectorRefresh, SNAPSHOT_SOURCES, snapshotStatus, liveSnapshotStatus } from '../collectors/snapshots.js';
import type { CollectorSupervisor } from '../collectors/supervisor.js';
import { diffRows, fingerprintOpportunity, type RowFingerprintState } from './streamDelta.js';
import type { MatchReviewDecision } from '../matching/eventMatcher.js';
import { getUsdRubRate } from '../rates/usdRub.js';
import { esportsOnly } from '../normalization/sports.js';
import { referralLinks } from '../referrals.js';
import { buildLiveStatusForPipeline } from '../status/liveStatus.js';
import {
  attachAuthContext,
  authenticateToken,
  clearSessionCookie,
  csrfValid,
  getAuthContext,
  isAdmin,
  localAdminToken,
  login,
  revokeSession,
  sessionTokenFromRequest,
  setSessionCookie,
  setUserVenues,
} from '../auth.js';

/**
 * HTTP API.
 *
 * Every response has a stable envelope, every query parameter is validated,
 * and errors are shaped consistently. Live updates are delivered over SSE,
 * which needs no client library and survives proxies cleanly.
 */

const sourceIdSchema = z.enum([
  '1win',
  '500casino',
  'polymarket',
  'kalshi',
  'melbet',
  'pinnacle',
  'bcgame',
  'betboom',
  'cloudbet',
  'riobet',
  'duel',
  'roobet',
  'olimpbet',
  'pari',
  'fonbet',
  'shuffle',
  'stake',
  'winline',
  'zenit',
  'vbet',
]);

const paginationSchema = z.object({  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

/** Optional per-request bankroll for cumulative-depth ROI. */
const bankrollSchema = z.coerce.number().min(1).max(10_000_000).optional();

/**
 * Recompute the contract ladder at the operator's bankroll. The opportunity
 * object already carries the published ask levels and the execution inputs, so
 * this does not require re-running the whole engine or the network collectors.
 */
function repriceOpportunity(
  opportunity: ArbitrageOpportunity,
  bankrollUsd: number | undefined,
): ArbitrageOpportunity {
  if (bankrollUsd === undefined) return opportunity;
  const check = opportunity.sizeCheck;
  if (!check) return opportunity;
  const contractLeg = opportunity.legs.find(
    (leg) => leg.oddsType === 'contract_price' && leg.sourceId === check.sourceId,
  );
  const levels = contractLeg?.askLevels?.length
    ? contractLeg.askLevels
    : typeof check.topAskPrice === 'number' && typeof check.topAskSize === 'number'
      ? [{ price: check.topAskPrice, size: check.topAskSize }]
      : [];
  if (levels.length === 0) return opportunity;
  const repriced = repriceSizeCheckAtBankroll(check, levels, bankrollUsd);
  return repriced ? { ...opportunity, sizeCheck: repriced } : opportunity;
}

/**
 * Scoped payload for an open detail. It is deliberately separate from the
 * public feed: a pinned row that was never already visible must not leak into
 * `/api/arbitrage` or `/api/stream`. A row that was visible before may stay on
 * the feed through normal sticky tracking, not because it was pinned.
 */
function detailPayload(
  pipeline: Pipeline,
  id: string,
  bankrollUsd: number | undefined,
  now: Date = new Date(),
) {
  const snapshot = pipeline.pinnedDetail(id, now);
  if (!snapshot) return null;
  const opportunity = repriceOpportunity(snapshot.opportunity, bankrollUsd);
  const event = pipeline.snapshot().events.find(
    (candidate) => candidate.id === opportunity.canonicalEventId,
  ) ?? snapshot.event ?? null;
  return {
    opportunity,
    event,
    pinned: true,
    stale: snapshot.stale,
    pinnedAt: snapshot.pinnedAt,
    updatedAt: snapshot.updatedAt,
    eventFinished: snapshot.eventFinished,
    bankrollUsd: bankrollUsd ?? config.engine.defaultBudget,
    fiftyFifty: buildFiftyFiftyScenario(opportunity, event),
  };
}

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

/** A local script may use the machine token; browsers use an admin session. */
function tokenAuthorized(request: FastifyRequest): boolean {
  const token = localAdminToken();
  if (!token) return false;
  const supplied = request.headers['x-admin-token'];
  return typeof supplied === 'string' && supplied === token;
}

function adminAuthorized(request: FastifyRequest): boolean {
  return isAdmin(getAuthContext(request)) || tokenAuthorized(request);
}

function pathOf(request: FastifyRequest): string {
  return request.url.split('?')[0] ?? request.url;
}

function isUnsafeMethod(method: string): boolean {
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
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
   * Authentication boundary:
   *   - health and login are public;
   *   - every other API route needs a user session (cookie or bearer);
   *   - the local machine token is accepted for status.cmd/operator scripts;
   *   - unsafe requests additionally need the session's CSRF token.
   */
  app.addHook('onRequest', async (request, reply) => {
    const path = pathOf(request);
    if (!path.startsWith('/api/')) return;
    if (path === '/api/health' || path === '/api/auth/login') return;
    if (tokenAuthorized(request)) return;

    const context = authenticateToken(sessionTokenFromRequest(request));
    if (!context) {
      return fail(reply, 401, 'Authentication required');
    }
    attachAuthContext(request, context);

    if (isUnsafeMethod(request.method) && !csrfValid(request, context)) {
      return fail(reply, 403, 'CSRF token is required');
    }
  });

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

  // ------------------------------------------------------------------ auth
  app.post('/api/auth/login', async (request, reply) => {
    const body = z.object({
      username: z.string().trim().min(1).max(64),
      password: z.string().min(1).max(256),
    }).safeParse(parseJsonBody(request.body));
    if (!body.success) return fail(reply, 400, 'Invalid credentials payload');

    try {
      const result = await login(
        body.data.username,
        body.data.password,
        request.ip,
        typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : null,
      );
      setSessionCookie(reply, result.token);
      return ok(reply, {
        user: result.user,
        csrfToken: result.csrfToken,
        expiresAt: result.expiresAt,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Login failed';
      return fail(reply, 401, message);
    }
  });

  app.get('/api/auth/me', async (request, reply) => {
    const context = getAuthContext(request);
    if (!context) return fail(reply, 401, 'Authentication required');
    return ok(reply, {
      user: context.user,
      csrfToken: context.csrfToken,
      expiresAt: context.expiresAt,
    });
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const context = getAuthContext(request);
    if (context) revokeSession(context.sessionId, context.user.id);
    clearSessionCookie(reply);
    return ok(reply, { loggedOut: true });
  });

  app.put('/api/auth/venues', async (request, reply) => {
    const context = getAuthContext(request)!;
    const body = z.object({
      sources: z.array(z.string().trim().min(1).max(64)).max(50),
      onboarded: z.boolean().default(true),
    }).safeParse(parseJsonBody(request.body));
    if (!body.success) return fail(reply, 400, 'Invalid venue selection');
    const user = body.data.onboarded
      ? setUserVenues(context.user.id, body.data.sources, context.user.id)
      : context.user;
    return ok(reply, {
      user,
      csrfToken: context.csrfToken,
      expiresAt: context.expiresAt,
    });
  });

  app.get('/api/referrals', async (_request, reply) => ok(reply, referralLinks()));

  // ----------------------------------------------------------------- rates
  app.get('/api/rates', async (_request, reply) => {
    const rate = await getUsdRubRate();
    if (!rate) return fail(reply, 503, 'USD/RUB rate is unavailable');
    return ok(reply, rate);
  });

  // --------------------------------------------------------------- sources
  /*
   * Safe catalog for every authenticated client: the enabled venues and their
   * display metadata only. This is deliberately separate from /api/sources,
   * which stays admin-only: health, errors, URLs, credentials and collector
   * internals must never leak through the normal-user API.
   */
  app.get('/api/sources/catalog', async (_request, reply) => {
    const catalog = [...new Set(config.enabledSources)].map((sourceId) => {
      const adapter = pipeline.registry.get(sourceId as SourceId);
      return {
        sourceId,
        displayName: adapter?.displayName ?? sourceId,
        kind: adapter?.kind ?? null,
      };
    });
    return ok(reply, catalog, { meta: { total: catalog.length } });
  });

  app.get('/api/sources', async (request, reply) => {
    if (!adminAuthorized(request)) return fail(reply, 403, 'Admin access required');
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

  app.get('/api/collectors', async (request, reply) => {
    if (!adminAuthorized(request)) return fail(reply, 403, 'Admin access required');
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

  app.get('/api/collectors/live', async (request, reply) => {
    if (!adminAuthorized(request)) return fail(reply, 403, 'Admin access required');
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
    if (!adminAuthorized(request)) {
      return fail(reply, 403, 'Admin token is required for collector restart.');
    }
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

  // ------------------------------------------------------------ live status
  /*
   * Explicit live contract. It is authenticated by the global API hook and
   * always answers in UTC. With EVENT_STATUS_ENABLED=false (the default) it
   * reports disabled; with the flag on but no fresh provider-backed running
   * event it reports no_live/degraded rather than inventing rows. The Phase 3
   * gating fields are observational here; they never add a quote by themselves.
   */
  app.get('/api/live/status', async (_request, reply) => {
    const status = buildLiveStatusForPipeline(pipeline, new Date());
    return ok(reply, status);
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
    if (!adminAuthorized(request)) return fail(reply, 403, 'Admin access required');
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
        // Selected operator bankroll; the server default applies when omitted.
        bankroll: bankrollSchema,
      })
      .safeParse(request.query);

    if (!query.success) return fail(reply, 400, 'Invalid query', query.error.flatten());

    let items = pipeline.snapshot().opportunities;
    if (query.data.bankroll !== undefined) {
      items = items.map((opportunity) => repriceOpportunity(opportunity, query.data.bankroll));
    }

    if (query.data.source) {
      items = items.filter((o) => o.legs.some((l) => l.sourceId === query.data.source));
    }
    if (query.data.minRoi !== undefined) {
      items = items.filter((o) => o.grossRoiPercent >= query.data.minRoi!);
    }

    /*
     * The default order is the displayed ROI, highest first. The engine still
     * flags a mixed basket as preliminary on the card; it must not be hidden
     * below a 0% row merely because its edge looks implausibly large.
     */
    const effectiveRoi = (o: (typeof items)[number]): number =>
      o.netRoiPercent ?? o.grossRoiPercent;

    const sorted = [...items].sort((a, b) => {
      if (query.data.sort === 'freshness') {
        return (a.oldestLegAgeSeconds ?? 0) - (b.oldestLegAgeSeconds ?? 0);
      }
      if (query.data.sort === 'confidence') return b.confidence - a.confidence;
      return effectiveRoi(b) - effectiveRoi(a);
    });

    const { limit, offset } = query.data;
    return ok(reply, sorted.slice(offset, offset + limit), {
      meta: {
        total: sorted.length,
        limit,
        offset,
        sort: query.data.sort,
        bankrollUsd: query.data.bankroll ?? config.engine.defaultBudget,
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
    const query = z.object({ bankroll: bankrollSchema }).safeParse(request.query);
    if (!query.success) return fail(reply, 400, 'Invalid query', query.error.flatten());

    const found = pipeline.snapshot().opportunities.find((o) => o.id === params.data.id);
    if (!found) return fail(reply, 404, `Opportunity ${params.data.id} not found`);

    const opportunity = repriceOpportunity(found, query.data.bankroll);
    const event = pipeline.snapshot().events.find((e) => e.id === opportunity.canonicalEventId);

    return ok(reply, {
      ...opportunity,
      event,
      bankrollUsd: query.data.bankroll ?? config.engine.defaultBudget,
      // The inputs behind every number, so the result can be checked by hand.
      calculation: {
        formula: 'S = sum(cost per unit payout); bookmaker: 1/K, contract: price/payout; gross ROI = (1/S - 1) * 100',
        legs: opportunity.legs.map((l) => ({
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

  // -------------------------------------------------- pinned detail (scoped)
  /**
   * Opening a detail pins its exact id. From then on the engine rebuilds that
   * row even below the public ROI floor; the pin is removed on close. The pin
   * itself does not add the row to the stream; sticky tracking may keep an
   * already visible row there for a smooth update.
   */
  app.post('/api/arbitrage/:id/pin', async (request, reply) => {
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    if (!params.success) return fail(reply, 400, 'Invalid id');
    const query = z.object({
      bankroll: bankrollSchema,
      marketKey: z.string().trim().min(1).max(512).optional(),
      // Exact source/outcome/side signature from the client, used only when
      // the in-memory pin was lost on restart. Prevents a re-pin from silently
      // switching bookmakers within the same market family.
      legSignature: z.string().trim().min(1).max(2048).optional(),
    }).safeParse(request.query);
    if (!query.success) return fail(reply, 400, 'Invalid query', query.error.flatten());

    const pinned = pipeline.pinOpportunity(
      params.data.id,
      new Date(),
      query.data.marketKey,
      query.data.legSignature,
    );
    if (!pinned) {
      // A post-restart re-pin may only have produced a pending family pin. It
      // becomes a snapshot on the next engine cycle; the client keeps polling.
      const pendingPayload = detailPayload(pipeline, params.data.id, query.data.bankroll);
      if (pendingPayload) return ok(reply, pendingPayload);
      return fail(reply, 404, `Opportunity ${params.data.id} not found`);
    }
    const payload = detailPayload(pipeline, params.data.id, query.data.bankroll);
    if (!payload) return fail(reply, 404, `Opportunity ${params.data.id} not found`);
    return ok(reply, payload);
  });

  app.delete('/api/arbitrage/:id/pin', async (request, reply) => {
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    if (!params.success) return fail(reply, 400, 'Invalid id');
    const unpinned = pipeline.unpinOpportunity(params.data.id);
    return ok(reply, { id: params.data.id, unpinned });
  });

  app.get('/api/arbitrage/:id/detail', async (request, reply) => {
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    if (!params.success) return fail(reply, 400, 'Invalid id');
    const query = z.object({ bankroll: bankrollSchema }).safeParse(request.query);
    if (!query.success) return fail(reply, 400, 'Invalid query', query.error.flatten());
    const now = new Date();

    const pinned = detailPayload(pipeline, params.data.id, query.data.bankroll, now);
    if (pinned) return ok(reply, pinned);

    // Non-pinned fallback for a direct request: current positive rows only.
    const found = pipeline.snapshot().opportunities.find((o) => o.id === params.data.id);
    if (!found) return fail(reply, 404, `Opportunity ${params.data.id} not found`);
    const opportunity = repriceOpportunity(found, query.data.bankroll);
    const event = pipeline.snapshot().events.find((e) => e.id === opportunity.canonicalEventId) ?? null;
    return ok(reply, {
      opportunity,
      event,
      pinned: false,
      stale: false,
      pinnedAt: null,
      updatedAt: opportunity.updatedAt,
      eventFinished: false,
      bankrollUsd: query.data.bankroll ?? config.engine.defaultBudget,
      fiftyFifty: buildFiftyFiftyScenario(opportunity, event),
    });
  });

  // ------------------------------------------------------ opportunity history
  const historyWindowSchema = z.enum(['5m', '15m', '1h', 'all']).default('15m');
  const historyWindowMs: Record<Exclude<z.infer<typeof historyWindowSchema>, 'all'>, number> = {
    '5m': 5 * 60_000,
    '15m': 15 * 60_000,
    '1h': 60 * 60_000,
  };

  app.get('/api/arbitrage/:id/history', async (request, reply) => {
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    if (!params.success) return fail(reply, 400, 'Invalid id');
    const query = z.object({ window: historyWindowSchema }).safeParse(request.query);
    if (!query.success) return fail(reply, 400, 'Invalid query', query.error.flatten());

    const window = query.data.window;
    const since = window === 'all'
      ? null
      : new Date(Date.now() - historyWindowMs[window]);
    const rows = queryOpportunityHistory(params.data.id, since);
    const points = downsampleHistory(rows, 300);
    return ok(reply, {
      opportunityId: params.data.id,
      window,
      points,
      total: points.length,
      sampledFrom: rows.length,
    });
  });

  // --------------------------------------------------------------- history
  app.get('/api/history', async (request, reply) => {
    if (!adminAuthorized(request)) return fail(reply, 403, 'Admin access required');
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
  app.get('/api/stats', async (request, reply) => {
    if (!adminAuthorized(request)) return fail(reply, 403, 'Admin access required');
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
      sports: {
        enabled: config.sports.enabled,
        esportsOnly: esportsOnly(config.sports.enabled),
      },
      engine: {
        includeNonArbitrage: config.engine.includeNonArbitrage,
        diagnosticFloorRoiPercent: config.engine.diagnosticFloorRoiPercent,
        minGrossRoiPercent: config.engine.minGrossRoiPercent,
        requirePredictionVolume: config.engine.requirePredictionVolume,
        minPredictionMarketVolumeUsd: config.engine.minPredictionMarketVolumeUsd,
        requireLiquidity: config.engine.requireLiquidity,
        depthProbeUsd: config.engine.depthProbeUsd,
        assumeUniversalDepth: config.engine.assumeUniversalDepth,
        universalDepthUsd: config.engine.universalDepthUsd,
      },
    });
  });

  /**
   * Trigger a cycle immediately. `force` bypasses the per-source rate limit so
   * an operator pressing the button always gets fresh numbers instead of an
   * empty, rate-limited no-op.
   */
  app.post('/api/run', async (request, reply) => {
    if (!config.server.allowManualRun) {
      return fail(reply, 403, 'Manual cycle runs are disabled; the scheduler refreshes automatically.');
    }
    if (!adminAuthorized(request)) {
      return fail(reply, 403, 'Admin token is required for manual cycle runs.');
    }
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
  app.post('/api/maintenance/prune', async (request, reply) => {
    if (!adminAuthorized(request)) {
      return fail(reply, 403, 'Admin token is required for maintenance.');
    }
    const removed = pruneHistory();
    const removedArbitrageHistory = pruneArbitrageHistory();
    return ok(reply, { removedHistoryRows: removed, removedArbitrageHistoryRows: removedArbitrageHistory });
  });

  // ------------------------------------------------------------------ SSE
  /**
   * Hard cap on bytes buffered for one SSE client. Above this the client is
   * clearly not reading (a paused tab keeps the socket open), and buffering
   * more is how a stream turns into a heap limit crash.
   */
  const SSE_MAX_BUFFERED_BYTES = Number(process.env.SSE_MAX_BUFFERED_BYTES ?? 4_194_304);

  app.get('/api/stream', (request, reply) => {
    const query = z.object({ bankroll: bankrollSchema }).safeParse(request.query);
    const bankrollUsd = query.success ? query.data.bankroll : undefined;
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    const visibleSources = (): ReturnType<Pipeline['sourceHealth']> =>
      isAdmin(getAuthContext(request)) ? pipeline.sourceHealth() : [];
    const currentOpportunities = (state: ReturnType<Pipeline['snapshot']>): ArbitrageOpportunity[] => {
      const rows = state.opportunities;
      return bankrollUsd === undefined
        ? rows
        : rows.map((opportunity) => repriceOpportunity(opportunity, bankrollUsd));
    };

    let seq = 0;
    let baseSeq = 0;
    let needsSnapshot = true;
    let rows = new Map<string, RowFingerprintState>();
    let lastSeenAt = '';
    let lastSources = '';
    let lastRun = '';

    const writeFrame = (event: 'snapshot' | 'delta', data: unknown): void => {
      reply.raw.write(`event: ${event}\n`);
      reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    const push = (state: ReturnType<Pipeline['snapshot']>): void => {
      /*
       * A client that stops reading (sleeping laptop, backgrounded tab) makes
       * Node buffer every frame. Once the buffer is over the limit a delta can
       * no longer be trusted: force a full snapshot on the next successful push
       * instead of silently desynchronizing the client.
       */
      if (reply.raw.writableLength > SSE_MAX_BUFFERED_BYTES) {
        needsSnapshot = true;
        return;
      }

      const current = currentOpportunities(state);
      const sources = visibleSources();
      const seenAt = state.seenAt ?? state.lastRun?.finishedAt ?? new Date().toISOString();
      const sourcesJson = JSON.stringify(sources);
      const runJson = JSON.stringify(state.lastRun);

      if (needsSnapshot) {
        rows = new Map(current.map((row) => [row.id, {
          fingerprint: fingerprintOpportunity(row),
          row,
        }]));
        seq += 1;
        baseSeq = seq;
        lastSeenAt = seenAt;
        lastSources = sourcesJson;
        lastRun = runJson;
        needsSnapshot = false;
        writeFrame('snapshot', {
          protocol: 1,
          type: 'snapshot',
          seq,
          seenAt,
          opportunities: current,
          sources,
          lastRun: state.lastRun,
        });
        return;
      }

      const diff = diffRows(rows, current);
      const sourcesChanged = sourcesJson !== lastSources;
      const runChanged = runJson !== lastRun;
      if (
        diff.upserts.length === 0
        && diff.removes.length === 0
        && !sourcesChanged
        && !runChanged
        && seenAt === lastSeenAt
      ) {
        return;
      }

      const previousSeq = seq;
      seq += 1;
      rows = diff.next;
      lastSeenAt = seenAt;
      lastSources = sourcesJson;
      lastRun = runJson;
      writeFrame('delta', {
        protocol: 1,
        type: 'delta',
        seq,
        baseSeq: previousSeq,
        seenAt,
        upserts: diff.upserts,
        removes: diff.removes,
        sources,
        lastRun: state.lastRun,
      });
    };

    // Exactly one full snapshot per connection, then incremental deltas.
    push(pipeline.snapshot());
    const unsubscribe = pipeline.onUpdate(push);

    // Comment frames keep intermediaries from closing an idle connection.
    const heartbeat = setInterval(() => reply.raw.write(': ping\n\n'), 20_000);

    request.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  return app;
}
