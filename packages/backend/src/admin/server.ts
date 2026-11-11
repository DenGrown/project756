/**
 * Local operator panel. Deliberately a separate process from the public API:
 * it can still authenticate, inspect the database and start/stop the backend
 * when the public API is down. Bind is loopback-only.
 */
import Fastify from 'fastify';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { getDb, runMigrations } from '../db/index.js';
import { log } from '../monitoring/logger.js';
import {
  attachAuthContext,
  authenticateToken,
  clearSessionCookie,
  csrfValid,
  ensureInitialAdmin,
  getAuthContext,
  isAdmin,
  listAudit,
  listSessions,
  listUsers,
  login,
  resetUserPassword,
  revokeSession,
  revokeUserSessions,
  sessionTokenFromRequest,
  setSessionCookie,
  setUserStatus,
  createUser,
} from '../auth.js';

const execFileAsync = promisify(execFile);
const PANEL_COOKIE = 'p756_admin_session';
/** Project root, independent of npm's workspace cwd (packages/backend). */
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const HTML_FILE = (() => {
  const local = fileURLToPath(new URL('./admin.html', import.meta.url));
  try {
    return readFileSync(local, 'utf8');
  } catch {
    return readFileSync(resolve(ROOT, 'packages/backend/src/admin/admin.html'), 'utf8');
  }
})();

type ServiceAction = 'start' | 'stop' | 'restart';
type ServiceTarget = 'all' | 'backend' | 'frontend';

function fail(reply: FastifyReply, status: number, message: string, details?: unknown) {
  return reply.status(status).send({ ok: false, error: { message, details } });
}

function ok<T>(reply: FastifyReply, data: T, extra: Record<string, unknown> = {}) {
  return reply.send({ ok: true, data, ...extra });
}

function parseBody(body: unknown): unknown {
  if (typeof body !== 'string') return body;
  if (!body.trim()) return {};
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function pathOf(request: FastifyRequest): string {
  return request.url.split('?')[0] ?? request.url;
}

function unsafe(method: string): boolean {
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
}

async function runScript(script: string, args: string[], timeout: number): Promise<void> {
  await execFileAsync('cmd.exe', ['/c', script, ...args], {
    cwd: ROOT,
    timeout,
    windowsHide: true,
  });
}

async function sc(action: 'start' | 'stop', service: string): Promise<string> {
  if (!service) throw new Error('Windows service name is not configured');
  const { stdout, stderr } = await execFileAsync('sc.exe', [action, service], {
    cwd: ROOT,
    timeout: 20_000,
    windowsHide: true,
  });
  return `${stdout}${stderr}`.trim();
}

async function killPort(port: number): Promise<void> {
  if (process.platform !== 'win32') return;
  const script = [
    `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1`,
    'if ($c) { taskkill /PID $c.OwningProcess /T /F | Out-Null }',
  ].join('; ');
  await execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    cwd: ROOT,
    timeout: 20_000,
    windowsHide: true,
  }).catch(() => undefined);
}

async function serviceAction(action: ServiceAction, target: ServiceTarget): Promise<void> {
  if (process.platform !== 'win32') throw new Error('Service control is implemented for Windows');

  const serviceFor = (which: 'backend' | 'frontend'): string =>
    which === 'backend' ? config.admin.backendService : config.admin.frontendService;
  const useServices = Boolean(config.admin.backendService || config.admin.frontendService);

  if (useServices) {
    const targets: Array<'backend' | 'frontend'> = target === 'all'
      ? ['backend', 'frontend']
      : [target];
    for (const which of targets) {
      const service = serviceFor(which);
      if (!service) {
        throw new Error(`Service name for ${which} is not configured`);
      }
      if (action === 'stop' || action === 'restart') await sc('stop', service);
      if (action === 'start' || action === 'restart') await sc('start', service);
    }
    return;
  }

  if (action === 'stop' || action === 'restart') {
    if (target === 'all') {
      // Synchronous so the panel reports a real failure instead of a silent
      // detached no-op. stop.cmd --no-pause leaves the panel itself running.
      await runScript('stop.cmd', ['--no-pause'], 30_000);
    } else {
      await killPort(target === 'backend' ? config.server.port : 5173);
    }
    if (action === 'restart') {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_500));
    }
  }

  if (action === 'start' || action === 'restart') {
    const args = target === 'all'
      ? ['--no-pause']
      : [`--${target}-only`, '--no-pause'];
    await runScript('start.cmd', args, 180_000);
  }
}

async function backendJson<T>(
  path: string,
  token: string,
): Promise<T> {
  const response = await fetch(
    `http://${config.server.host}:${config.server.port}${path}`,
    {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(12_000),
    },
  );
  const body = (await response.json().catch(() => null)) as
    | { ok?: boolean; data?: T; error?: { message?: string } }
    | null;
  if (!response.ok || !body?.ok) {
    throw new Error(body?.error?.message ?? `Backend HTTP ${response.status}`);
  }
  return body.data as T;
}

