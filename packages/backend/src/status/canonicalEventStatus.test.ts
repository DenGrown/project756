import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { CanonicalEvent, OddsQuote } from '../domain/types.js';
import { runMigrations } from '../db/index.js';
import {
  EventStatusValidationError,
  isCanonicalEventLive,
  type CanonicalEventInput,
} from './eventStatus.js';
import {
  findCanonicalEventByRef,
  getCanonicalEvent,
  listCanonicalEventRefs,
  syncCanonicalRegistry,
  updateCanonicalEventStatus,
  upsertCanonicalEvent,
  upsertCanonicalEventRef,
} from './canonicalRegistry.js';
import { buildLiveStatus, type LiveStatusProvider } from './liveStatus.js';
import {
  canonicalRefsForPolymarketQuote,
  pandascoreMatchIdFromGammaMetadata,
} from './polymarketRefs.js';

const NOW = new Date('2026-11-05T12:00:00.000Z');
const PAST = '2026-11-05T11:00:00.000Z';
const FUTURE = '2026-11-05T13:00:00.000Z';

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  runMigrations(db);
});

afterEach(() => {
  db.close();
});

function eventInput(overrides: Partial<CanonicalEventInput> = {}): CanonicalEventInput {
  return {
    id: 'evt-1',
    sport: 'esports',
    kind: 'match',
    title: 'Alpha vs Beta',
    league: 'Test League',
    scheduledStartAt: PAST,
    status: 'scheduled',
    createdAt: '2026-11-05T10:00:00.000Z',
    updatedAt: '2026-11-05T10:00:00.000Z',
    ...overrides,
  };
}

const connectedProviders: LiveStatusProvider[] = [
  {
    id: 'polymarket',
    displayName: 'Polymarket',
    configured: true,
    status: 'connected',
    reason: 'Reachable',
    lastSuccessAt: NOW.toISOString(),
    lastError: null,
  },
  {
    id: 'pandascore',
    displayName: 'PandaScore',
    configured: false,
    status: 'disabled',
    reason: 'PANDASCORE_TOKEN is empty',
    lastSuccessAt: null,
    lastError: null,
  },
];

describe('canonical event status storage', () => {
  it('normalizes offsets to canonical UTC ISO strings', () => {
    const stored = upsertCanonicalEvent({
      ...eventInput({ id: 'evt-utc' }),
      sport: 'Esports',
      scheduledStartAt: '2026-11-05T15:00:00+03:00',
      status: 'running',
      statusSource: 'Provider:Polymarket',
      statusUpdatedAt: '2026-11-05T15:05:00+03:00',
    }, db, NOW);

    expect(stored.sport).toBe('esports');
    expect(stored.scheduledStartAt).toBe('2026-11-05T12:00:00.000Z');
    expect(stored.statusUpdatedAt).toBe('2026-11-05T12:05:00.000Z');
    expect(stored.statusSource).toBe('provider:polymarket');
    expect(getCanonicalEvent('evt-utc', db)?.scheduledStartAt).toBe('2026-11-05T12:00:00.000Z');
  });

  it('rejects invalid status, kind, timestamps and unsourced updates', () => {
    expect(() => upsertCanonicalEvent(
      eventInput({ status: 'live' as never }),
      db,
      NOW,
    )).toThrow(EventStatusValidationError);

    expect(() => upsertCanonicalEvent(
      eventInput({ kind: 'series' as never }),
      db,
      NOW,
    )).toThrow(EventStatusValidationError);

    expect(() => upsertCanonicalEvent(
      eventInput({ scheduledStartAt: 'not-a-date' }),
      db,
      NOW,
    )).toThrow(EventStatusValidationError);

    const stored = upsertCanonicalEvent(eventInput(), db, NOW);
    expect(() => updateCanonicalEventStatus(stored.id, {
      status: 'running',
      statusSource: '   ',
    }, db, NOW)).toThrow(EventStatusValidationError);
    expect(() => updateCanonicalEventStatus(stored.id, {
      status: 'not-running' as never,
      statusSource: 'polymarket',
    }, db, NOW)).toThrow(EventStatusValidationError);
  });

  it('keeps the provider status when the descriptive shell is re-synced', () => {
    upsertCanonicalEvent(eventInput({ status: 'running', statusSource: 'polymarket' }), db, NOW);
    // A descriptive re-sync omits `status`; only an explicit status update may
    // replace provider-sourced state.
    const shell = eventInput();
    delete shell.status;
    delete shell.statusSource;
    delete shell.statusUpdatedAt;
    upsertCanonicalEvent({ ...shell, title: 'Alpha vs Beta (updated)' }, db, NOW);

    const stored = getCanonicalEvent('evt-1', db);
    expect(stored?.title).toBe('Alpha vs Beta (updated)');
    expect(stored?.status).toBe('running');
    expect(stored?.statusSource).toBe('polymarket');
  });
});

