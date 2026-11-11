/**
 * Fast live collector. One process per live venue.
 *
 *   npx tsx src/collectors/live-worker.ts roobet
 *   npx tsx src/collectors/live-worker.ts roobet --once
 *
 * Two transports:
 *
 *  - `http` (default): the in-play book uses the same version-list protocol as
 *    prematch, so it is polled over plain HTTP every few seconds. No browser,
 *    no tab, no navigation - and therefore nothing for a venue's protection to
 *    react to.
 *  - `browser`: the original keep-tab-open session, kept as a fallback. It reads
 *    in place (`drain()` repeatedly) instead of re-navigating, because
 *    re-navigation is what triggers a security check.
 */
import { randomUUID } from 'node:crypto';
import type { RawQuote, SourceId } from '../domain/types.js';
import type { VenueKey } from '../session/venues.js';
import { SNAPSHOT_SOURCES, acceptLiveSnapshot } from './snapshots.js';
import { sendSnapshotPush } from './snapshotPush.js';
import { openLiveSession, type LiveSession } from '../session/browser.js';
import { VENUE_PROFILES, venueForSource } from '../session/venues.js';
import { BETBY_ENDPOINTS, fetchBetbyDescriptions, fetchBetbyLiveHttp } from '../session/betby-http.js';
import { captureToQuotes } from '../session/betby-collect.js';
import { createBetbyLiveCursorReader } from '../session/betby-live-cursor.js';
import { fetchOneWinLiveMatches, oneWinQuotes, readPushedOdds } from '../sources/onewin.js';
import {
  applyOneWinFrame,
  connectOneWinState,
  createOneWinState,
  disconnectOneWinState,
  oneWinStateQuotes,
  oneWinStatefulEnabled,
} from '../sources/onewin-state.js';
import { OneWinLongSocket, oneWinLongSocketEnabled } from '../sources/onewin-long-socket.js';
import { fetchOlimpLiveQuotes } from '../sources/olimpbet.js';
import { fetchCloudbetLiveQuotes } from '../sources/cloudbet-live.js';
import { fetchMelbetLiveQuotes } from '../sources/melbet.js';
import { fetchZenitLiveQuotes } from '../sources/zenit.js';
import { fetchFonbetLivePoll } from '../sources/fonbet-live.js';
import { fetchWinlineLiveQuotes, disposeWinlineLive } from '../sources/winline-live.js';
import { fetchStakeLiveQuotes, disposeStakeLive } from '../sources/stake.js';
import { fetchBetBoomLiveQuotes, disposeBetBoomLiveFeed } from '../sources/betboom.js';
import { PolymarketAdapter } from '../sources/polymarket.js';
import { PolymarketBookFeed } from '../sources/polymarket-book-feed.js';
import { PolymarketLiveStatusReader } from '../status/polymarketLiveStatus.js';
import { closeDb, runMigrations } from '../db/index.js';
import { log } from '../monitoring/logger.js';
import { config } from '../config.js';
import { sportEnabled } from '../normalization/sports.js';

const source = process.argv[2] as SourceId;
if (!SNAPSHOT_SOURCES.includes(source)) {
  throw new Error(`Specify one supported source: ${SNAPSHOT_SOURCES.join(', ')}`);
}

const oneWinLive = source === '1win';
const olimpLive = source === 'olimpbet';
const polymarketLive = source === 'polymarket';
const duelLive = source === 'duel';
const cloudbetLive = source === 'cloudbet';
const melbetLive = source === 'melbet';
const zenitLive = source === 'zenit';
const fonbetLive = source === 'fonbet';
const winlineLive = source === 'winline';
const stakeLive = source === 'stake';
const betBoomLive = source === 'betboom';
const nativeLive = oneWinLive || olimpLive || polymarketLive || duelLive || cloudbetLive || melbetLive || zenitLive || fonbetLive || winlineLive || stakeLive || betBoomLive;
const venue = nativeLive ? null : venueForSource(source);
if (!nativeLive && (!venue || !VENUE_PROFILES[venue].live)) {
  throw new Error(`${source} has no live sportsbook profile; only live venues can run the live worker.`);
}
/** Non-null alias: control-flow narrowing does not survive into the loops below. */
const liveVenue: VenueKey | null = venue;
if (process.env.COLLECTOR_MODE === 'hub') {
  throw new Error('Run workers with COLLECTOR_MODE unset; only the central API uses hub mode.');
}
runMigrations();

