import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SourceId } from '../domain/types.js';
import { config } from '../config.js';
import { log } from '../monitoring/logger.js';
import { SNAPSHOT_SOURCES } from './snapshots.js';
import { VENUE_PROFILES, venueForSource } from '../session/venues.js';

/**
 * Autonomous collector supervisor.
 *
 * In hub mode the API process owns the collection lifecycle: instead of asking
 * an operator to launch one worker per venue, it spawns each worker as a child
 * process and restarts crashed workers with exponential backoff
 * (5s -> 15s -> 30s -> 60s). Workers only write snapshots to the shared local
 * SQLite database; the hub keeps reading them exactly as before.
 *
 * Live venues get a second child: `worker.ts` collects prematch on a slow
 * cadence, while `live-worker.ts` keeps one tab open and re-reads live odds
 * every few seconds without re-navigating.
 *
 * Child processes inherit the environment except `COLLECTOR_MODE`, which must
 * be `local` for the worker (only this process is a hub).
 */

export type WorkerState = 'running' | 'stopped' | 'backoff';
export type WorkerRole = 'prematch' | 'live';

export interface WorkerStatus {
  sourceId: SourceId;
  role: WorkerRole;
  pid: number | null;
  state: WorkerState;
  restarts: number;
  lastExitCode: number | null;
  lastStartedAt: string | null;
  lastError: string | null;
  nextRestartAt: string | null;
}

interface WorkerRecord extends WorkerStatus {
  child: ChildProcess | null;
  restartTimer: ReturnType<typeof setTimeout> | null;
  manualRestart: boolean;
}

const BACKOFF_MS = [5_000, 15_000, 30_000, 60_000] as const;
const MANUAL_RESTART_DELAY_MS = 500;
const ROLES: readonly WorkerRole[] = ['prematch', 'live'];

/** A source is supervised under one key per role, e.g. `roobet:live`. */
function recordKey(sourceId: SourceId, role: WorkerRole): string {
  return `${sourceId}:${role}`;
}

/** Whether a source's browser venue explicitly allows live collection. */
function venueSupportsLive(sourceId: SourceId): boolean {
  const venue = venueForSource(sourceId);
  if (venue === null || VENUE_PROFILES[venue].live !== true) return false;
  // Allow the operator to switch live off per venue without editing profiles.
  return process.env[`SCRAPE_LIVE_${venue.toUpperCase()}`] !== 'false';
}

function terminateWorkerTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      return;
    } catch {
      /* fallback to child.kill below */
    }
  }
  child.kill('SIGTERM');
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }, 5_000);
  killTimer.unref();
}

function emptyRecord(sourceId: SourceId, role: WorkerRole): WorkerRecord {
  return {
    sourceId,
    role,
    pid: null,
    state: 'stopped',
    restarts: 0,
    lastExitCode: null,
    lastStartedAt: null,
    lastError: null,
    nextRestartAt: null,
    child: null,
    restartTimer: null,
    manualRestart: false,
  };
}

/** Sources this process can actually supervise (workers exist for snapshots). */
function supervisedSources(): SourceId[] {
  const seen = new Set<SourceId>();
  const out: SourceId[] = [];
  for (const raw of config.enabledSources) {
    const sourceId = raw as SourceId;
    if (!SNAPSHOT_SOURCES.includes(sourceId) || seen.has(sourceId)) continue;
    seen.add(sourceId);
    out.push(sourceId);
  }
  return out;
}

export class CollectorSupervisor {
  private readonly records = new Map<string, WorkerRecord>();
  private readonly active: boolean;
  private shutdown = false;

  constructor(
    sources: readonly SourceId[] = supervisedSources(),
    active = true,
    /**
     * Live collection is opt-in: it needs one extra browser per venue, so the
     * default is prematch only. `LIVE_SUPERVISOR_ENABLED=true` turns it on.
     */
    private readonly liveEnabled = process.env.LIVE_SUPERVISOR_ENABLED === 'true',
  ) {
    for (const sourceId of sources) {
      this.records.set(recordKey(sourceId, 'prematch'), emptyRecord(sourceId, 'prematch'));
      if (this.liveEnabled && config.enabledSources.includes(sourceId) && venueSupportsLive(sourceId)) {
        this.records.set(recordKey(sourceId, 'live'), emptyRecord(sourceId, 'live'));
      }
    }
    this.active = active;
  }

  /** Spawn a worker for every configured source and role. Idempotent while active. */
  startAll(): void {
    if (!this.active || this.shutdown) return;
    for (const record of this.records.values()) {
      if (record.child || record.restartTimer) continue;
      this.spawn(record);
    }
    log.info('supervisor', 'collector supervisor started', {
      sources: [...this.records.values()].map((record) => recordKey(record.sourceId, record.role)),
    });
  }

