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
import type { SourceId } from '../domain/types.js';
import type { VenueKey } from '../session/venues.js';
import { SNAPSHOT_SOURCES, acceptLiveSnapshot } from './snapshots.js';
import { openLiveSession, type LiveSession } from '../session/browser.js';
import { VENUE_PROFILES, venueForSource } from '../session/venues.js';
import { BETBY_ENDPOINTS, fetchBetbyDescriptions, fetchBetbyLiveHttp } from '../session/betby-http.js';
import { captureToQuotes } from '../session/betby-collect.js';
import { closeDb, runMigrations } from '../db/index.js';
import { log } from '../monitoring/logger.js';

const source = process.argv[2] as SourceId;
if (!SNAPSHOT_SOURCES.includes(source)) {
  throw new Error(`Specify one supported source: ${SNAPSHOT_SOURCES.join(', ')}`);
}
const venue = venueForSource(source);
if (!venue || !VENUE_PROFILES[venue].live) {
  throw new Error(`${source} has no live sportsbook profile; only live venues can run the live worker.`);
}
/** Non-null alias: control-flow narrowing does not survive into the loops below. */
const liveVenue: VenueKey = venue;
if (process.env.COLLECTOR_MODE === 'hub') {
  throw new Error('Run workers with COLLECTOR_MODE unset; only the central API uses hub mode.');
}
runMigrations();

const once = process.argv.includes('--once');
const configuredRefresh = Number(process.env.LIVE_REFRESH_MS ?? 12_000);
const refreshMs = Number.isFinite(configuredRefresh) ? Math.max(5_000, configuredRefresh) : 12_000;
const REOPEN_DELAY_MS = 15_000;

/** `LIVE_TRANSPORT_<VENUE>` wins over the global `LIVE_TRANSPORT`. */
const transport = (
  process.env[`LIVE_TRANSPORT_${venue.toUpperCase()}`] ??
  process.env.LIVE_TRANSPORT ??
  'http'
).trim().toLowerCase();
const endpoint = BETBY_ENDPOINTS[liveVenue];
const useHttp = transport !== 'browser' && endpoint !== undefined;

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
  if (quotes.length === 0) return;
  const result = acceptLiveSnapshot({
    sourceId: source,
    batchId: randomUUID(),
    capturedAt: new Date().toISOString(),
    quotes,
  });
  log.info('collector', `${source} live: ${result}`, { quotes: quotes.length, transport: useHttp ? 'http' : 'browser' });
}

/** Poll the in-play book over HTTP. No browser, no tab, no navigation. */
async function runHttpLive(): Promise<void> {
  if (!endpoint) return;
  const descriptions = await fetchBetbyDescriptions(endpoint).catch(() => null);
  if (!descriptions) {
    log.warn('collector', `${source} live: market descriptions did not answer`);
  }
  log.info('collector', `${source} live: HTTP transport`, {
    host: endpoint.apiOrigin,
    brand: endpoint.brandId,
    refreshMs,
  });

  while (running) {
    const started = Date.now();
    try {
      const result = await fetchBetbyLiveHttp(endpoint, {
        descriptions: descriptions ?? undefined,
        // The live book is already a current snapshot; delta hops would only add
        // latency to a poll that repeats every few seconds anyway.
        deltaHops: 0,
        budgetMs: Math.max(8_000, Math.min(20_000, refreshMs * 2)),
      });
      const quotes = captureToQuotes(result.capture, {
        sourceId: source,
        currency: 'USD',
        commissionRate: 0,
      }).filter((quote) => quote.metadata?.isLive === true);
      if (result.notes.length > 0) {
        log.warn('collector', `${source} live: partial HTTP read`, { notes: result.notes.join('; '), quotes: quotes.length });
      }
      persist(quotes);
    } catch (error) {
      log.warn('collector', `${source} live: HTTP read failed`, {
        error: error instanceof Error ? error.message : String(error),
      });
      if (once) process.exitCode = 1;
    }
    if (once) break;
    await wait(Math.max(1_000, refreshMs - (Date.now() - started)));
  }
}

/** The original browser session: open the tab once, then drain in place. */
async function runBrowserLive(): Promise<void> {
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
  if (useHttp) await runHttpLive();
  else await runBrowserLive();
} finally {
  closeDb();
}
