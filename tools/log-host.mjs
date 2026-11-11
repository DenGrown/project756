#!/usr/bin/env node
/**
 * Small stdout/stderr log host for the dev servers.
 *
 * CMD redirection (`>> backend.log`) keeps the file locked, so a separate
 * process cannot rotate it. This host owns the file instead: the child writes
 * into a pipe, the host appends to the current log, and can close -> archive ->
 * reopen safely on Windows.
 *
 * Rotation:
 *   - on start, and every LOG_ROTATE_CHECK_MS, if the file is at least
 *     LOG_MAX_BYTES or its date changed;
 *   - archives go to logs/archive/<name>-YYYYMMDD-HHMMSS.log;
 *   - archives older than LOG_RETENTION_DAYS are deleted.
 *
 * Usage:
 *   node tools/log-host.mjs backend npm.cmd run dev:backend
 *   node tools/log-host.mjs frontend npm.cmd run dev --workspace frontend -- --host 127.0.0.1
 */
import { spawn } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const logName = process.argv[2];
const command = process.argv[3];
const commandArgs = process.argv.slice(4);

if (!logName || !command) {
  console.error('Usage: node tools/log-host.mjs <name> <command> [args...]');
  process.exit(2);
}

const logDir = resolve(process.env.P756_LOG_DIR ?? join(root, 'logs'));
const archiveDir = join(logDir, 'archive');
const logFile = join(logDir, `${logName}.log`);
const maxBytes = Math.max(1024, Number(process.env.LOG_MAX_BYTES ?? 50 * 1024 * 1024));
const retentionDays = Math.max(1, Number(process.env.LOG_RETENTION_DAYS ?? 10.5));
const checkMs = Math.max(5_000, Number(process.env.LOG_ROTATE_CHECK_MS ?? 60_000));

mkdirSync(archiveDir, { recursive: true });

let stream = null;
let rotating = false;
let finished = false;
let pending = [];
let rotationTimer = null;

function dateKey(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function archiveName() {
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  let candidate = join(archiveDir, `${logName}-${stamp}.log`);
  let suffix = 1;
  while (existsSync(candidate)) {
    candidate = join(archiveDir, `${logName}-${stamp}-${suffix}.log`);
    suffix += 1;
  }
  return candidate;
}

function cleanupArchives() {
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  let removed = 0;
  try {
    for (const name of readdirSync(archiveDir)) {
      if (!name.startsWith(`${logName}-`) || !name.endsWith('.log')) continue;
      const path = join(archiveDir, name);
      try {
        if (statSync(path).mtimeMs < cutoff) {
          unlinkSync(path);
          removed += 1;
        }
      } catch {
        // A file can disappear between readdir and stat; keep the host alive.
      }
    }
  } catch {
    // Archiving is maintenance; never kill the dev server because of it.
  }
  if (removed > 0) {
    console.log(`[log-host] removed ${removed} archive(s) older than ${retentionDays} days`);
  }
}

function openLog() {
  stream = createWriteStream(logFile, { flags: 'a' });
  stream.on('error', (error) => {
    console.error(`[log-host] ${logName}: cannot write ${logFile}: ${error.message}`);
  });
}

function writeLog(chunk) {
  if (rotating || stream === null) {
    pending.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return;
  }
  stream.write(chunk);
}

async function rotate(reason) {
  if (rotating || finished) return;
  rotating = true;
  const oldStream = stream;
  stream = null;
  if (oldStream) {
    await new Promise((resolveClose) => oldStream.end(resolveClose));
  }
  try {
    if (existsSync(logFile)) renameSync(logFile, archiveName());
  } catch (error) {
    console.error(`[log-host] ${logName}: archive failed: ${error.message}`);
  }
  openLog();
  for (const chunk of pending) stream.write(chunk);
  pending = [];
  rotating = false;
  cleanupArchives();
  console.log(`[log-host] ${logName}: rotated (${reason})`);
}

async function rotateIfNeeded(reason) {
  if (rotating || finished) return;
  let info;
  try {
    info = statSync(logFile);
  } catch {
    return;
  }
  const tooLarge = info.size >= maxBytes;
  const dayChanged = dateKey(info.mtimeMs) !== dateKey(Date.now());
  if (tooLarge || dayChanged) await rotate(reason);
}

function quoteForCmd(value) {
  if (!/[ \t"&|<>^]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

function startChild() {
  const commandLine = [command, ...commandArgs].map(quoteForCmd).join(' ');
  const onWindows = process.platform === 'win32';
  const child = onWindows
    ? spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', commandLine], {
      cwd: root,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    : spawn(command, commandArgs, {
      cwd: root,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

  child.stdout?.on('data', writeLog);
  child.stderr?.on('data', writeLog);
  child.on('error', (error) => {
    writeLog(`[log-host] child failed: ${error.message}\n`);
    finish(1);
  });
  child.on('close', (code) => finish(code ?? 1));

  const stop = () => {
    try {
      if (onWindows && child.pid) {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      // The child may already be gone.
    }
    finish(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

function finish(code) {
  if (finished) return;
  finished = true;
  if (rotationTimer) clearInterval(rotationTimer);
  const exit = () => {
    if (stream) stream.end(() => process.exit(code));
    else process.exit(code);
  };
  if (rotating) {
    setTimeout(exit, 500);
  } else {
    exit();
  }
}

openLog();
cleanupArchives();
void rotateIfNeeded('startup');
rotationTimer = setInterval(() => { void rotateIfNeeded('interval'); }, checkMs);
rotationTimer.unref?.();
startChild();
