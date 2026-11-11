import {
  isCanonicalEventStatus,
  normalizeStatusSource,
  type CanonicalEventStatus,
} from './eventStatus.js';

/**
 * Polymarket's public sports push feed.
 *
 * Observed protocol (read-only probe):
 *   - wss://sports-api.polymarket.com/ws needs no subscription;
 *   - the server sends a PING text frame every 15 s; the client answers PONG;
 *   - a score frame carries `gameId`, `leagueAbbreviation`, `homeTeam`,
 *     `awayTeam`, `status`, `score`, `period`, `live` and `ended`.
 *
 * The feed is a status observation only. A missing frame is NOT proof that a
 * match is not live, and Gamma's schedule is never used to infer live state.
 */

export const POLYMARKET_SPORTS_WS_SOURCE = 'polymarket-sports-ws';

export interface PolymarketSportsFrame {
  gameId: string;
  leagueAbbreviation: string | null;
  homeTeam: string | null;
  awayTeam: string | null;
  status: string | null;
  score: string | null;
  period: string | null;
  live: boolean | null;
  ended: boolean | null;
  raw: Record<string, unknown>;
}

export type ParsedSportsMessage =
  | { kind: 'ping' }
  | { kind: 'pong' }
  | { kind: 'update'; frames: PolymarketSportsFrame[] }
  | { kind: 'ignore'; reason: string };

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function bool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function gameIdOf(record: Record<string, unknown>): string | null {
  const raw = record.gameId ?? record.game_id;
  if (typeof raw === 'string') return text(raw);
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return null;
}

/** A text/JSON heartbeat is not a game row. */
function heartbeatKind(value: unknown): 'ping' | 'pong' | null {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    // An "empty PING" is still a liveness signal; answering PONG is harmless.
    if (normalized === '' || normalized === 'ping') return 'ping';
    if (normalized === 'pong') return 'pong';
    return null;
  }
  const record = object(value);
  if (!record) return null;
  if (Object.keys(record).length === 0) return 'ping';
  const label = record.type ?? record.event ?? record.action ?? record.op;
  if (typeof label !== 'string') return null;
  const normalized = label.trim().toLowerCase();
  if (normalized === 'ping') return 'ping';
  if (normalized === 'pong') return 'pong';
  return null;
}

function frameFrom(value: unknown): PolymarketSportsFrame | null {
  const record = object(value);
  if (!record) return null;
  const gameId = gameIdOf(record);
  if (!gameId) return null;
  return {
    gameId,
    leagueAbbreviation: text(record.leagueAbbreviation ?? record.league_abbreviation),
    homeTeam: text(record.homeTeam ?? record.home_team),
    awayTeam: text(record.awayTeam ?? record.away_team),
    status: text(record.status),
    score: text(record.score),
    period: text(record.period),
    live: bool(record.live),
    ended: bool(record.ended),
    raw: record,
  };
}

/**
 * Parse one WebSocket message. The feed has been observed as a single score
 * object, but arrays are accepted so a future batched frame cannot be silently
 * dropped.
 */
export function parsePolymarketSportsMessage(data: unknown): ParsedSportsMessage {
  let parsed: unknown = data;
  if (typeof data === 'string') {
    const heartbeat = heartbeatKind(data);
    if (heartbeat) return { kind: heartbeat };
    try {
      parsed = JSON.parse(data);
    } catch {
      return { kind: 'ignore', reason: 'message is not JSON' };
    }
  }

  const heartbeat = heartbeatKind(parsed);
  if (heartbeat) return { kind: heartbeat };

  if (Array.isArray(parsed)) {
    const frames = parsed.map(frameFrom).filter((frame): frame is PolymarketSportsFrame => frame !== null);
    return frames.length > 0
      ? { kind: 'update', frames }
      : { kind: 'ignore', reason: 'batch has no gameId rows' };
  }

  const frame = frameFrom(parsed);
  if (frame) return { kind: 'update', frames: [frame] };
  return { kind: 'ignore', reason: 'message has no gameId' };
}

function normalizeToken(value: string | null): string {
  return (value ?? '').trim().toLowerCase();
}

/**
 * Conservative provider-status mapping. Schedule/clock is never consulted:
 * only the frame's own fields can move a match to running/finished.
 *
 * `delayed` maps to postponed, not running. A delayed match can still be live,
 * but only when a later frame explicitly says `live`/`running`.
 */
export function mapPolymarketSportsStatus(
  frame: Pick<PolymarketSportsFrame, 'status' | 'live' | 'ended'>,
): CanonicalEventStatus | null {
  const token = normalizeToken(frame.status).replace(/[\s-]+/g, '_');

  if ([
    'canceled', 'cancelled', 'aborted', 'void', 'voided',
  ].includes(token)) return 'canceled';

  if ([
    'postponed', 'delayed', 'deferred',
  ].includes(token)) return 'postponed';

  if ([
    'finished', 'ended', 'final', 'completed', 'complete', 'closed', 'settled', 'ft',
  ].includes(token)) return 'finished';

  if ([
    'paused', 'suspended', 'interrupted', 'halted', 'halftime', 'half_time', 'break', 'timeout',
  ].includes(token)) return 'paused';

  if ([
    'live', 'running', 'in_progress', 'inprogress', 'in_play', 'inplay', 'playing', 'started',
  ].includes(token)) return 'running';

  if ([
    'scheduled', 'upcoming', 'not_started', 'notstarted', 'prematch', 'pre_match', 'pending',
  ].includes(token)) return 'scheduled';

  // No recognised status text: use only explicit provider flags.
  if (frame.ended === true) return 'finished';
  if (frame.live === true) return 'running';
  return null;
}

/** Human-readable detail for the registry; score/period stay out of logic. */
export function polymarketSportsStatusDetail(frame: PolymarketSportsFrame): string | null {
  const parts: string[] = [];
  if (frame.status) parts.push(`status=${frame.status}`);
  if (frame.score) parts.push(`score=${frame.score}`);
  if (frame.period) parts.push(`period=${frame.period}`);
  if (frame.live !== null) parts.push(`live=${frame.live}`);
  if (frame.ended !== null) parts.push(`ended=${frame.ended}`);
  return parts.length > 0 ? parts.join('; ').slice(0, 2000) : null;
}

/** Status source used by the registry; it maps to provider id 'polymarket-sports-ws'. */
export function polymarketSportsStatusSource(): string {
  return normalizeStatusSource(POLYMARKET_SPORTS_WS_SOURCE) ?? POLYMARKET_SPORTS_WS_SOURCE;
}

export function isCanonicalStatus(value: unknown): value is CanonicalEventStatus {
  return isCanonicalEventStatus(value);
}
