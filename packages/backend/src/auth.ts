import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { getDb } from './db/index.js';
import { config } from './config.js';
import { log } from './monitoring/logger.js';
import { hashPassword, verifyPassword } from './password.js';

export { hashPassword, verifyPassword } from './password.js';

/**
 * Local account/session layer.
 *
 * Passwords use Node's built-in scrypt (N=16384, r=8, p=1), which is the
 * memory-hard KDF available without a native dependency. Session tokens are
 * random 256-bit values; only their SHA-256 digest is stored, so a database
 * copy cannot be replayed as a live cookie. CSRF tokens are separate random
 * values bound to the session.
 */

export type Role = 'user' | 'admin';
export type UserStatus = 'active' | 'banned';

export interface AuthUser {
  id: string;
  username: string;
  displayName: string | null;
  role: Role;
  status: UserStatus;
  createdAt: string;
  lastLoginAt: string | null;
  /** Venues picked on the first-login page; null means onboarding is pending. */
  selectedSources: string[] | null;
  onboardedAt: string | null;
}

export interface AuthContext {
  user: AuthUser;
  sessionId: string;
  csrfToken: string;
  expiresAt: string;
}

interface UserRow {
  id: string;
  username: string;
  display_name: string | null;
  password_hash: string;
  role: Role;
  status: UserStatus;
  created_at: string;
  updated_at: string;
  last_login_at: string | null;
  selected_sources_json: string | null;
  onboarded_at: string | null;
}

interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  csrf_token: string;
  created_at: string;
  expires_at: string;
  last_seen_at: string;
  revoked_at: string | null;
}

const authContexts = new WeakMap<object, AuthContext>();
const loginHits = new Map<string, { count: number; resetAt: number }>();

function nowIso(): string {
  return new Date().toISOString();
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function parseSelectedSources(value: string | null): string[] | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return null;
  }
}

function userFromRow(row: UserRow): AuthUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    selectedSources: parseSelectedSources(row.selected_sources_json ?? null),
    onboardedAt: row.onboarded_at ?? null,
  };
}

function findUserRow(username: string): UserRow | undefined {
  return getDb()
    .prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE')
    .get(username) as UserRow | undefined;
}

export function findUser(username: string): AuthUser | null {
  const row = findUserRow(username);
  return row ? userFromRow(row) : null;
}

export function findUserById(id: string): AuthUser | null {
  const row = getDb().prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  return row ? userFromRow(row) : null;
}

export function listUsers(): AuthUser[] {
  const rows = getDb()
    .prepare('SELECT * FROM users ORDER BY created_at ASC')
    .all() as unknown as UserRow[];
  return rows.map(userFromRow);
}

export function listSessions(): Array<AuthContext & { createdAt: string; lastSeenAt: string; ip: string | null; userAgent: string | null }> {
  const rows = getDb()
    .prepare(
      `SELECT s.*, u.username, u.display_name, u.role, u.status, u.created_at AS user_created_at,
              u.last_login_at, u.selected_sources_json, u.onboarded_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.revoked_at IS NULL AND s.expires_at > ?
        ORDER BY s.created_at DESC`,
    )
    .all(nowIso()) as unknown as Array<SessionRow & {
      username: string;
      display_name: string | null;
      role: Role;
      status: UserStatus;
      user_created_at: string;
      last_login_at: string | null;
      selected_sources_json: string | null;
      onboarded_at: string | null;
      ip: string | null;
      user_agent: string | null;
    }>;

  return rows.map((row) => ({
    user: {
      id: row.user_id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      status: row.status,
      createdAt: row.user_created_at,
      lastLoginAt: row.last_login_at,
      selectedSources: parseSelectedSources(row.selected_sources_json ?? null),
      onboardedAt: row.onboarded_at ?? null,
    },
    sessionId: row.id,
    csrfToken: row.csrf_token,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    ip: row.ip,
    userAgent: row.user_agent,
  }));
}