describe('canonical ref uniqueness', () => {
  it('upserts one row per provider/event/market and allows another market', () => {
    upsertCanonicalEvent(eventInput(), db, NOW);
    const ref = {
      canonicalEventId: 'evt-1',
      provider: 'Polymarket',
      externalEventId: 'gamma-event-1',
      externalMarketId: 'gamma-market-1',
    };
    upsertCanonicalEventRef(ref, db, NOW);
    upsertCanonicalEventRef(ref, db, NOW);
    expect(listCanonicalEventRefs(db, 'evt-1')).toHaveLength(1);

    upsertCanonicalEventRef({ ...ref, externalMarketId: 'gamma-market-2' }, db, NOW);
    expect(listCanonicalEventRefs(db, 'evt-1')).toHaveLength(2);

    upsertCanonicalEventRef({ ...ref, externalMarketId: null }, db, NOW);
    upsertCanonicalEventRef({ ...ref, externalMarketId: null }, db, NOW);
    const eventLevel = listCanonicalEventRefs(db, 'evt-1')
      .filter((row) => row.externalMarketId === null);
    expect(eventLevel).toHaveLength(1);

    // A provider event-id lookup works even when only market-level refs exist.
    expect(findCanonicalEventByRef('Polymarket', 'gamma-event-1', null, db)?.id).toBe('evt-1');
    expect(findCanonicalEventByRef('polymarket', 'gamma-event-1', 'gamma-market-2', db)?.id)
      .toBe('evt-1');
  });

  it('rejects a ref without an existing canonical event', () => {
    expect(() => upsertCanonicalEventRef({
      canonicalEventId: 'missing',
      provider: 'polymarket',
      externalEventId: 'gamma-event-1',
    }, db, NOW)).toThrow(/not found/);
  });
});

describe('live predicate', () => {
  it('does not mark a future event live even when its status says running', () => {
    const stored = upsertCanonicalEvent(eventInput({
      scheduledStartAt: FUTURE,
      status: 'running',
      statusSource: 'polymarket',
    }), db, NOW);
    expect(isCanonicalEventLive(stored, NOW)).toBe(false);
  });

  it('marks a delayed running match live only for a provider source', () => {
    const providerBacked = upsertCanonicalEvent(eventInput({
      id: 'evt-running',
      scheduledStartAt: PAST,
      status: 'running',
      statusSource: 'pandascore',
    }), db, NOW);
    expect(isCanonicalEventLive(providerBacked, NOW)).toBe(true);

    const scheduleBacked = upsertCanonicalEvent(eventInput({
      id: 'evt-schedule',
      scheduledStartAt: PAST,
      status: 'running',
      statusSource: 'schedule',
    }), db, NOW);
    expect(isCanonicalEventLive(scheduleBacked, NOW)).toBe(false);

    const operatorBacked = upsertCanonicalEvent(eventInput({
      id: 'evt-operator',
      scheduledStartAt: PAST,
      status: 'running',
      statusSource: 'operator',
    }), db, NOW);
    expect(isCanonicalEventLive(operatorBacked, NOW)).toBe(false);
  });

  it('never marks finished, canceled, future or outright events live', () => {
    const finished = upsertCanonicalEvent(eventInput({
      id: 'evt-finished', status: 'finished', statusSource: 'polymarket',
    }), db, NOW);
    const canceled = upsertCanonicalEvent(eventInput({
      id: 'evt-canceled', status: 'canceled', statusSource: 'polymarket',
    }), db, NOW);
    const future = upsertCanonicalEvent(eventInput({
      id: 'evt-future', kind: 'future', status: 'running', statusSource: 'polymarket',
    }), db, NOW);
    const outright = upsertCanonicalEvent(eventInput({
      id: 'evt-outright', kind: 'outright', status: 'running', statusSource: 'polymarket',
    }), db, NOW);
    const unknown = upsertCanonicalEvent(eventInput({
      id: 'evt-unknown', kind: 'unknown', status: 'running', statusSource: 'polymarket',
    }), db, NOW);

    for (const stored of [finished, canceled, future, outright, unknown]) {
      expect(isCanonicalEventLive(stored, NOW)).toBe(false);
    }
  });
});

