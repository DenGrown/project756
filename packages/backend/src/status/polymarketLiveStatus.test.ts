import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from '../db/index.js';
import type { CanonicalEventKind, CanonicalEventStatus } from './eventStatus.js';
import {
  getCanonicalEvent,
  upsertCanonicalEvent,
  upsertCanonicalEventRef,
} from './canonicalRegistry.js';
import {
  PolymarketLiveStatusReader,
  buildPolymarketLiveStatusView,
  isCanonicalStatusFresh,
  resolveCanonicalLiveStatus,
} from './polymarketLiveStatus.js';
import { applyPolymarketSportsFrames } from './polymarketSportsApply.js';
import type { PolymarketSportsFrame } from './polymarketSports.js';

const NOW = new Date('2026-11-05T12:00:00.000Z');
const PAST = '2026-11-05T11:00:00.000Z';
const FUTURE = '2026-11-05T13:00:00.000Z';
const MAX_AGE_MS = 10 * 60_000;

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  runMigrations(db);
});

afterEach(() => {
  db.close();
});

function seedEvent(input: {
  gameId: string;
  kind?: CanonicalEventKind;
  status?: CanonicalEventStatus;
  statusSource?: string | null;
  statusUpdatedAt?: string | null;
  scheduledStartAt?: string | null;
}): string {
  const id = `polymarket:${input.gameId}`;
  upsertCanonicalEvent({
    id,
    sport: 'esports',
    kind: input.kind ?? 'match',
    title: 'Alpha vs Beta',
    league: 'Test League',
    scheduledStartAt: input.scheduledStartAt ?? PAST,
    status: input.status ?? 'scheduled',
    statusSource: input.statusSource === undefined ? null : input.statusSource,
    statusUpdatedAt: input.statusUpdatedAt ?? null,
    createdAt: '2026-11-05T10:00:00.000Z',
    updatedAt: '2026-11-05T10:00:00.000Z',
  }, db, NOW);
  upsertCanonicalEventRef({
    canonicalEventId: id,
    provider: 'polymarket',
    externalEventId: input.gameId,
  }, db, NOW);
  return id;
}

function resolve(gameId: string | null, eventId = 'gamma-event-1', options: {
  enabled?: boolean;
  maxAgeMs?: number;
} = {}) {
  const view = buildPolymarketLiveStatusView(NOW, db, {
    enabled: options.enabled ?? true,
    maxAgeMs: options.maxAgeMs ?? MAX_AGE_MS,
  });
  return resolveCanonicalLiveStatus(view, { gameId, externalEventId: eventId, now: NOW });
}