const once = process.argv.includes('--once');
const configuredRefresh = Number(
  process.env[`LIVE_REFRESH_MS_${source.toUpperCase()}`] ?? process.env.LIVE_REFRESH_MS ?? 1_000,
);
// Below one second is now a supported target; each worker still waits for its
// own request to complete, so this is a start cadence, not overlapping polls.
const refreshMs = Number.isFinite(configuredRefresh) ? Math.max(250, configuredRefresh) : 500;
/**
 * BetBy's live endpoint supports the same version/delta chain as prematch.
 * Full snapshots were the dominant latency for the white-label workers; keep
 * the cursor reads bounded and opt-out through env if a venue regresses.
 */
const betbyLiveDeltaHops = Math.max(
  0,
  Math.min(5, Number(process.env.LIVE_BETBY_DELTA_HOPS ?? 3) || 0),
);
const REOPEN_DELAY_MS = 15_000;

/** `LIVE_TRANSPORT_<VENUE>` wins over the global `LIVE_TRANSPORT`. */
const transport = (
  liveVenue
    ? process.env[`LIVE_TRANSPORT_${liveVenue.toUpperCase()}`]
    : undefined
) ?? process.env.LIVE_TRANSPORT ?? 'http';
const endpoint = duelLive
  ? BETBY_ENDPOINTS.duel
  : liveVenue
    ? BETBY_ENDPOINTS[liveVenue]
    : undefined;
const useHttp = !oneWinLive && transport.trim().toLowerCase() !== 'browser' && endpoint !== undefined;
const refreshEnvKey = `LIVE_REFRESH_MS_${source.toUpperCase()}`;
/*
 * The cadence is read once at process start. After editing start.cmd the
 * supervisor's children keep the environment of the old hub process, so this
 * line is the proof of which value the running worker actually inherited.
 */
log.info('collector', `${source} live: worker started`, {
  refreshMs,
  refreshEnvKey,
  refreshEnvValue: process.env[refreshEnvKey] ?? null,
  liveRefreshMs: process.env.LIVE_REFRESH_MS ?? null,
  worker: nativeLive ? 'native' : 'browser',
});

let running = true;
const stop = (): void => { running = false; };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Sleep, but wake promptly when a signal asks the worker to stop. */
const wait = async (ms: number): Promise<void> => {
  const deadline = Date.now() + ms;
  while (running && Date.now() < deadline) {
    await sleep(Math.min(250, deadline - Date.now()));
  }
};

function persist(quotes: Awaited<ReturnType<typeof captureToQuotes>>): void {
  const scoped = quotes.filter((quote) => sportEnabled(quote.metadata?.sport, config.sports.enabled));
  if (scoped.length === 0) return;
  const snapshot = {
    sourceId: source,
    batchId: randomUUID(),
    capturedAt: new Date().toISOString(),
    quotes: scoped,
  };
  // Send before the DB write: the hub can evaluate the live change immediately
  // even while SQLite is locked by the periodic persistence transaction.
  sendSnapshotPush(snapshot, 'live');
  const result = acceptLiveSnapshot(snapshot);
  log.info('collector', `${source} live: ${result}`, {
    quotes: scoped.length,
    transport: oneWinLive ? 'native-socket' : olimpLive || polymarketLive || cloudbetLive || melbetLive || zenitLive || fonbetLive
      ? 'http-live' : duelLive || useHttp ? 'betby-http' : betBoomLive ? 'ws-protobuf' : 'browser',
  });
}