describe('GET /api/live/status contract (builder)', () => {
  it('returns an explicit no-live response with no invented rows', () => {
    const stored = upsertCanonicalEvent(eventInput({ scheduledStartAt: FUTURE }), db, NOW);
    upsertCanonicalEventRef({
      canonicalEventId: stored.id,
      provider: 'polymarket',
      externalEventId: 'gamma-event-1',
      externalMarketId: 'gamma-market-1',
    }, db, NOW);

    const status = buildLiveStatus({
      enabled: true,
      now: NOW,
      events: [stored],
      refs: listCanonicalEventRefs(db),
      providers: connectedProviders,
    });

    expect(status.timezone).toBe('UTC');
    expect(status.generatedAt).toBe('2026-11-05T12:00:00.000Z');
    expect(status.status).toBe('no_live');
    expect(status.live).toBe(false);
    expect(status.liveMatchEventCount).toBe(0);
    expect(status.liveMatchMarketCount).toBe(0);
    expect(status.liveEvents).toEqual([]);
    expect(status.noLiveMatchMarkets).toHaveLength(1);
    expect(status.noLiveMatchMarkets[0]?.reason).toMatch(/scheduled/i);
    expect(status.reason).toMatch(/no canonical match event/i);
  });

  it('reports disabled when the feature flag is off', () => {
    const status = buildLiveStatus({
      enabled: false,
      now: NOW,
      events: [],
      refs: [],
      providers: connectedProviders,
    });
    expect(status.status).toBe('disabled');
    expect(status.enabled).toBe(false);
    expect(status.liveEvents).toEqual([]);
    expect(status.reason).toMatch(/EVENT_STATUS_ENABLED=false/);
  });

  it('reports degraded rather than empty when no provider is connected', () => {
    const status = buildLiveStatus({
      enabled: true,
      now: NOW,
      events: [],
      refs: [],
      providers: [
        { ...connectedProviders[0]!, status: 'degraded', reason: 'HTTP 503' },
        connectedProviders[1]!,
      ],
    });
    expect(status.status).toBe('degraded');
    expect(status.live).toBe(false);
    expect(status.reason).toMatch(/no live-status provider is connected/i);
  });

  it('reports a provider-backed delayed running match as live', () => {
    const stored = upsertCanonicalEvent(eventInput({
      id: 'evt-live',
      scheduledStartAt: PAST,
      status: 'running',
      statusSource: 'polymarket',
      statusUpdatedAt: '2026-11-05T11:59:00.000Z',
    }), db, NOW);
    upsertCanonicalEventRef({
      canonicalEventId: stored.id,
      provider: 'polymarket',
      externalEventId: 'gamma-event-1',
      externalMarketId: 'gamma-market-1',
    }, db, NOW);

    const status = buildLiveStatus({
      enabled: true,
      now: NOW,
      events: [stored],
      refs: listCanonicalEventRefs(db),
      providers: connectedProviders,
      lastStatusUpdate: {
        canonicalEventId: stored.id,
        status: stored.status,
        statusSource: stored.statusSource,
        statusUpdatedAt: stored.statusUpdatedAt!,
        statusDetail: null,
      },
    });

    expect(status.status).toBe('live');
    expect(status.live).toBe(true);
    expect(status.statusFresh).toBe(true);
    expect(status.liveMatchEventCount).toBe(1);
    expect(status.liveMatchMarketCount).toBe(1);
    expect(status.liveEvents[0]?.id).toBe('evt-live');
    expect(status.lastStatusUpdateAt).toBe('2026-11-05T11:59:00.000Z');
  });

  it('reports stale provider status as no_live even when the row says running', () => {
    const stored = upsertCanonicalEvent(eventInput({
      id: 'evt-stale-live',
      scheduledStartAt: PAST,
      status: 'running',
      statusSource: 'polymarket',
      statusUpdatedAt: '2026-11-05T10:00:00.000Z',
    }), db, NOW);
    upsertCanonicalEventRef({
      canonicalEventId: stored.id,
      provider: 'polymarket',
      externalEventId: 'gamma-event-stale',
      externalMarketId: 'gamma-market-stale',
    }, db, NOW);

    const status = buildLiveStatus({
      enabled: true,
      now: NOW,
      events: [stored],
      refs: listCanonicalEventRefs(db),
      providers: connectedProviders,
      gatingEnabled: true,
      statusMaxAgeMs: 10 * 60_000,
    });

    expect(status.status).toBe('no_live');
    expect(status.live).toBe(false);
    expect(status.statusFresh).toBe(false);
    expect(status.gatingEnabled).toBe(true);
    expect(status.gatingReason).toMatch(/no fresh provider status/i);
    expect(status.noLiveMatchMarkets[0]?.reason).toMatch(/stale/i);
  });
});

