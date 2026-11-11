import { WebSocket as UndiciWebSocket } from 'undici';
import {
  parsePolymarketSportsMessage,
  type PolymarketSportsFrame,
} from './polymarketSports.js';

/**
 * Minimal socket surface, so tests can drive recorded frames without a network
 * and the production path can use Node/undici's WebSocket.
 */
export interface SportsWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

export type SportsWebSocketFactory = (url: string) => SportsWebSocketLike;

export type PolymarketSportsWsState =
  | 'disabled'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'degraded'
  | 'stopped';

export interface PolymarketSportsWsHealth {
  enabled: boolean;
  url: string;
  state: PolymarketSportsWsState;
  connected: boolean;
  lastConnectedAt: string | null;
  lastMessageAt: string | null;
  lastPingAt: string | null;
  lastPongAt: string | null;
  lastError: string | null;
  reconnects: number;
  framesReceived: number;
}

export interface PolymarketSportsWsOptions {
  url: string;
  enabled?: boolean;
  onFrames: (frames: PolymarketSportsFrame[]) => void;
  onError?: (error: Error) => void;
  now?: () => Date;
  webSocketFactory?: SportsWebSocketFactory;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** A socket that sends neither a game frame nor PING for this long is recycled. */
  pingTimeoutMs?: number;
  /** Injectable for deterministic reconnect tests. */
  random?: () => number;
}

const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_PING_TIMEOUT_MS = 45_000;
const OPEN = 1;

function messageText(data: unknown): string | null {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  return null;
}