  /** Stop every worker and cancel pending restarts. */
  stopAll(): void {
    this.shutdown = true;
    for (const record of this.records.values()) {
      if (record.restartTimer) {
        clearTimeout(record.restartTimer);
        record.restartTimer = null;
      }
      record.nextRestartAt = null;
      record.manualRestart = false;

      const child = record.child;
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          terminateWorkerTree(child);
        } catch {
          /* the process already exited */
        }
      }
      record.state = 'stopped';
    }
    log.info('supervisor', 'collector supervisor stopped');
  }

  /**
   * Restart every role for one source immediately (used by the API control
   * endpoint). Both the prematch and the live child are restarted.
   */
  restartWorker(sourceId: SourceId): boolean {
    if (!this.active || this.shutdown) return false;
    let restarted = false;
    for (const role of ROLES) {
      const record = this.records.get(recordKey(sourceId, role));
      if (!record) continue;
      this.restartRecord(record);
      restarted = true;
    }
    return restarted;
  }

  private restartRecord(record: WorkerRecord): void {
    if (record.restartTimer) {
      clearTimeout(record.restartTimer);
      record.restartTimer = null;
    }
    record.nextRestartAt = null;
    record.restarts = 0;
    record.lastError = null;

    const child = record.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      record.manualRestart = true;
      try {
        terminateWorkerTree(child);
      } catch {
        record.manualRestart = false;
        this.spawn(record);
      }
      return;
    }
    this.spawn(record);
  }

  status(): WorkerStatus[] {
    return [...this.records.values()].map((record) => ({
      sourceId: record.sourceId,
      role: record.role,
      pid: record.pid,
      state: record.state,
      restarts: record.restarts,
      lastExitCode: record.lastExitCode,
      lastStartedAt: record.lastStartedAt,
      lastError: record.lastError,
      nextRestartAt: record.nextRestartAt,
    }));
  }

  isActive(): boolean {
    return this.active && !this.shutdown;
  }

  private workerEntry(role: WorkerRole): { entry: string; execArgs: string[] } | null {
    const here = dirname(fileURLToPath(import.meta.url));
    const base = role === 'live' ? 'live-worker' : 'worker';
    const tsEntry = join(here, `${base}.ts`);
    if (existsSync(tsEntry)) {
      return { entry: tsEntry, execArgs: ['--import', 'tsx', tsEntry] };
    }
    const jsEntry = join(here, `${base}.js`);
    if (existsSync(jsEntry)) return { entry: jsEntry, execArgs: [jsEntry] };
    return null;
  }

  private spawn(record: WorkerRecord): void {
    if (!this.active || this.shutdown) {
      record.state = 'stopped';
      return;
    }

    const worker = this.workerEntry(record.role);
    if (!worker) {
      record.state = 'stopped';
      record.lastError = `Collector ${record.role} worker entry point not found.`;
      log.error('supervisor', record.lastError, { sourceId: record.sourceId, role: record.role });
      return;
    }

    try {
      const child = spawn(
        process.execPath,
        [...worker.execArgs, record.sourceId],
        {
          // A worker must run as a local collector even when the hub process
          // was started with COLLECTOR_MODE=hub.
          env: { ...process.env, COLLECTOR_MODE: 'local' },
          stdio: ['ignore', 'inherit', 'inherit'],
          windowsHide: true,
        },
      );

      record.child = child;
      record.pid = child.pid ?? null;
      record.state = 'running';
      record.lastStartedAt = new Date().toISOString();
      record.lastExitCode = null;
      record.lastError = null;
      record.nextRestartAt = null;
      record.manualRestart = false;

      child.once('close', (code, signal) => this.onExit(record, code, signal));
      child.once('error', (error) => {
        record.lastError = error.message;
        log.error('supervisor', 'collector process error', {
          sourceId: record.sourceId,
          role: record.role,
          error: error.message,
        });
      });

      log.info('supervisor', 'collector started', {
        sourceId: record.sourceId,
        role: record.role,
        pid: record.pid,
      });
    } catch (error) {
      record.state = 'backoff';
      record.lastError = error instanceof Error ? error.message : String(error);
      this.scheduleRestart(record);
    }
  }

  private onExit(
    record: WorkerRecord,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    record.child = null;
    record.pid = null;
    record.lastExitCode = code;

    if (this.shutdown || !this.active) {
      record.state = 'stopped';
      return;
    }

    if (record.manualRestart) {
      record.manualRestart = false;
      record.restarts = 0;
      record.state = 'backoff';
      record.nextRestartAt = new Date(Date.now() + MANUAL_RESTART_DELAY_MS).toISOString();
      record.restartTimer = setTimeout(() => {
        record.restartTimer = null;
        record.nextRestartAt = null;
        this.spawn(record);
      }, MANUAL_RESTART_DELAY_MS);
      return;
    }

    const reason = signal ? `killed by ${signal}` : `exited with code ${code ?? 'unknown'}`;
    record.lastError = `Collector ${reason}; restarting with backoff.`;
    log.warn('supervisor', 'collector stopped unexpectedly', {
      sourceId: record.sourceId,
      role: record.role,
      code,
      signal,
      restarts: record.restarts,
    });
    this.scheduleRestart(record);
  }

  private scheduleRestart(record: WorkerRecord): void {
    if (this.shutdown || !this.active || record.restartTimer) return;

    const delay = BACKOFF_MS[Math.min(record.restarts, BACKOFF_MS.length - 1)]!;
    record.state = 'backoff';
    record.nextRestartAt = new Date(Date.now() + delay).toISOString();
    record.restartTimer = setTimeout(() => {
      record.restartTimer = null;
      record.nextRestartAt = null;
      if (this.shutdown || !this.active) return;
      record.restarts += 1;
      this.spawn(record);
    }, delay);
    // Do not keep the hub alive solely for a pending restart timer.
    record.restartTimer.unref?.();
  }
}
