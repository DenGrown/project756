/**
 * Opt-in long-lived 1win Socket.IO transport.
 *
 * The production live worker opens a new socket every cycle, so the stateful
 * merge only ever sees a short snapshot+delta window. This module keeps one
 * connection open, handles the Engine.IO heartbeat, applies every pushed frame
 * through `onewin-state.ts`, and exposes a quote snapshot on demand at the
 * worker's normal live cadence.
 *
 * It is opt-in through `SCRAPE_LIVE_1WIN_LONG_SOCKET=true`. The default is
 * false; when false the worker keeps its existing per-cycle transport. This
 * module has no database dependency and never writes a public feed by itself.
 */
import { WebSocket } from 'undici';
import type { RawQuote } from '../domain/types.js';
import type { OneWinMatch, OneWinWsData } from './onewin.js';
import { ONEWIN_PARTNER_ID, ONEWIN_WS_URL } from './onewin.js';
import {
  applyOneWinFrame,
  connectOneWinState,
  createOneWinState,
  disconnectOneWinState,
  oneWinStateQuotes,
  type OneWinState,
  type OneWinStateQuoteOptions,
} from './onewin-state.js';
import { log } from '../monitoring/logger.js';

export interface OneWinLongSessionStats {
  connected: boolean;
  connects: number;
  disconnects: number;
  frames: number;
  snapshots: number;
  deltas: number;
  ignoredDeltas: number;
  parseErrors: number;
  activeMatches: number;
  readyMatches: number;
  lastMessageAt: string | null;
  lastFrameAt: string | null;
}

/**
 * A full snapshot carries both a group title and at least one labelled outcome.
 * A label-less delta only carries ids and `cf`/`status`, so it must not be
 * mistaken for the first post-reconnect snapshot.
 */
export function oneWinFrameLooksLikeSnapshot(data: OneWinWsData): boolean {
  let namedGroup = false;
  let labelledOutcomes = 0;
  for (const group of data.oddsGroups ?? []) {
    if (typeof group.name === 'string' && group.name.trim() !== '') namedGroup = true;
    for (const odd of group.oddsList ?? []) {
      if (typeof odd.outcome === 'string' && odd.outcome.trim() !== '') {
        labelledOutcomes += 1;
      }
    }
  }
  return namedGroup && labelledOutcomes >= 2;
}

export type OneWinLongInboundAction =
  | { kind: 'pong'; payload: string }
  | { kind: 'subscribe'; matchIds: number[] }
  | { kind: 'frame'; matchId: number; snapshot: boolean }
  | { kind: 'ignore' };

function matchIdsOf(matches: readonly OneWinMatch[]): number[] {
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const match of matches) {
    if (!match.id || seen.has(match.id)) continue;
    seen.add(match.id);
    ids.push(match.id);
  }
  return ids;
}

/** Drop state for matches that left the live catalogue without resetting the rest. */
function pruneState(state: OneWinState, activeIds: readonly number[]): OneWinState {
  const active = new Set(activeIds.map((id) => String(id)));
  const matches: OneWinState['matches'] = {};
  for (const [key, match] of Object.entries(state.matches)) {
    if (active.has(key)) matches[key] = match;
  }
  return { connected: state.connected, matches };
}

/**
 * Protocol + state machine only. It is deliberately independent of the actual
 * WebSocket and of timers, so reconnect/snapshot/delta behaviour is unit
 * testable without a network.
 */
export class OneWinLongSession {
  private state: OneWinState = createOneWinState();
  private matches = new Map<number, OneWinMatch>();
  private ids: number[] = [];
  private seen = new Set<number>();
  private connected = false;
  private stats: OneWinLongSessionStats = {
    connected: false,
    connects: 0,
    disconnects: 0,
    frames: 0,
    snapshots: 0,
    deltas: 0,
    ignoredDeltas: 0,
    parseErrors: 0,
    activeMatches: 0,
    readyMatches: 0,
    lastMessageAt: null,
    lastFrameAt: null,
  };

  constructor(matches: readonly OneWinMatch[]) {
    this.setMatches(matches);
  }

  /** New socket: no quote may be emitted until a fresh snapshot per match. */
  connectionOpened(): void {
    this.connected = true;
    this.state = connectOneWinState(this.state, this.ids);
    this.seen.clear();
    this.stats.connected = true;
    this.stats.connects += 1;
  }

  /** Closed socket: keep data for diagnostics, but suppress quote emission. */
  connectionClosed(): void {
    this.connected = false;
    this.state = disconnectOneWinState(this.state);
    this.seen.clear();
    this.stats.connected = false;
    this.stats.disconnects += 1;
  }