function errorText(event: unknown): string {
  if (event instanceof Error) return event.message;
  if (event && typeof event === 'object') {
    const message = (event as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  return 'WebSocket error';
}

/**
 * Read-only client for `wss://sports-api.polymarket.com/ws`.
 *
 * It reconnects with bounded exponential backoff, answers PING with PONG and
 * reports an honest health snapshot. It never writes its observations into
 * matching/engine state directly; the caller decides what to persist.
 */
export class PolymarketSportsWsClient {
  private readonly url: string;
  private readonly enabled: boolean;
  private readonly onFrames: (frames: PolymarketSportsFrame[]) => void;
  private readonly onError: (error: Error) => void;
  private readonly now: () => Date;
  private readonly factory: SportsWebSocketFactory;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly pingTimeoutMs: number;
  private readonly random: () => number;

  private socket: SportsWebSocketLike | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private staleTimer: NodeJS.Timeout | null = null;
  private stopped = true;
  private reconnectAttempts = 0;
  private received = 0;
  private health: PolymarketSportsWsHealth;

  constructor(options: PolymarketSportsWsOptions) {
    this.url = options.url;
    this.enabled = options.enabled ?? true;
    this.onFrames = options.onFrames;
    this.onError = options.onError ?? (() => undefined);
    this.now = options.now ?? (() => new Date());
    this.factory = options.webSocketFactory ?? ((url) => {
      return new UndiciWebSocket(url) as unknown as SportsWebSocketLike;
    });
    this.reconnectBaseMs = Math.max(50, options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
    this.reconnectMaxMs = Math.max(
      this.reconnectBaseMs,
      options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS,
    );
    this.pingTimeoutMs = Math.max(1_000, options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS);
    this.random = options.random ?? Math.random;
    this.health = this.baseHealth(this.enabled ? 'stopped' : 'disabled');
  }

  private baseHealth(state: PolymarketSportsWsState): PolymarketSportsWsHealth {
    return {
      enabled: this.enabled,
      url: this.url,
      state,
      connected: state === 'connected',
      lastConnectedAt: null,
      lastMessageAt: null,
      lastPingAt: null,
      lastPongAt: null,
      lastError: null,
      reconnects: 0,
      framesReceived: 0,
    };
  }

  start(): void {
    if (!this.enabled || !this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState === OPEN) {
      try {
        socket.close(1000, 'shutdown');
      } catch {
        /* already closed */
      }
    }
    this.health = {
      ...this.health,
      state: this.enabled ? 'stopped' : 'disabled',
      connected: false,
    };
  }

  status(): PolymarketSportsWsHealth {
    return { ...this.health };
  }

  private connect(): void {
    if (this.stopped) return;
    this.reconnectTimer = null;
    this.health = {
      ...this.health,
      state: this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting',
      connected: false,
    };

    let socket: SportsWebSocketLike;
    try {
      socket = this.factory(this.url);
    } catch (error) {
      this.recordError(error instanceof Error ? error.message : 'WebSocket construction failed');
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.addEventListener('open', () => {
      if (this.socket !== socket || this.stopped) return;
      this.reconnectAttempts = 0;
      const at = this.now().toISOString();
      this.health = {
        ...this.health,
        state: 'connected',
        connected: true,
        lastConnectedAt: at,
        lastError: null,
      };
      this.armStaleTimer();
    });

    socket.addEventListener('message', (event) => {
      if (this.socket !== socket || this.stopped) return;
      const data = event && typeof event === 'object'
        ? (event as { data?: unknown }).data
        : event;
      const text = messageText(data);
      if (text === null) {
        this.recordError('Unsupported WebSocket message type');
        return;
      }
      this.handleMessage(text);
    });

    // Some WebSocket implementations expose control PING/PONG frames as
    // events instead of (or in addition to) message payloads.
    for (const type of ['ping', 'pong'] as const) {
      socket.addEventListener(type, () => {
        if (this.socket !== socket || this.stopped) return;
        const at = this.now().toISOString();
        this.health = type === 'ping'
          ? { ...this.health, lastPingAt: at, lastPongAt: at }
          : { ...this.health, lastPongAt: at };
        this.armStaleTimer();
      });
    }

    socket.addEventListener('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearStaleTimer();
      this.health = {
        ...this.health,
        state: this.stopped ? 'stopped' : 'reconnecting',
        connected: false,
      };
      if (!this.stopped) this.scheduleReconnect();
    });

    socket.addEventListener('error', (event) => {
      if (this.socket !== socket) return;
      this.recordError(errorText(event));
    });
  }

  private handleMessage(text: string): void {
    const parsed = parsePolymarketSportsMessage(text);
    if (parsed.kind === 'ignore') return;

    const at = this.now().toISOString();
    if (parsed.kind === 'ping') {
      this.health = {
        ...this.health,
        lastPingAt: at,
        lastPongAt: at,
      };
      this.sendPong();
      this.armStaleTimer();
      return;
    }
    if (parsed.kind === 'pong') {
      this.health = { ...this.health, lastPongAt: at };
      this.armStaleTimer();
      return;
    }

    this.received += parsed.frames.length;
    this.health = {
      ...this.health,
      lastMessageAt: at,
      framesReceived: this.received,
      state: this.health.state === 'connected' ? 'connected' : this.health.state,
      connected: this.health.connected,
      lastError: null,
    };
    this.armStaleTimer();
    try {
      this.onFrames(parsed.frames);
    } catch (error) {
      this.recordError(error instanceof Error ? error.message : 'Frame handler failed');
    }
  }

  private sendPong(): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN) return;
    try {
      socket.send('PONG');
    } catch (error) {
      this.recordError(error instanceof Error ? error.message : 'PONG send failed');
    }
  }

  private armStaleTimer(): void {
    this.clearStaleTimer();
    this.staleTimer = setTimeout(() => {
      if (this.stopped) return;
      this.recordError('No PING or game frame received within the timeout');
      this.health = { ...this.health, state: 'degraded', connected: false };
      const socket = this.socket;
      this.socket = null;
      if (socket && socket.readyState === OPEN) {
        try {
          socket.close(4000, 'stale');
        } catch {
          /* already closed */
        }
      }
      if (!this.stopped) this.scheduleReconnect();
    }, this.pingTimeoutMs);
  }

  private clearStaleTimer(): void {
    if (this.staleTimer) clearTimeout(this.staleTimer);
    this.staleTimer = null;
  }

  private clearTimers(): void {
    this.clearStaleTimer();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const exponent = Math.min(this.reconnectAttempts - 1, 10);
    const raw = this.reconnectBaseMs * (2 ** exponent);
    const jitter = 0.8 + this.random() * 0.4;
    const delay = Math.min(this.reconnectMaxMs, Math.round(raw * jitter));
    this.health = {
      ...this.health,
      state: 'reconnecting',
      connected: false,
      reconnects: this.reconnectAttempts,
    };
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private recordError(message: string): void {
    this.health = { ...this.health, lastError: message.slice(0, 2000) };
    try {
      this.onError(new Error(message));
    } catch {
      /* error reporting must never break the socket */
    }
  }
}