describe('Polymarket Gamma refs', () => {
  it('reads pandascoreMatchId only when Gamma supplies it', () => {
    expect(pandascoreMatchIdFromGammaMetadata({ pandascoreMatchId: 12345 })).toBe('12345');
    expect(pandascoreMatchIdFromGammaMetadata({ pandascoreMatchId: '  abc-1 ' })).toBe('abc-1');
    expect(pandascoreMatchIdFromGammaMetadata({ pandascoreMatchId: '' })).toBeNull();
    expect(pandascoreMatchIdFromGammaMetadata({ pandascoreMatchId: -1 })).toBeNull();
    expect(pandascoreMatchIdFromGammaMetadata({})).toBeNull();
    expect(pandascoreMatchIdFromGammaMetadata(null)).toBeNull();
  });

  it('writes the Gamma event id and an optional PandaScore ref', () => {
    const refs = canonicalRefsForPolymarketQuote({
      sourceId: 'polymarket',
      externalEventId: 'gamma-event-1',
      externalMarketId: 'gamma-market-1',
      metadata: { pandascoreMatchId: 98765 },
    }, 'evt-1');

    expect(refs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        canonicalEventId: 'evt-1',
        provider: 'polymarket',
        externalEventId: 'gamma-event-1',
        externalMarketId: 'gamma-market-1',
      }),
      expect.objectContaining({
        canonicalEventId: 'evt-1',
        provider: 'pandascore',
        externalEventId: '98765',
        externalMarketId: null,
      }),
    ]));

    const withoutPanda = canonicalRefsForPolymarketQuote({
      sourceId: 'polymarket',
      externalEventId: 'gamma-event-2',
      externalMarketId: 'gamma-market-2',
      metadata: {},
    }, 'evt-2');
    expect(withoutPanda).toHaveLength(1);
    expect(withoutPanda[0]?.provider).toBe('polymarket');
  });

  it('syncs the matcher event and its provider refs behind the registry path', () => {
    const event: CanonicalEvent = {
      id: 'evt-sync',
      sport: 'esports',
      participants: ['Alpha', 'Beta'],
      titles: ['Alpha vs Beta'],
      startTime: FUTURE,
      league: 'Test League',
      externalRefs: [{ sourceId: 'polymarket', externalEventId: 'gamma-event-sync' }],
      confidence: 0.95,
      matchReason: 'test',
      reviewStatus: 'auto',
      createdAt: '2026-11-05T10:00:00.000Z',
      updatedAt: '2026-11-05T10:00:00.000Z',
    };
    const quote = {
      canonicalEventId: event.id,
      raw: {
        sourceId: 'polymarket',
        externalEventId: 'gamma-event-sync',
        externalMarketId: 'gamma-market-sync',
        metadata: { pandascoreMatchId: 555 },
      },
    } as unknown as OddsQuote;

    const result = syncCanonicalRegistry([event], [quote], NOW, db);
    expect(result).toEqual({ events: 1, refs: 2 });
    expect(getCanonicalEvent('evt-sync', db)?.kind).toBe('match');
    expect(getCanonicalEvent('evt-sync', db)?.status).toBe('scheduled');
    expect(findCanonicalEventByRef('polymarket', 'gamma-event-sync', null, db)?.id)
      .toBe('evt-sync');
    expect(findCanonicalEventByRef('pandascore', '555', null, db)?.id).toBe('evt-sync');
  });
});