describe('Polymarket canonical live status resolver', () => {
  it('finds a live event even when it sorts beyond the old 5,000-row view limit', () => {
    // Regression: the view used to stop at 5,000 canonical events, so a live
    // fixture whose scheduled start sorted last was invisible to the gate.
    for (let index = 0; index < 5_005; index += 1) {
      seedEvent({
        gameId: `filler-${index}`,
        scheduledStartAt: PAST,
      });
    }
    seedEvent({
      gameId: 'game-late-live',
      status: 'running',
      statusSource: 'polymarket-sports-ws',
      statusUpdatedAt: NOW.toISOString(),
      scheduledStartAt: '2026-11-05T11:30:00.000Z',
    });

    const view = buildPolymarketLiveStatusView(NOW, db, {
      enabled: true,
      maxAgeMs: MAX_AGE_MS,
    });
    expect(view.totalEvents).toBeGreaterThan(5_000);
    expect(view.freshProviderStatusCount).toBeGreaterThan(0);
    expect(resolve('game-late-live').live).toBe(true);
  });

  it('rejects a provider-running fixture whose scheduled start is still in the future', () => {
    seedEvent({
      gameId: 'game-future',
      status: 'running',
      statusSource: 'polymarket-sports-ws',
      statusUpdatedAt: NOW.toISOString(),
      scheduledStartAt: FUTURE,
    });

    const decision = resolve('game-future');
    expect(decision.live).toBe(false);
    expect(decision.status).toBe('running');
    expect(decision.reason).toMatch(/scheduled start .* future/i);
  });

  it('accepts a delayed match with a past start and fresh provider status running', () => {
    seedEvent({
      gameId: 'game-delayed',
      status: 'running',
      statusSource: 'polymarket-sports-ws',
      statusUpdatedAt: NOW.toISOString(),
      scheduledStartAt: PAST,
    });

    const decision = resolve('game-delayed');
    expect(decision.live).toBe(true);
    expect(decision.kind).toBe('match');
    expect(decision.status).toBe('running');
    expect(decision.providerSourced).toBe(true);
    expect(decision.fresh).toBe(true);
    expect(decision.reason).toMatch(/reports the match as running/i);
  });

  it('never treats finished, canceled, postponed, paused or non-match events as live', () => {
    const cases: Array<{
      gameId: string;
      status: CanonicalEventStatus;
      kind?: CanonicalEventKind;
    }> = [
      { gameId: 'game-finished', status: 'finished' },
      { gameId: 'game-canceled', status: 'canceled' },
      { gameId: 'game-postponed', status: 'postponed' },
      { gameId: 'game-paused', status: 'paused' },
      { gameId: 'game-outright', status: 'running', kind: 'outright' },
      { gameId: 'game-future', status: 'running', kind: 'future' },
    ];

    for (const entry of cases) {
      seedEvent({
        gameId: entry.gameId,
        kind: entry.kind,
        status: entry.status,
        statusSource: 'polymarket-sports-ws',
        statusUpdatedAt: NOW.toISOString(),
        scheduledStartAt: PAST,
      });
      const decision = resolve(entry.gameId);
      expect(decision.live, entry.gameId).toBe(false);
      expect(decision.reason, entry.gameId).toBeTruthy();
    }
  });

  it('rejects schedule-sourced, stale, unknown and disabled status rows', () => {
    seedEvent({
      gameId: 'game-schedule',
      status: 'running',
      statusSource: 'schedule',
      statusUpdatedAt: NOW.toISOString(),
    });
    seedEvent({
      gameId: 'game-stale',
      status: 'running',
      statusSource: 'polymarket-sports-ws',
      statusUpdatedAt: '2026-11-05T10:00:00.000Z',
    });

    const schedule = resolve('game-schedule');
    expect(schedule.live).toBe(false);
    expect(schedule.status).toBeNull();
    expect(schedule.providerSourced).toBe(false);

    const stale = resolve('game-stale');
    expect(stale.live).toBe(false);
    expect(stale.status).toBeNull();
    expect(stale.fresh).toBe(false);
    expect(stale.reason).toMatch(/stale/i);

    const unknown = resolve('game-missing');
    expect(unknown.live).toBe(false);
    expect(unknown.status).toBeNull();
    expect(unknown.reason).toMatch(/No canonical Polymarket event\/ref/i);

    const disabled = resolve('game-stale', 'gamma-event-1', { enabled: false });
    expect(disabled.live).toBe(false);
    expect(disabled.status).toBeNull();
    expect(disabled.reason).toMatch(/EVENT_STATUS_ENABLED=false/);
  });

  it('requires a parseable, non-future and inside-window observation time', () => {
    expect(isCanonicalStatusFresh(NOW.toISOString(), NOW, MAX_AGE_MS)).toBe(true);
    expect(isCanonicalStatusFresh('2026-11-05T11:55:00.000Z', NOW, MAX_AGE_MS)).toBe(true);
    expect(isCanonicalStatusFresh('2026-11-05T11:49:59.999Z', NOW, MAX_AGE_MS)).toBe(false);
    expect(isCanonicalStatusFresh(FUTURE, NOW, MAX_AGE_MS)).toBe(false);
    expect(isCanonicalStatusFresh(null, NOW, MAX_AGE_MS)).toBe(false);
    expect(isCanonicalStatusFresh('not-a-date', NOW, MAX_AGE_MS)).toBe(false);
  });

  it('keeps a quiet live match fresh when the same provider frame repeats', () => {
    seedEvent({
      gameId: 'game-quiet',
      status: 'running',
      statusSource: 'polymarket-sports-ws',
      statusUpdatedAt: '2026-11-05T11:50:00.000Z',
    });
    const frame: PolymarketSportsFrame = {
      gameId: 'game-quiet',
      leagueAbbreviation: null,
      homeTeam: 'Alpha',
      awayTeam: 'Beta',
      status: 'running',
      score: '1-0',
      period: '2',
      live: true,
      ended: false,
      raw: {},
    };

    const first = applyPolymarketSportsFrames([frame], db, NOW);
    expect(first.updated).toBe(1);
    const later = new Date(NOW.getTime() + 5 * 60_000);
    const second = applyPolymarketSportsFrames([frame], db, later);
    expect(second.unchanged).toBe(1);
    expect(getCanonicalEvent('polymarket:game-quiet', db)?.statusUpdatedAt)
      .toBe(later.toISOString());

    const view = buildPolymarketLiveStatusView(later, db, {
      enabled: true,
      maxAgeMs: MAX_AGE_MS,
    });
    const decision = resolveCanonicalLiveStatus(view, {
      gameId: 'game-quiet',
      externalEventId: 'gamma-event-1',
      now: later,
    });
    expect(decision.fresh).toBe(true);
    expect(decision.live).toBe(true);
  });

  it('reports an honest no-live snapshot for an empty or stale registry', () => {
    const emptyReader = new PolymarketLiveStatusReader({
      db,
      enabled: true,
      maxAgeMs: MAX_AGE_MS,
      cacheMs: 0,
    });
    const empty = emptyReader.snapshot(NOW);
    expect(empty.statusFresh).toBe(false);
    expect(empty.liveMatchCount).toBe(0);
    expect(empty.reason).toMatch(/registry is empty/i);

    seedEvent({
      gameId: 'game-stale-only',
      status: 'running',
      statusSource: 'polymarket-sports-ws',
      statusUpdatedAt: '2026-11-05T10:00:00.000Z',
    });
    const staleReader = new PolymarketLiveStatusReader({
      db,
      enabled: true,
      maxAgeMs: MAX_AGE_MS,
      cacheMs: 0,
    });
    const stale = staleReader.snapshot(NOW);
    expect(stale.statusFresh).toBe(false);
    expect(stale.liveMatchCount).toBe(0);
    expect(stale.reason).toMatch(/No fresh provider status/i);
  });
});