/** Poll the in-play book over HTTP. No browser, no tab, no navigation. */
async function runHttpLive(): Promise<void> {
  if (!endpoint) return;
  let descriptions = await fetchBetbyDescriptions(endpoint).catch(() => null);
  let descriptionsFetchedAt = descriptions ? Date.now() : 0;
  if (!descriptions) {
    log.warn('collector', `${source} live: market descriptions did not answer`);
  }
  log.info('collector', `${source} live: HTTP transport`, {
    host: endpoint.apiOrigin,
    brand: endpoint.brandId,
    refreshMs,
  });

  /*
   * Prototype stateful cursor path. `BETBY_LIVE_CURSOR` is off by default;
   * when it is off the factory returns null before any fetch or state exists,
   * so the loop below is exactly the previous delta-chain/full-snapshot path.
   */
  const cursorReader = createBetbyLiveCursorReader(endpoint, {
    descriptions: descriptions ?? null,
  });
  if (cursorReader) {
    log.info('collector', `${source} live: stateful BetBy cursor enabled`, {
      venue: endpoint.venue,
      resyncMs: cursorReader.config.resyncMs,
      eventTtlMs: cursorReader.config.eventTtlMs,
      snapshotSyncMs: cursorReader.config.snapshotSyncMs,
      cursorTimeoutMs: cursorReader.config.cursorTimeoutMs,
      maxDeltasPerCycle: cursorReader.config.maxDeltasPerCycle,
      mergeMode: cursorReader.config.mergeMode,
    });
  }

  let knownVersions = new Set<number>();
  let lastQuotes: RawQuote[] = [];
  let lastForcedBaselineAt = 0;
  let lastNoBaselineLogAt = 0;
  while (running) {
    const started = Date.now();
    try {
      if (cursorReader) {
        const read = await cursorReader.poll();
        if (read.publish) {
          persist(read.quotes);
        }
        if (read.status === 'baseline' || read.status === 'resync') {
          log.info('collector', `${source} live: cursor ${read.status}`, {
            cursor: read.cursor,
            events: read.eventCount,
            quotes: read.quotes.length,
            rawMarkets: read.rawMarketCount,
            bytes: read.bytes,
            latencyMs: read.latencyMs,
            baselines: read.baselines,
            resyncs: read.resyncs,
            notes: read.notes,
          });
        } else if (read.status === 'error' || read.stale) {
          log.warn('collector', `${source} live: cursor state not refreshed`, {
            status: read.status,
            cursor: read.cursor,
            stateAgeMs: read.stateAgeMs,
            stale: read.stale,
            publish: read.publish,
            reason: read.reason,
            notes: read.notes,
          });
        } else if (read.status === 'delta' && read.appliedThisCycle > 0) {
          log.debug('collector', `${source} live: cursor delta`, {
            cursor: read.cursor,
            applied: read.appliedThisCycle,
            behind: read.behind,
            events: read.eventCount,
            deletedEventsTotal: read.deletedEventsTotal,
            deletedMarketsTotal: read.deletedMarketsTotal,
            expiredEventsTotal: read.expiredEventsTotal,
            snapshotSyncs: read.snapshotSyncs,
            snapshotEventsAdded: read.snapshotEventsAdded,
            snapshotBytes: read.snapshotBytes,
            bytes: read.bytes,
          });
        }
        if (!read.publish && read.quotes.length === 0 && read.status === 'error') {
          log.warn('collector', `${source} live: no complete state to publish`, {
            reason: read.reason,
          });
        }
      } else {
        /*
         * Descriptions can fail transiently at worker startup. Without them a
         * full live read contains no usable quotes, so the old code stored an
         * empty baseline and then logged "version unchanged without a
         * baseline" forever. Retry descriptions and force a fresh full read
         * whenever the in-memory baseline is empty.
         */
        if (!descriptions && Date.now() - descriptionsFetchedAt >= 15_000) {
          descriptionsFetchedAt = Date.now();
          descriptions = await fetchBetbyDescriptions(endpoint).catch(() => null);
          if (descriptions) {
            knownVersions = new Set<number>();
            lastQuotes = [];
            log.info('collector', `${source} live: market descriptions recovered`);
          }
        }
        let result = await fetchBetbyLiveHttp(endpoint, {
          descriptions: descriptions ?? undefined,
          // Follow the live delta chain so a version update does not force a
          // full snapshot on every 500 ms poll.
          deltaHops: betbyLiveDeltaHops,
          budgetMs: Math.max(8_000, Math.min(20_000, refreshMs * 2)),
          knownVersions,
        });
        if (result.unchanged && lastQuotes.length === 0
            && Date.now() - lastForcedBaselineAt >= 30_000) {
          lastForcedBaselineAt = Date.now();
          if (!descriptions) {
            descriptionsFetchedAt = Date.now();
            descriptions = await fetchBetbyDescriptions(endpoint).catch(() => null);
          }
          knownVersions = new Set<number>();
          result = await fetchBetbyLiveHttp(endpoint, {
            descriptions: descriptions ?? undefined,
            deltaHops: 0,
            budgetMs: Math.max(8_000, Math.min(20_000, refreshMs * 2)),
            knownVersions: new Set<number>(),
          });
        }
        if (result.unchanged) {
          // No new book version. Re-publish the last valid quotes so the
          // "checked" timestamp advances without downloading the same chunks.
          if (lastQuotes.length > 0) persist(lastQuotes);
          else if (Date.now() - lastNoBaselineLogAt >= 30_000) {
            lastNoBaselineLogAt = Date.now();
            log.warn('collector', `${source} live: version unchanged without a baseline`);
          }
        } else {
          const quotes = captureToQuotes(result.capture, {
            sourceId: source,
            currency: 'USD',
            commissionRate: 0,
          }).filter((quote) => quote.metadata?.isLive === true);
          if (result.notes.length > 0) {
            log.warn('collector', `${source} live: partial HTTP read`, {
              notes: result.notes.join('; '),
              quotes: quotes.length,
            });
          }
          if (!result.partial) {
            knownVersions = new Set(result.versions);
            lastQuotes = quotes;
          } else {
            // Force a full retry next cycle instead of treating a partial book as
            // a complete baseline.
            knownVersions.clear();
          }
          persist(quotes);
        }
      }
    } catch (error) {
      knownVersions.clear();
      lastQuotes = [];
      log.warn('collector', `${source} live: HTTP read failed`, {
        error: error instanceof Error ? error.message : String(error),
      });
      if (once) process.exitCode = 1;
    }
    if (once) break;
    await wait(Math.max(100, refreshMs - (Date.now() - started)));
  }
}