  /**
   * Replace the live catalogue. Returns true when the subscription set changed,
   * so the transport can send a subscription update without reconnecting.
   */
  setMatches(matches: readonly OneWinMatch[]): boolean {
    const nextIds = matchIdsOf(matches);
    const previousIds = new Set(this.ids);
    const changed =
      nextIds.length !== this.ids.length ||
      nextIds.some((id) => !previousIds.has(id));
    this.matches = new Map(
      matches
        .filter((match) => !!match.id)
        .map((match) => [match.id!, match]),
    );
    this.ids = nextIds;
    this.state = pruneState(this.state, nextIds);
    const active = new Set(nextIds);
    for (const id of this.seen) {
      if (!active.has(id)) this.seen.delete(id);
    }
    this.stats.activeMatches = nextIds.length;
    this.stats.readyMatches = this.readyMatchCount();
    return changed;
  }

  get activeMatchIds(): number[] {
    return [...this.ids];
  }

  get isConnected(): boolean {
    return this.connected;
  }

  readyMatchCount(): number {
    return Object.values(this.state.matches).filter((match) => match.ready).length;
  }

  statsSnapshot(): OneWinLongSessionStats {
    return {
      ...this.stats,
      activeMatches: this.ids.length,
      readyMatches: this.readyMatchCount(),
    };
  }

  /**
   * Decode one raw Socket.IO/Engine.IO frame.
   *
   * `42[...]` is an odds event, `2` is an Engine.IO ping and `40` is the
   * namespace-open acknowledgement after which the subscription is sent.
   */
  handleRawMessage(raw: string, receivedAt: Date = new Date()): OneWinLongInboundAction {
    this.stats.lastMessageAt = receivedAt.toISOString();

    if (raw.startsWith('2')) {
      // Engine.IO ping ("2", "2probe") -> pong ("3", "3probe").
      return { kind: 'pong', payload: `3${raw.slice(1)}` };
    }
    if (raw.startsWith('40') && !raw.startsWith('42')) {
      return { kind: 'subscribe', matchIds: [...this.ids] };
    }
    if (!raw.startsWith('42')) return { kind: 'ignore' };

    try {
      const parsed = JSON.parse(raw.slice(2)) as unknown[];
      const packet = parsed[1] as { data?: OneWinWsData } | undefined;
      const data = packet?.data;
      if (!data?.matchId || !Array.isArray(data.oddsGroups)) {
        return { kind: 'ignore' };
      }

      const snapshot = !this.seen.has(data.matchId) && oneWinFrameLooksLikeSnapshot(data);
      const wasReady = this.state.matches[String(data.matchId)]?.ready === true;
      if (snapshot) this.seen.add(data.matchId);
      this.state = applyOneWinFrame(
        this.state,
        data,
        receivedAt,
        snapshot ? 'snapshot' : 'delta',
      );
      this.stats.frames += 1;
      this.stats.lastFrameAt = receivedAt.toISOString();
      if (snapshot) this.stats.snapshots += 1;
      else if (wasReady) this.stats.deltas += 1;
      else this.stats.ignoredDeltas += 1;
      return { kind: 'frame', matchId: data.matchId, snapshot };
    } catch {
      this.stats.parseErrors += 1;
      return { kind: 'ignore' };
    }
  }

  /** Current-state quotes for every live match, with exact Winner + age gates. */
  quotes(now: Date, opts: OneWinStateQuoteOptions = {}): RawQuote[] {
    if (!this.connected) return [];
    const out: RawQuote[] = [];
    const seenOutcomes = new Set<string>();
    for (const match of this.matches.values()) {
      for (const quote of oneWinStateQuotes(this.state, match, 'esports', now, opts)) {
        if (seenOutcomes.has(quote.externalOutcomeId)) continue;
        seenOutcomes.add(quote.externalOutcomeId);
        out.push(quote);
      }
    }
    return out;
  }
}

export interface OneWinSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

export type OneWinSocketFactory = (url: string) => OneWinSocketLike;

export interface OneWinLongSocketOptions {
  wsUrl?: string;
  partnerId?: string;
  reconnectDelayMs?: number;
  heartbeatTimeoutMs?: number;
  socketFactory?: OneWinSocketFactory;
  now?: () => Date;
}

export interface OneWinLongSocketStats extends OneWinLongSessionStats {
  socketOpen: boolean;
  subscribed: boolean;
  reconnects: number;
}

/**
 * Owns exactly one WebSocket at a time and the reconnect loop. Catalog updates
 * reuse the same connection; only a real close/error creates a new socket.
 */