export async function createUser(input: {
  username: string;
  password: string;
  role: Role;
  displayName?: string | null;
  actor?: string;
}): Promise<AuthUser> {
  const username = input.username.trim();
  if (findUserRow(username)) throw new Error('Пользователь с таким логином уже существует');
  if (input.password.length < 8) throw new Error('Пароль должен быть не короче 8 символов');
  const id = randomUUID();
  const timestamp = nowIso();
  const passwordHash = await hashPassword(input.password);
  getDb()
    .prepare(
      `INSERT INTO users
         (id, username, display_name, password_hash, role, status, created_at, updated_at, last_login_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
    )
    .run(id, username, input.displayName?.trim() || null, passwordHash, input.role, timestamp, timestamp);
  audit(input.actor ?? 'system', 'user.create', id, { username, role: input.role });
  return findUserById(id)!;
}

export function setUserVenues(
  userId: string,
  sources: string[],
  actor = 'system',
): AuthUser {
  const user = findUserById(userId);
  if (!user) throw new Error('Пользователь не найден');
  const clean = [...new Set(sources.map((value) => value.trim()).filter(Boolean))];
  getDb()
    .prepare('UPDATE users SET selected_sources_json = ?, onboarded_at = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(clean), nowIso(), nowIso(), userId);
  audit(actor, 'user.venues', userId, { sources: clean });
  return findUserById(userId)!;
}

export async function setUserStatus(
  id: string,
  status: UserStatus,
  actor = 'system',
): Promise<AuthUser> {
  const user = findUserById(id);
  if (!user) throw new Error('Пользователь не найден');
  getDb()
    .prepare('UPDATE users SET status = ?, updated_at = ? WHERE id = ?')
    .run(status, nowIso(), id);
  if (status === 'banned') {
    getDb()
      .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
      .run(nowIso(), id);
  }
  audit(actor, status === 'banned' ? 'user.ban' : 'user.unban', id, { username: user.username });
  return findUserById(id)!;
}

export async function resetUserPassword(
  id: string,
  password: string,
  actor = 'system',
): Promise<void> {
  const user = findUserById(id);
  if (!user) throw new Error('Пользователь не найден');
  if (password.length < 8) throw new Error('Пароль должен быть не короче 8 символов');
  const hash = await hashPassword(password);
  getDb()
    .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
    .run(hash, nowIso(), id);
  getDb()
    .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .run(nowIso(), id);
  audit(actor, 'user.password_reset', id, { username: user.username });
}

function checkLoginRate(ip: string, username: string): void {
  const key = `${ip}:${username.toLowerCase()}`;
  const now = Date.now();
  const entry = loginHits.get(key);
  if (!entry || now > entry.resetAt) {
    loginHits.set(key, { count: 1, resetAt: now + 60_000 });
    return;
  }
  entry.count += 1;
  if (entry.count > config.auth.loginRateLimitPerMinute) {
    throw new Error('Слишком много попыток входа; попробуйте через минуту');
  }
}

export async function login(
  username: string,
  password: string,
  ip: string,
  userAgent: string | null,
): Promise<{ token: string; csrfToken: string; user: AuthUser; expiresAt: string; sessionId: string }> {
  checkLoginRate(ip, username);
  const row = findUserRow(username);
  if (!row || !(await verifyPassword(password, row.password_hash))) {
    audit(null, 'auth.login_failed', null, { username });
    throw new Error('Неверный логин или пароль');
  }
  if (row.status !== 'active') {
    audit(row.id, 'auth.login_banned', row.id, { username: row.username });
    throw new Error('Пользователь заблокирован');
  }

  const token = randomBytes(32).toString('base64url');
  const csrfToken = randomBytes(32).toString('base64url');
  const id = randomUUID();
  const createdAt = nowIso();
  const expiresAt = new Date(
    Date.now() + config.auth.sessionTtlHours * 3_600_000,
  ).toISOString();

  getDb()
    .prepare(
      `INSERT INTO sessions
         (id, user_id, token_hash, csrf_token, created_at, expires_at, last_seen_at, ip, user_agent, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .run(id, row.id, hashToken(token), csrfToken, createdAt, expiresAt, createdAt, ip, userAgent);
  getDb().prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(createdAt, row.id);
  audit(row.id, 'auth.login', row.id, { username: row.username, ip });

  return { token, csrfToken, user: findUserById(row.id)!, expiresAt, sessionId: id };
}

export function authenticateToken(token: string | null): AuthContext | null {
  if (!token) return null;
  const row = getDb()
    .prepare(
      `SELECT s.*, u.username, u.display_name, u.role, u.status, u.created_at AS user_created_at,
              u.last_login_at, u.selected_sources_json, u.onboarded_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`,
    )
    .get(hashToken(token), nowIso()) as unknown as (SessionRow & {
      username: string;
      display_name: string | null;
      role: Role;
      status: UserStatus;
      user_created_at: string;
      last_login_at: string | null;
      selected_sources_json: string | null;
      onboarded_at: string | null;
    }) | undefined;

  if (!row || row.status !== 'active') return null;
  const lastSeen = Date.parse(row.last_seen_at);
  if (!Number.isFinite(lastSeen) || Date.now() - lastSeen > 60_000) {
    getDb().prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(nowIso(), row.id);
  }
  return {
    user: {
      id: row.user_id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      status: row.status,
      createdAt: row.user_created_at,
      lastLoginAt: row.last_login_at,
      selectedSources: parseSelectedSources(row.selected_sources_json ?? null),
      onboardedAt: row.onboarded_at ?? null,
    },
    sessionId: row.id,
    csrfToken: row.csrf_token,
    expiresAt: row.expires_at,
  };
}

export function revokeSession(id: string, actor = 'system'): void {
  getDb().prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').run(nowIso(), id);
  audit(actor, 'session.revoke', id, null);
}

export function revokeUserSessions(userId: string, actor = 'system'): number {
  const result = getDb()
    .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .run(nowIso(), userId);
  audit(actor, 'session.revoke_user', userId, null);
  return Number(result.changes ?? 0);
}

export function audit(
  actorUserId: string | null,
  action: string,
  target: string | null,
  details: unknown,
): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO audit_log (actor_user_id, action, target, details_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(actorUserId, action, target, JSON.stringify(details ?? null), nowIso());
  } catch (error) {
    log.warn('auth', 'audit write failed', { error: error instanceof Error ? error.message : String(error) });
  }
}

export function listAudit(limit = 100): unknown[] {
  return getDb()
    .prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?')
    .all(limit) as unknown[];
}

export function readCookie(request: FastifyRequest, name: string): string | null {
  const header = request.headers.cookie;
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      return decodeURIComponent(part.slice(separator + 1).trim());
    }
  }
  return null;
}