/**
 * 1win has a native live catalogue and Socket.IO odds feed. It is not a BetBy
 * white-label, so it has its own small loop. Keep the same persistent snapshot
 * contract as the other live workers; the catalogue is refreshed every cycle
 * because live events disappear and new ones start all the time.
 */
/**
 * Opt-in persistent-socket path. One Socket.IO connection stays open while
 * the worker emits a quote snapshot on the normal live cadence. Reconnects are
 * owned by OneWinLongSocket; the state layer suppresses quotes until the first
 * post-reconnect snapshot for each match.
 */
async function runOneWinLongLive(): Promise<void> {
  const reconnectDelayMs = Math.max(250,
    Number(process.env.ONEWIN_LONG_RECONNECT_MS ?? 5_000));
  const heartbeatTimeoutMs = Math.max(0,
    Number(process.env.ONEWIN_LONG_HEARTBEAT_TIMEOUT_MS ?? 60_000));
  /*
   * A push feed only sends a price when it changes. An unchanged snapshot is
   * still current while the socket is healthy, so the per-cycle 10 s price-age
   * gate must not be applied here. observedAt is still recorded per outcome;
   * operators can opt into an explicit safety cap if they want one.
   */
  const maxCarryAgeMs = Math.max(0,
    Number(process.env.ONEWIN_LONG_MAX_PRICE_AGE_MS ?? 0));
  let matches: Awaited<ReturnType<typeof fetchOneWinLiveMatches>> = [];
  while (running && matches.length === 0) {
    try {
      matches = await fetchOneWinLiveMatches(60);
    } catch (error) {
      log.warn('collector', '1win live long: catalogue failed, retrying', {
        error: error instanceof Error ? error.message : String(error),
        retryMs: reconnectDelayMs,
      });
    }
    if (matches.length === 0) {
      if (once) {
        process.exitCode = 1;
        return;
      }
      await wait(reconnectDelayMs);
    }
  }
  if (!running) return;

  const socket = new OneWinLongSocket(matches, {
    reconnectDelayMs,
    heartbeatTimeoutMs,
  });
  socket.start();
  log.info('collector', '1win live: long-lived Socket.IO transport', {
    matches: matches.length,
    refreshMs,
    reconnectDelayMs,
    heartbeatTimeoutMs,
    maxCarryAgeMs: maxCarryAgeMs > 0 ? maxCarryAgeMs : 'disabled',
  });

  if (once) {
    const deadline = Date.now() + 5_000;
    while (running && Date.now() < deadline && socket.session.readyMatchCount() === 0) {
      await sleep(100);
    }
  }

  let catalogAt = Date.now();
  let emptyLogAt = 0;
  let statsAt = Date.now();
  try {
    while (running) {
      const started = Date.now();
      try {
        if (Date.now() - catalogAt >= 10_000) {
          catalogAt = Date.now();
          const fresh = await fetchOneWinLiveMatches(60);
          if (fresh.length > 0) {
            const changed = socket.updateMatches(fresh);
            matches = fresh;
            if (changed) {
              log.info('collector', '1win live long: subscription updated', {
                matches: matches.length,
              });
            }
          } else {
            log.warn('collector', '1win live long: catalogue is temporarily empty');
          }
        }

        const quotes = socket.quotes(new Date(), {
          live: true,
          ...(maxCarryAgeMs > 0 ? { maxCarryAgeMs } : {}),
        });
        if (quotes.length > 0) {
          persist(quotes);
        } else if (Date.now() - emptyLogAt >= 10_000) {
          emptyLogAt = Date.now();
          log.warn('collector', '1win live long: no quotes in state', socket.stats());
        }

        if (Date.now() - statsAt >= 60_000) {
          statsAt = Date.now();
          log.info('collector', '1win live long: stats', socket.stats());
        }
      } catch (error) {
        log.warn('collector', '1win live long: cycle failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        if (once) process.exitCode = 1;
      }
      if (once) break;
      await wait(Math.max(250, refreshMs - (Date.now() - started)));
    }
  } finally {
    socket.stop();
  }
}

async function runOneWinLive(): Promise<void> {
  if (oneWinLongSocketEnabled()) {
    await runOneWinLongLive();
    return;
  }
  const waitMs = Math.max(750, Math.min(5_000,
    Number(process.env.ONEWIN_LIVE_WS_WAIT_MS ?? 750)));
  // Opt-in and default off. When false this loop stays on the old
  // last-frame-per-match collector and the stateful branch below is skipped.
  const stateful = oneWinStatefulEnabled();
  let statefulState = createOneWinState();
  let matches: Awaited<ReturnType<typeof fetchOneWinLiveMatches>> = [];
  let catalogAt = 0;
  while (running) {
    const started = Date.now();
    try {
      // The catalogue changes slowly; the live odds socket is the fast path.
      if (matches.length === 0 || Date.now() - catalogAt >= 10_000) {
        matches = await fetchOneWinLiveMatches(60);
        catalogAt = Date.now();
      }
      if (matches.length === 0) throw new Error('1win live catalogue is empty');
      const matchIds = matches.map((match) => match.id!);
      const quotes: RawQuote[] = [];
      let pushedCount = 0;
      if (stateful) {
        /*
         * Every cycle opens a new socket, so it is a reconnect by definition.
         * connect() marks all matches unready; only the first full snapshot per
         * match may re-enable emission. A delta (which may omit labels) is
         * ignored until then, and disconnect() suppresses the next cycle's old
         * prices if the socket failed before a snapshot.
         */
        statefulState = connectOneWinState(statefulState, matchIds);
        try {
          await readPushedOdds(matchIds, waitMs, {
            onFrame: (frame) => {
              pushedCount += 1;
              statefulState = applyOneWinFrame(
                statefulState,
                frame.data,
                frame.receivedAt,
                frame.snapshot ? 'snapshot' : 'delta',
              );
            },
          });
          const capturedAt = new Date();
          for (const match of matches) {
            quotes.push(...oneWinStateQuotes(statefulState, match, 'esports', capturedAt, {
              live: true,
              includeMaps: true,
              maxCarryAgeMs: config.freshness.maxLiveQuoteAgeMs,
            }));
          }
        } finally {
          statefulState = disconnectOneWinState(statefulState);
        }
      } else {
        const pushed = await readPushedOdds(matchIds, waitMs);
        pushedCount = pushed.size;
        const byId = new Map(matches.map((match) => [match.id!, match]));
        for (const [id, data] of pushed) {
          const match = byId.get(id);
          if (!match) continue;
          quotes.push(...oneWinQuotes(match, data, 'esports', new Date(), {
            live: true,
            includeMaps: true,
          }));
        }
      }
      if (quotes.length === 0) {
        log.warn('collector', '1win live: no pushed base odds', {
          matches: matches.length,
          pushed: pushedCount,
          stateful,
        });
      } else {
        persist(quotes);
      }
    } catch (error) {
      log.warn('collector', '1win live: read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (once) process.exitCode = 1;
    }
    if (once) break;
    await wait(Math.max(250, refreshMs - (Date.now() - started)));
  }
}

/** Olimpbet exposes a tiny live JSON slice; poll it on the same fast cadence. */
async function runOlimpLive(): Promise<void> {
  while (running) {
    const started = Date.now();
    try {
      persist(await fetchOlimpLiveQuotes(new Date()));
    } catch (error) {
      log.warn('collector', 'olimpbet live: read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (once) process.exitCode = 1;
    }
    if (once) break;
    await wait(Math.max(100, refreshMs - (Date.now() - started)));
  }
}

/**
 * Polymarket live books. CLOB order books for started sports fixtures.
 *
 * When `POLYMARKET_CLOB_WS_ENABLED=true` this worker owns the process's single
 * market-channel socket and hands it to the adapter. The adapter still keeps
 * the HTTP `/books` path for tokens that are not connected/fresh, so turning
 * the flag on cannot make a quote appear that the venue did not publish.
 *
 * Phase 3 (`EVENT_STATUS_LIVE_GATING=true`) replaces the Gamma schedule with a
 * read-only canonical status view. This worker never opens a sports WebSocket:
 * the Phase 2A service is the only writer, and one PolymarketLiveStatusReader
 * supplies the whole process (adapter + logs) from one cached SQLite view.
 */
async function runPolymarketLive(): Promise<void> {
  const ws = config.polymarket.clobWs;
  const statusReader = config.eventStatus.liveGating.enabled
    ? new PolymarketLiveStatusReader()
    : null;
  const feed = ws.enabled
    ? new PolymarketBookFeed({
        enabled: true,
        url: ws.url,
        pingIntervalMs: ws.pingIntervalMs,
        pingTimeoutMs: ws.pingTimeoutMs,
        reconnectBaseMs: ws.reconnectBaseMs,
        reconnectMaxMs: ws.reconnectMaxMs,
        maxBookAgeMs: ws.maxBookAgeMs,
      })
    : null;
  const adapter = new PolymarketAdapter({
    bookFeed: feed,
    liveStatusGate: statusReader,
  });
  feed?.start();
  if (feed) {
    log.info('collector', 'polymarket live: CLOB market WebSocket enabled', {
      url: ws.url,
      pingIntervalMs: ws.pingIntervalMs,
      pingTimeoutMs: ws.pingTimeoutMs,
      maxBookAgeMs: ws.maxBookAgeMs,
    });
  }
  if (statusReader) {
    log.info('collector', 'polymarket live: canonical status gating enabled', {
      statusRegistryEnabled: statusReader.enabled,
      statusMaxAgeMs: config.eventStatus.maxAgeMs,
    });
  }

  let healthAt = Date.now();
  let gateLogAt = 0;
  try {
    while (running) {
      const started = Date.now();
      try {
        const now = new Date();
        const quotes = await adapter.fetchLiveQuotes(now);
        persist(quotes);
        if (statusReader && quotes.length === 0 && Date.now() - gateLogAt >= 10_000) {
          gateLogAt = Date.now();
          log.warn(
            'collector',
            'polymarket live: no provider-confirmed live markets',
            statusReader.snapshot(now),
          );
        }
      } catch (error) {
        log.warn('collector', 'polymarket live: read failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        if (once) process.exitCode = 1;
      }
      if (feed && Date.now() - healthAt >= 60_000) {
        healthAt = Date.now();
        log.info('collector', 'polymarket live: CLOB WS health', feed.healthSnapshot());
      }
      if (once) break;
      await wait(Math.max(250, refreshMs - (Date.now() - started)));
    }
  } finally {
    if (feed) {
      feed.stop();
      log.info('collector', 'polymarket live: CLOB WS stopped', feed.healthSnapshot());
    }
  }
}

/**
 * Fonbet has a version/delta protocol. Its own loop reports cursor health so
 * an operator can see the real cadence and prove the delta path is active.
 */
async function runFonbetLive(): Promise<void> {
  let fullPolls = 0;
  let deltaPolls = 0;
  let fallbackPolls = 0;
  let errors = 0;
  let tombstones = 0;
  let latencyTotal = 0;
  let reads = 0;
  let windowStartedAt = Date.now();
  let lastFallbackLogAt = 0;
  let firstPoll = true;

  while (running) {
    const started = Date.now();
    try {
      const read = await fetchFonbetLivePoll(new Date());
      persist(read.quotes);

      if (read.mode === 'delta') deltaPolls += 1;
      else if (read.mode === 'full-fallback') fallbackPolls += 1;
      else fullPolls += 1;
      tombstones += read.tombstones;
      latencyTotal += read.latencyMs;
      reads += 1;

      if (firstPoll || read.mode === 'full-fallback') {
        log.info('collector', 'fonbet live: delta state', {
          mode: read.mode,
          packetVersion: read.packetVersion,
          fromVersion: read.fromVersion,
          bytes: read.bytes,
          latencyMs: read.latencyMs,
          quotes: read.quotes.length,
          deltaEvents: read.deltaEvents,
          deltaFactors: read.deltaFactors,
          tombstones: read.tombstones,
          fallbackReason: read.fallbackReason,
        });
        firstPoll = false;
      } else {
        log.debug('collector', 'fonbet live: poll', {
          mode: read.mode,
          bytes: read.bytes,
          latencyMs: read.latencyMs,
          quotes: read.quotes.length,
          deltaEvents: read.deltaEvents,
          deltaFactors: read.deltaFactors,
          tombstones: read.tombstones,
        });
      }
      if (read.mode === 'full-fallback' && Date.now() - lastFallbackLogAt >= 60_000) {
        lastFallbackLogAt = Date.now();
        log.warn('collector', 'fonbet live: delta fell back to full snapshot', {
          reason: read.fallbackReason,
        });
      }

      if (Date.now() - windowStartedAt >= 60_000) {
        log.info('collector', 'fonbet live: delta stats', {
          windowMs: Date.now() - windowStartedAt,
          polls: reads,
          fullPolls,
          deltaPolls,
          fallbackPolls,
          errors,
          avgLatencyMs: reads === 0 ? null : Math.round(latencyTotal / reads),
          tombstones,
        });
        windowStartedAt = Date.now();
        fullPolls = 0;
        deltaPolls = 0;
        fallbackPolls = 0;
        errors = 0;
        tombstones = 0;
        latencyTotal = 0;
        reads = 0;
      }
    } catch (error) {
      errors += 1;
      log.warn('collector', 'fonbet live: read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (once) process.exitCode = 1;
    }
    if (once) break;
    await wait(Math.max(100, refreshMs - (Date.now() - started)));
  }
}

/** Small native JSON live loops (Cloudbet, Melbet). */
async function runJsonLive(
  label: string,
  fetchQuotes: (now: Date) => Promise<RawQuote[]>,
): Promise<void> {
  let errorStreak = 0;
  while (running) {
    const started = Date.now();
    try {
      persist(await fetchQuotes(new Date()));
      errorStreak = 0;
    } catch (error) {
      errorStreak += 1;
      /*
       * A blocked or rate-limited JSON route should not be hammered at the
       * normal live cadence. Back off to 30 s, then 60 s, while the next
       * successful snapshot restores the regular refresh immediately.
       */
      log.warn('collector', `${label} live: read failed`, {
        error: error instanceof Error ? error.message : String(error),
        errorStreak,
        retryInMs: Math.min(60_000, 30_000 * 2 ** Math.min(errorStreak - 1, 1)),
      });
      if (once) process.exitCode = 1;
    }
    if (once) break;
    const targetMs = errorStreak > 0
      ? Math.min(60_000, 30_000 * 2 ** Math.min(errorStreak - 1, 1))
      : refreshMs;
    await wait(Math.max(100, targetMs - (Date.now() - started)));
  }
}

/** The original browser session: open the tab once, then drain in place. */
async function runBrowserLive(): Promise<void> {
  if (!liveVenue) throw new Error(`${source} has no browser live venue.`);
  let session: LiveSession | null = null;
  while (running) {
    try {
      session ??= await openLiveSession(liveVenue, source, {
        headed: process.env.SCRAPE_HEADED !== 'false',
        settleMs: Number(process.env.SCRAPE_SETTLE_MS ?? 20_000),
        refreshMs,
      });
      // The tab is already open on Live; give the engine a moment to poll the
      // in-play endpoint before the first read.
      await wait(refreshMs);
      if (!running) break;
      persist(await session.drain());
      if (once) break;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn('collector', `${source} live: session failed, reopening`, { error: message });
      if (session) { await session.close().catch(() => undefined); session = null; }
      if (once) { process.exitCode = 1; break; }
      /*
       * A security check puts the venue on a long cooldown. Reopening every few
       * seconds would only add log noise (the cooldown throws before any browser
       * starts), so wait it out before the next attempt.
       */
      await wait(/paused after a security check|blocked by/i.test(message) ? 60_000 : REOPEN_DELAY_MS);
    }
  }
  if (session) await session.close().catch(() => undefined);
}

try {
  if (oneWinLive) await runOneWinLive();
  else if (olimpLive) await runOlimpLive();
  else if (polymarketLive) await runPolymarketLive();
  else if (cloudbetLive) await runJsonLive('cloudbet', fetchCloudbetLiveQuotes);
  else if (melbetLive) await runJsonLive('melbet', fetchMelbetLiveQuotes);
  else if (zenitLive) await runJsonLive('zenit', fetchZenitLiveQuotes);
  else if (fonbetLive) await runFonbetLive();
  else if (winlineLive) await runJsonLive('winline', fetchWinlineLiveQuotes);
  else if (stakeLive) await runJsonLive('stake', fetchStakeLiveQuotes);
  else if (betBoomLive) await runJsonLive('betboom', fetchBetBoomLiveQuotes);
  else if (useHttp) await runHttpLive();
  else await runBrowserLive();
} finally {
  if (winlineLive) await disposeWinlineLive().catch(() => undefined);
  if (stakeLive) await disposeStakeLive().catch(() => undefined);
  if (betBoomLive) await disposeBetBoomLiveFeed().catch(() => undefined);
  closeDb();
}