export class OneWinLongSocket {
  readonly session: OneWinLongSession;
  private readonly factory: OneWinSocketFactory;
  private readonly url: string;
  private readonly reconnectDelayMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly now: () => Date;
  private socket: OneWinSocketLike | null = null;
  private stopped = true;
  private connected = false;
  private subscribed = false;
  private reconnects = 0;
  private lastMessageAt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  constructor(matches: readonly OneWinMatch[], options: OneWinLongSocketOptions = {}) {
    this.session = new OneWinLongSession(matches);
    this.factory = options.socketFactory ?? ((url) => new WebSocket(url) as unknown as OneWinSocketLike);
    this.url = options.wsUrl ??
      `${ONEWIN_WS_URL}?Language=en-001&externalPartnerId=${options.partnerId ?? ONEWIN_PARTNER_ID}&EIO=4&transport=websocket`;
    this.reconnectDelayMs = Math.max(250, options.reconnectDelayMs ?? 5_000);
    this.heartbeatTimeoutMs = Math.max(0, options.heartbeatTimeoutMs ?? 60_000);
    this.now = options.now ?? (() => new Date());
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.open();
    this.watchdogTimer = setInterval(
      () => this.checkHeartbeat(),
      Math.max(1_000, Math.min(15_000, Math.max(1_000, this.heartbeatTimeoutMs / 2))),
    );
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    this.subscribed = false;
    if (socket) {
      try { socket.close(); } catch { /* already closed */ }
    }
    this.session.connectionClosed();
  }

  /** Reuse the connection, sending a subscription only when the id set changed. */
  updateMatches(matches: readonly OneWinMatch[]): boolean {
    const changed = this.session.setMatches(matches);
    if (changed && this.connected && this.subscribed) this.sendSubscribe();
    return changed;
  }

  quotes(now: Date = this.now(), opts: OneWinStateQuoteOptions = {}): RawQuote[] {
    return this.session.quotes(now, opts);
  }

  stats(): OneWinLongSocketStats {
    return {
      ...this.session.statsSnapshot(),
      socketOpen: this.socket !== null,
      subscribed: this.subscribed,
      reconnects: this.reconnects,
    };
  }

  private open(): void {
    if (this.stopped) return;
    let socket: OneWinSocketLike;
    try {
      socket = this.factory(this.url);
    } catch (error) {
      log.warn('collector', '1win long socket: open failed, retrying', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.scheduleReconnect();
      return;
    }

    this.socket = socket;
    this.connected = false;
    this.subscribed = false;
    this.lastMessageAt = this.now().getTime();

    socket.addEventListener('open', () => {
      if (this.socket !== socket) return;
      this.connected = true;
      this.lastMessageAt = this.now().getTime();
      this.session.connectionOpened();
      this.send('40', socket);
    });
    socket.addEventListener('message', (event) => {
      if (this.socket !== socket) return;
      this.lastMessageAt = this.now().getTime();
      const raw = typeof event?.data === 'string' ? event.data : String(event?.data ?? '');
      const action = this.session.handleRawMessage(raw, this.now());
      if (action.kind === 'pong') {
        this.send(action.payload, socket);
      } else if (action.kind === 'subscribe') {
        this.subscribed = true;
        this.sendSubscribe(socket);
      }
    });
    socket.addEventListener('error', () => {
      this.handleSocketEnd(socket);
    });
    socket.addEventListener('close', () => {
      this.handleSocketEnd(socket);
    });
  }

  private sendSubscribe(socket: OneWinSocketLike | null = this.socket): void {
    if (!socket) return;
    this.send(
      '42' + JSON.stringify([
        'subscribe',
        {
          messageType: 'subscribe-match-odds',
          data: {
            matchIds: this.session.activeMatchIds,
            isBaseOddsGroups: true,
          },
        },
      ]),
      socket,
    );
  }

  private send(data: string, socket: OneWinSocketLike | null = this.socket): void {
    if (!socket) return;
    try {
      socket.send(data);
    } catch {
      this.handleSocketEnd(socket);
    }
  }

  private handleSocketEnd(socket: OneWinSocketLike): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.connected = false;
    this.subscribed = false;
    this.session.connectionClosed();
    try { socket.close(); } catch { /* already closed */ }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnects += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) this.open();
    }, this.reconnectDelayMs);
  }

  private checkHeartbeat(): void {
    if (this.stopped || !this.connected || !this.socket) return;
    if (this.heartbeatTimeoutMs > 0 && this.now().getTime() - this.lastMessageAt > this.heartbeatTimeoutMs) {
      const socket = this.socket;
      log.warn('collector', '1win long socket: heartbeat timeout, reconnecting', {
        silentMs: this.now().getTime() - this.lastMessageAt,
      });
      this.handleSocketEnd(socket);
    }
  }
}

/** The only switch for the persistent transport; default false. */
export function oneWinLongSocketEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.SCRAPE_LIVE_1WIN_LONG_SOCKET;
  if (raw === undefined) return false;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}
