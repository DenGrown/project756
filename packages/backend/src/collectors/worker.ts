/**
 * One independent local collector per source. Run several processes with
 * different venue profiles; they only share the local SQLite WAL database.
 *
 *   npx tsx src/collectors/worker.ts roobet
 *   npx tsx src/collectors/worker.ts polymarket
 */
import { randomUUID } from 'node:crypto';
import type { SourceId } from '../domain/types.js';
import { SourceRegistry } from '../sources/registry.js';
import { eligibleSportQuote } from '../normalization/sports.js';
import { acceptSnapshot, pendingCollectorRefresh, SNAPSHOT_SOURCES } from './snapshots.js';
import { closeAll } from '../session/browser.js';
import { closeDb, runMigrations } from '../db/index.js';
import { log } from '../monitoring/logger.js';
import { config } from '../config.js';

const source = process.argv[2] as SourceId;
if (!SNAPSHOT_SOURCES.includes(source)) {
  throw new Error(`Specify one supported source: ${SNAPSHOT_SOURCES.join(', ')}`);
}
const adapter = new SourceRegistry().get(source);
if (!adapter) throw new Error(`Unknown source ${source}`);
if (process.env.COLLECTOR_MODE === 'hub') {
  throw new Error('Run workers with COLLECTOR_MODE unset; only the central API uses hub mode.');
}
runMigrations();

const once = process.argv.includes('--once');
/*
 * Refresh cadence. A single global interval forced every venue to the slowest
 * one: the books answer over plain HTTP in 2-4 s, so waiting 60 s meant a line
 * that moved 30 s ago was still shown at its old price - which is exactly how a
 * fast commercial scanner sees opportunities we do not.
 *
 * COLLECTOR_INTERVAL_MS_<SOURCE> overrides the base for one venue:
 *   books 12 s, Polymarket ~25 s (its own read takes ~12 s), Kalshi stays slow.
 */
const configuredBase = Number(process.env.COLLECTOR_INTERVAL_MS ?? 60_000);
const configuredSource = Number(process.env[`COLLECTOR_INTERVAL_MS_${source.toUpperCase()}`] ?? Number.NaN);
const configuredInterval = Number.isFinite(configuredSource) ? configuredSource : configuredBase;
const interval = Number.isFinite(configuredInterval)
  ? Math.max(5_000, configuredInterval) : 60_000;
let running = true;
const stop = () => { running = false; };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

try {
  while (running) {
    const start = Date.now();
    const startedAt = new Date(start).toISOString();
    let failed = false;
    try {
      const fetched = await adapter.fetchQuotes(new Date());
      const capturedAt = new Date();
      const quotes = fetched
        .map((quote) => eligibleSportQuote(quote, capturedAt, config.sports.enabled))
        .filter((quote): quote is NonNullable<typeof quote> => quote !== null);
      if (!quotes.length) throw new Error('No eligible sports quotes; previous snapshot left to expire.');
      const result = acceptSnapshot({ sourceId: source, batchId: randomUUID(),
        capturedAt: capturedAt.toISOString(), quotes });
      log.info('collector', `${source}: ${result}`, { quotes: quotes.length, durationMs: Date.now() - start });
    } catch (error) {
      failed = true;
      log.warn('collector', `${source}: fetch failed; snapshot not refreshed`,
        { error: error instanceof Error ? error.message : String(error) });
    }
    if (once) {
      if (failed) process.exitCode = 1;
      break;
    }
    while (running && Date.now() - start < interval) {
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(2_000,
        interval - (Date.now() - start))));
      if (pendingCollectorRefresh(source, startedAt)) break;
    }
  }
} finally {
  await closeAll();
  closeDb();
}