function tailLog(name: string, lines: number): string {
  const allowed = new Set(['backend', 'frontend', 'admin']);
  if (!allowed.has(name)) throw new Error('Unknown log');
  const file = resolve(ROOT, 'logs', `${name}.log`);
  try {
    const text = readFileSync(file, 'utf8');
    return text.split(/\r?\n/).slice(-Math.max(20, Math.min(lines, 1000))).join('\n');
  } catch {
    return '';
  }
}

function tokenOf(request: FastifyRequest): string {
  return sessionTokenFromRequest(request, PANEL_COOKIE) ?? '';
}

export async function buildAdminServer() {
  runMigrations();
  await ensureInitialAdmin();

  const app = Fastify({ logger: false });
  app.addContentTypeParser('*', { parseAs: 'string' }, (_request, body, done) => {
    done(null, body);
  });

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('cache-control', 'no-store');
    return payload;
  });

  app.get('/', async (_request, reply) => {
    reply.type('text/html; charset=utf-8').send(HTML_FILE);
  });

  app.get('/api/health', async (_request, reply) => ok(reply, { status: 'ok' }));

  app.post('/api/login', async (request, reply) => {
    const body = z.object({
      username: z.string().trim().min(1).max(64),
      password: z.string().min(1).max(256),
    }).safeParse(parseBody(request.body));
    if (!body.success) return fail(reply, 400, 'Invalid credentials payload');
    try {
      const result = await login(
        body.data.username,
        body.data.password,
        request.ip,
        typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : null,
      );
      if (result.user.role !== 'admin') {
        revokeSession(result.sessionId ?? '', result.user.id);
        return fail(reply, 403, 'Панель доступна только администратору');
      }
      // The panel is loopback HTTP even when the public app is behind HTTPS.
      setSessionCookie(reply, result.token, PANEL_COOKIE, false);
      return ok(reply, {
        user: result.user,
        csrfToken: result.csrfToken,
        expiresAt: result.expiresAt,
      });
    } catch (error) {
      return fail(reply, 401, error instanceof Error ? error.message : 'Login failed');
    }
  });

  app.addHook('onRequest', async (request, reply) => {
    const path = pathOf(request);
    if (!path.startsWith('/api/')) return;
    if (path === '/api/login' || path === '/api/health') return;

    const token = sessionTokenFromRequest(request, PANEL_COOKIE);
    const context = authenticateToken(token);
    if (!context || !isAdmin(context)) return fail(reply, 401, 'Admin authentication required');
    attachAuthContext(request, context);
    if (unsafe(request.method) && !csrfValid(request, context)) {
      return fail(reply, 403, 'CSRF token is required');
    }
  });

  app.get('/api/me', async (request, reply) => {
    const context = getAuthContext(request)!;
    return ok(reply, {
      user: context.user,
      csrfToken: context.csrfToken,
      expiresAt: context.expiresAt,
    });
  });

  app.post('/api/logout', async (request, reply) => {
    const context = getAuthContext(request)!;
    revokeSession(context.sessionId, context.user.id);
    clearSessionCookie(reply, PANEL_COOKIE, false);
    return ok(reply, { loggedOut: true });
  });

  app.get('/api/status', async (request, reply) => {
    const token = tokenOf(request);
    const backend = await fetch(
      `http://${config.server.host}:${config.server.port}/api/health`,
      { signal: AbortSignal.timeout(4_000) },
    )
      .then(async (response) => response.ok ? (await response.json()).data : null)
      .catch(() => null);
    const frontend = await fetch('http://127.0.0.1:5173', {
      signal: AbortSignal.timeout(4_000),
    }).then((response) => response.ok).catch(() => false);
    const users = listUsers();
    const sessions = listSessions();
    return ok(reply, {
      backend: backend ? 'up' : 'down',
      frontend: frontend ? 'up' : 'down',
      panel: 'up',
      backendHealth: backend,
      counts: {
        users: users.length,
        admins: users.filter((user) => user.role === 'admin').length,
        banned: users.filter((user) => user.status === 'banned').length,
        sessions: sessions.length,
      },
      services: {
        backendService: config.admin.backendService || null,
        frontendService: config.admin.frontendService || null,
      },
      tokenPresent: Boolean(token),
    });
  });

  app.get('/api/users', async (_request, reply) => ok(reply, listUsers()));

  app.post('/api/users', async (request, reply) => {
    const body = z.object({
      username: z.string().trim().min(3).max(64),
      password: z.string().min(8).max(256),
      role: z.enum(['user', 'admin']).default('user'),
      displayName: z.string().max(100).optional(),
    }).safeParse(parseBody(request.body));
    if (!body.success) return fail(reply, 400, 'Invalid user payload', body.error.flatten());
    try {
      const user = await createUser({
        ...body.data,
        actor: getAuthContext(request)!.user.id,
      });
      return ok(reply, user);
    } catch (error) {
      return fail(reply, 400, error instanceof Error ? error.message : 'User creation failed');
    }
  });

  app.post('/api/users/:id/status', async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    const body = z.object({ status: z.enum(['active', 'banned']) }).safeParse(parseBody(request.body));
    if (!params.success || !body.success) return fail(reply, 400, 'Invalid user status');
    const actor = getAuthContext(request)!.user;
    if (params.data.id === actor.id && body.data.status === 'banned') {
      return fail(reply, 400, 'Нельзя заблокировать самого себя');
    }
    try {
      return ok(reply, await setUserStatus(params.data.id, body.data.status, actor.id));
    } catch (error) {
      return fail(reply, 400, error instanceof Error ? error.message : 'Status update failed');
    }
  });

  app.post('/api/users/:id/password', async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    const body = z.object({ password: z.string().min(8).max(256) }).safeParse(parseBody(request.body));
    if (!params.success || !body.success) return fail(reply, 400, 'Invalid password payload');
    try {
      await resetUserPassword(params.data.id, body.data.password, getAuthContext(request)!.user.id);
      return ok(reply, { updated: true });
    } catch (error) {
      return fail(reply, 400, error instanceof Error ? error.message : 'Password reset failed');
    }
  });

  app.post('/api/users/:id/revoke', async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!params.success) return fail(reply, 400, 'Invalid user id');
    return ok(reply, {
      revoked: revokeUserSessions(params.data.id, getAuthContext(request)!.user.id),
    });
  });

  app.get('/api/sessions', async (_request, reply) => ok(reply, listSessions()));

  app.post('/api/sessions/:id/revoke', async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!params.success) return fail(reply, 400, 'Invalid session id');
    revokeSession(params.data.id, getAuthContext(request)!.user.id);
    return ok(reply, { revoked: true });
  });

  app.get('/api/audit', async (_request, reply) => ok(reply, listAudit(200)));

  app.get('/api/backend/sources', async (request, reply) => {
    try {
      return ok(reply, await backendJson('/api/sources', tokenOf(request)));
    } catch (error) {
      return fail(reply, 502, error instanceof Error ? error.message : 'Backend unavailable');
    }
  });

  app.get('/api/backend/collectors', async (request, reply) => {
    try {
      return ok(reply, await backendJson('/api/collectors', tokenOf(request)));
    } catch (error) {
      return fail(reply, 502, error instanceof Error ? error.message : 'Backend unavailable');
    }
  });

  /*
   * Prematch and live collectors are separate worker sets with different
   * cadences. The dashboard must not infer live freshness from the prematch
   * snapshot: a source can poll live at 0.5 s while the prematch table is 10 s
   * old. Expose both arrays to the panel.
   */
  app.get('/api/backend/collectors/live', async (request, reply) => {
    try {
      return ok(reply, await backendJson('/api/collectors/live', tokenOf(request)));
    } catch (error) {
      return fail(reply, 502, error instanceof Error ? error.message : 'Backend unavailable');
    }
  });

  app.get('/api/backend/stats', async (request, reply) => {
    try {
      return ok(reply, await backendJson('/api/stats', tokenOf(request)));
    } catch (error) {
      return fail(reply, 502, error instanceof Error ? error.message : 'Backend unavailable');
    }
  });

  app.get('/api/backend/history', async (request, reply) => {
    const query = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) })
      .safeParse(request.query);
    if (!query.success) return fail(reply, 400, 'Invalid history query');
    try {
      return ok(reply, await backendJson(
        `/api/history?limit=${query.data.limit}`,
        tokenOf(request),
      ));
    } catch (error) {
      return fail(reply, 502, error instanceof Error ? error.message : 'Backend unavailable');
    }
  });

  app.get('/api/logs', async (request, reply) => {
    const query = z.object({
      name: z.enum(['backend', 'frontend', 'admin']).default('backend'),
      lines: z.coerce.number().int().min(20).max(1000).default(200),
    }).safeParse(request.query);
    if (!query.success) return fail(reply, 400, 'Invalid log query');
    return ok(reply, { name: query.data.name, text: tailLog(query.data.name, query.data.lines) });
  });

  app.post('/api/service/:action', async (request, reply) => {
    const params = z.object({ action: z.enum(['start', 'stop', 'restart']) }).safeParse(request.params);
    const body = z.object({ target: z.enum(['all', 'backend', 'frontend']).default('all') })
      .safeParse(parseBody(request.body));
    if (!params.success || !body.success) return fail(reply, 400, 'Invalid service action');
    try {
      await serviceAction(params.data.action, body.data.target);
      return ok(reply, { accepted: true, action: params.data.action, target: body.data.target });
    } catch (error) {
      return fail(reply, 500, error instanceof Error ? error.message : 'Service action failed');
    }
  });

  return app;
}

async function main(): Promise<void> {
  const app = await buildAdminServer();
  await app.listen({ host: config.admin.host, port: config.admin.port });
  log.info('admin', `panel listening on http://${config.admin.host}:${config.admin.port}`);
}

main().catch((error) => {
  log.error('admin', 'fatal startup error', error);
  process.exit(1);
});
