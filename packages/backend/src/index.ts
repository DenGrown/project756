import { Pipeline } from './pipeline.js';
import { buildServer } from './api/server.js';
import { config } from './config.js';
import { log } from './monitoring/logger.js';
import { closeDb, runMigrations } from './db/index.js';
import { ensureInitialAdmin } from './auth.js';
import { CollectorSupervisor } from './collectors/supervisor.js';
import {
  startPolymarketStatusService,
  stopPolymarketStatusService,
} from './status/polymarketStatusService.js';

/**
 * Entry point: migrations -> HTTP server -> initial run -> scheduler.
 *
 * In hub mode the same process also starts the collector supervisor, so
 * `COLLECTOR_MODE=hub npm run dev:backend` is enough to run the hub AND keep
 * one worker process per venue alive.
 */

async function main(): Promise<void> {
  const applied = runMigrations();
  log.info('boot', 'migrations complete', { applied });
  await ensureInitialAdmin();
  startPolymarketStatusService();

  const supervisor = config.collectors.mode === 'hub' &&
    process.env.SUPERVISOR_ENABLED !== 'false'
    ? new CollectorSupervisor()
    : null;

  const pipeline = new Pipeline();
  if (supervisor) {
    supervisor.onSnapshot((snapshot, role) => pipeline.ingestPushedSnapshot(snapshot, role));
  }
  const app = await buildServer(pipeline, supervisor);

  await app.listen({ host: config.server.host, port: config.server.port });
  log.info('boot', `API listening on http://${config.server.host}:${config.server.port}`);

  if (supervisor) supervisor.startAll();

  // Kick off a run immediately so the UI has data without waiting a full cycle.
  void pipeline.run();

  let timer: NodeJS.Timeout | null = null;

  if (config.scheduler.enabled) {
    const configuredIntervalMs = config.collectors.mode === 'hub'
      ? config.collectors.hubIntervalMs : config.scheduler.intervalMs;
    /*
     * Live is the product's fast contour, but the scheduler used to cap all
     * updates at 1 Hz even when every live source had already delivered a new
     * snapshot. Cap the interval at 500 ms (overridable) so the engine consumes
     * the latest live batch sooner; `pipeline.run()` still refuses to overlap.
     */
    const configuredCapMs = Number(process.env.LOW_LATENCY_PIPELINE_INTERVAL_MS ?? 500);
    const intervalMs = Number.isFinite(configuredCapMs) && configuredCapMs > 0
      ? Math.min(configuredIntervalMs, Math.max(250, configuredCapMs))
      : configuredIntervalMs;
    timer = setInterval(() => {
      void pipeline.run();
    }, intervalMs);

    log.info('boot', `scheduler started, interval ${intervalMs}ms`);
  } else {
    log.warn('boot', 'scheduler disabled (SCHEDULER_ENABLED=false)');
  }

  const shutdown = async (signal: string): Promise<void> => {
    log.info('boot', `received ${signal}, shutting down`);
    if (timer) clearInterval(timer);
    pipeline.stop();
    supervisor?.stopAll();
    stopPolymarketStatusService();
    await app.close();
    closeDb();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  log.error('boot', 'fatal startup error', err);
  process.exit(1);
});
