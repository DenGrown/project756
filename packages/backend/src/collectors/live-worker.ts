/**
 * Fast live collector. One process per live venue.
 *
 *   npx tsx src/collectors/live-worker.ts roobet
 *   npx tsx src/collectors/live-worker.ts roobet --once
 *
 * Unlike `worker.ts`, this keeps a single tab open and only re-reads the live
 * book in place. Re-navigating every cycle is exactly what triggers a venue's
 * security check, so the tab is opened once and `drain()`ed repeatedly.
 */
import { randomUUID } from 'node:crypto';
import type { SourceId } from '../domain/types.js';
import { SNAPSHOT_SOURCES, acceptLiveSnapshot } from './snapshots.js';
import { openLiveSession, type LiveSession } from '../session/browser.js';
import { VENUE_PROFILES, venueForSource } from '../session/venues.js';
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
if (process.env.COLLECTOR_MODE === 'hub') {
  throw new Error('Run workers with COLLECTOR_MODE unset; only the central API uses hub mode.');
}
runMigrations();

const once = process.argv.includes('--once');
const configuredRefresh = Number(process.env.LIVE_REFRESH_MS ?? 12_000);
const refreshMs = Number.isFinite(configuredRefresh) ? Math.max(5_000, configuredRefresh) : 12_000;
const REOPEN_DELAY_MS = 15_000;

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

/** Drain the live book in place and persist it as a live snapshot. */
async function writeLiveSnapshot(session: LiveSession): Promise<void> {
  const quotes = await session.drain();
  if (quotes.length === 0) return;
  const result = acceptLiveSnapshot({
    sourceId: source,
    batchId: randomUUID(),
    capturedAt: new Date().toISOString(),
    quotes,
  });
  log.info('collector', `${source} live: ${result}`, { quotes: quotes.length });
}

try {
  let session: LiveSession | null = null;
  while (running) {
    try {
      session ??= await openLiveSession(venue, source, {
        headed: process.env.SCRAPE_HEADED !== 'false',
        settleMs: Number(process.env.SCRAPE_SETTLE_MS ?? 20_000),
        refreshMs,
      });
      // The tab is already open on Live; give the engine a moment to poll the
      // in-play endpoint before the first read.
      await wait(refreshMs);
      if (!running) break;
      await writeLiveSnapshot(session);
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
} finally {
  closeDb();
}