export function sessionTokenFromRequest(
  request: FastifyRequest,
  cookieName = config.auth.cookieName,
): string | null {
  const authorization = request.headers.authorization;
  if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) {
    return authorization.slice(7).trim() || null;
  }
  return readCookie(request, cookieName);
}

export function attachAuthContext(request: FastifyRequest, context: AuthContext): void {
  authContexts.set(request, context);
}

export function getAuthContext(request: FastifyRequest): AuthContext | null {
  return authContexts.get(request) ?? null;
}

export function csrfValid(request: FastifyRequest, context: AuthContext): boolean {
  const supplied = request.headers['x-csrf-token'];
  if (typeof supplied !== 'string') return false;
  const expected = Buffer.from(context.csrfToken);
  const actual = Buffer.from(supplied);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function setSessionCookie(
  reply: FastifyReply,
  token: string,
  cookieName = config.auth.cookieName,
  secure = config.auth.cookieSecure,
): void {
  const parts = [
    `${cookieName}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.round(config.auth.sessionTtlHours * 3600)}`,
  ];
  if (secure) parts.push('Secure');
  reply.header('set-cookie', parts.join('; '));
}

export function clearSessionCookie(
  reply: FastifyReply,
  cookieName = config.auth.cookieName,
  secure = config.auth.cookieSecure,
): void {
  const parts = [`${cookieName}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  reply.header('set-cookie', parts.join('; '));
}

export function isAdmin(context: AuthContext | null): boolean {
  return context?.user.role === 'admin' && context.user.status === 'active';
}

/**
 * Local scripts (status.cmd) and the admin panel need a machine credential that
 * does not depend on a browser session. It is generated once into data/ and is
 * never exposed by a public route.
 */
export function localAdminToken(): string {
  if (config.server.adminToken) return config.server.adminToken;
  const file = resolve('data/admin-token.txt');
  try {
    if (existsSync(file)) {
      const value = readFileSync(file, 'utf8').trim();
      if (value) return value;
    }
    mkdirSync(dirname(file), { recursive: true });
    const token = randomBytes(32).toString('base64url');
    writeFileSync(file, `${token}\n`, { mode: 0o600 });
    log.warn('auth', 'local admin token generated', { file });
    return token;
  } catch (error) {
    log.warn('auth', 'local admin token unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
    return '';
  }
}

export async function ensureInitialAdmin(): Promise<void> {
  const row = getDb().prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
  if (Number(row.c) > 0) {
    localAdminToken();
    return;
  }

  const username = config.auth.initialAdminUsername;
  const generated = !config.auth.initialAdminPassword;
  const password = config.auth.initialAdminPassword || randomBytes(15).toString('base64url');
  await createUser({ username, password, role: 'admin', displayName: 'Administrator' });

  if (generated) {
    const file = resolve('data/initial-admin-password.txt');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `username=${username}\npassword=${password}\n`, { mode: 0o600 });
    log.warn('auth', 'initial admin created; one-time password written to data/initial-admin-password.txt', {
      username,
      file,
    });
  } else {
    log.info('auth', 'initial admin created from ADMIN_PASSWORD', { username });
  }
  localAdminToken();
}
