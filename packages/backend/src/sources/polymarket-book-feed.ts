import { WebSocket as UndiciWebSocket } from 'undici';

/**
 * Polymarket CLOB market-channel WebSocket feed.
 *
 * The public market channel pushes a full `book` snapshot when a token is
 * subscribed and `price_change` deltas afterwards. It has no sequence numbers
 * and no replay: after a reconnect the only safe thing to do with an old book
 * is to stop using it until a new snapshot arrives (or the HTTP `/books`
 * fallback answers). Applying deltas to the pre-reconnect book would invent
 * depth the venue never published.
 *
 * One feed instance owns one socket. The caller (the Polymarket live worker)
 * decides which asset ids it wants; the feed replaces the subscription when
 * that set changes. The cache keeps every published bid/ask level, because the
 * engine's depth calculations need the whole ladder, not only the best ask.
 */

export interface ClobBookLevel {
  price: string;
  size: string;
}

/** Shape returned by both the WS `book` event and HTTP `POST /books`. */
export interface ClobBook {
  market: string;
  asset_id: string;
  timestamp: string;
  bids: ClobBookLevel[];
  asks: ClobBookLevel[];
}

export interface CachedClobBook extends ClobBook {
  /** Only the WS feed writes its cache; HTTP fallback books are not stored here. */
  source: 'ws';
  /** When this process received/applied the latest event. */
  receivedAt: string;
  receivedAtMs: number;
  /** Venue timestamp as epoch ms when it could be parsed. */
  sourceTimestampMs: number | null;
  /** Last tick size announced for this token, when published. */
  tickSize: string | null;
}

/** Minimal socket surface so tests can drive frames without a network. */
export interface BookWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

export type BookWebSocketFactory = (url: string) => BookWebSocketLike;

export type PolymarketBookFeedState =
  | 'disabled'
  | 'stopped'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'degraded';

export interface PolymarketBookFeedHealth {
  enabled: boolean;
  url: string;
  state: PolymarketBookFeedState;
  connected: boolean;
  /** Asset ids in the current subscription. */
  subscribedAssets: number;
  /** Books currently cached, regardless of age. */
  cachedBooks: number;
  /** Cached books that are young enough and not awaiting a reconnect snapshot. */
  freshBooks: number;
  lastConnectedAt: string | null;
  lastMessageAt: string | null;
  lastBookAt: string | null;
  lastPriceChangeAt: string | null;
  lastPingAt: string | null;
  lastPongAt: string | null;
  lastError: string | null;
  /** Cumulative number of scheduled reconnect attempts. */
  reconnects: number;
  subscriptionsSent: number;
  booksReceived: number;
  priceChangesApplied: number;
  /** Deltas ignored because no snapshot exists (yet) for their token. */
  priceChangesIgnored: number;
  tickSizeChanges: number;
  ignoredEvents: number;
  parseErrors: number;
  pingsSent: number;
  pongsReceived: number;
}

export interface PolymarketBookFeedOptions {
  url?: string;
  enabled?: boolean;
  onBook?: (book: CachedClobBook) => void;
  onError?: (error: Error) => void;
  now?: () => Date;
  webSocketFactory?: BookWebSocketFactory;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Client text PING cadence. The CLOB protocol expects `PING` every 10 s. */
  pingIntervalMs?: number;
  /** No frame/PONG for this long recycles the socket. */
  pingTimeoutMs?: number;
  /** A cached book older than this is never handed to the adapter. */
  maxBookAgeMs?: number;
  /** Injectable for deterministic reconnect tests. */
  random?: () => number;
}

export const DEFAULT_POLYMARKET_CLOB_WS_URL =
  'wss://ws-subscriptions-clob.polymarket.com/ws/market';

const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_PING_INTERVAL_MS = 10_000;
const DEFAULT_PING_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BOOK_AGE_MS = 10_000;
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

function text(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function assetIdOf(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  return text(record.asset_id) ?? text(record.assetId);
}

/** Venue timestamps are normally epoch milliseconds, but accept ISO too. */
function timestampMs(value: unknown, fallbackMs: number): { ms: number; raw: string } {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return { ms: Math.trunc(value), raw: String(Math.trunc(value)) };
  }
  if (typeof value === 'string' && value.trim()) {
    const raw = value.trim();
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      return { ms: Math.trunc(numeric), raw: String(Math.trunc(numeric)) };
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return { ms: parsed, raw: String(parsed) };
  }
  return { ms: fallbackMs, raw: String(fallbackMs) };
}

/**
 * Keep every valid level. A snapshot may contain many levels on both sides;
 * truncating here would silently destroy depth the engine is allowed to use.
 */
function normalizeLevels(raw: unknown): ClobBookLevel[] {
  if (!Array.isArray(raw)) return [];
  const out: ClobBookLevel[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const level = item as { price?: unknown; size?: unknown };
    const price = Number(level.price);
    const size = Number(level.size);
    if (!Number.isFinite(price) || price <= 0 || price > 1) continue;
    if (!Number.isFinite(size) || size <= 0) continue;
    out.push({ price: String(level.price), size: String(level.size) });
  }
  return out;
}

function cloneBook(book: CachedClobBook): CachedClobBook {
  return {
    ...book,
    bids: book.bids.map((level) => ({ ...level })),
    asks: book.asks.map((level) => ({ ...level })),
  };
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return false;
  return true;
}

/** Does a price_change level refer to the same price as an existing level? */
function samePrice(left: string, right: number): boolean {
  return Number(left) === right;
}

export class PolymarketBookFeed {
  readonly enabled: boolean;
  readonly url: string;
  private readonly onBook: (book: CachedClobBook) => void;
  private readonly onError: (error: Error) => void;
  private readonly now: () => Date;
  private readonly factory: BookWebSocketFactory;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly pingIntervalMs: number;
  private readonly pingTimeoutMs: number;
  private readonly maxBookAgeMs: number;
  private readonly random: () => number;

  private socket: BookWebSocketLike | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private staleTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = true;
  private reconnectAttempts = 0;

  /** Tokens currently requested, sorted and de-duplicated. */
  private wantedAssets: string[] = [];
  /**
   * Books that must not be used until a fresh `book` snapshot arrives. This is
   * populated after every connect, so a delta can never be applied to a
   * pre-reconnect ladder.
   */
  private readonly awaitingSnapshot = new Set<string>();
  private readonly cache = new Map<string, CachedClobBook>();
  private health: PolymarketBookFeedHealth;

  constructor(options: PolymarketBookFeedOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.url = options.url ?? DEFAULT_POLYMARKET_CLOB_WS_URL;
    this.onBook = options.onBook ?? (() => undefined);
    this.onError = options.onError ?? (() => undefined);
    this.now = options.now ?? (() => new Date());
    this.factory = options.webSocketFactory ?? ((url) => {
      return new UndiciWebSocket(url) as unknown as BookWebSocketLike;
    });
    this.reconnectBaseMs = Math.max(50, options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
    this.reconnectMaxMs = Math.max(
      this.reconnectBaseMs,
      options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS,
    );
    this.pingIntervalMs = Math.max(250, options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
    this.pingTimeoutMs = Math.max(0, options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS);
    this.maxBookAgeMs = Math.max(0, options.maxBookAgeMs ?? DEFAULT_MAX_BOOK_AGE_MS);
    this.random = options.random ?? Math.random;
    this.health = this.baseHealth(this.enabled ? 'stopped' : 'disabled');
  }

  private baseHealth(state: PolymarketBookFeedState): PolymarketBookFeedHealth {
    return {
      enabled: this.enabled,
      url: this.url,
      state,
      connected: false,
      subscribedAssets: 0,
      cachedBooks: 0,
      freshBooks: 0,
      lastConnectedAt: null,
      lastMessageAt: null,
      lastBookAt: null,
      lastPriceChangeAt: null,
      lastPingAt: null,
      lastPongAt: null,
      lastError: null,
      reconnects: 0,
      subscriptionsSent: 0,
      booksReceived: 0,
      priceChangesApplied: 0,
      priceChangesIgnored: 0,
      tickSizeChanges: 0,
      ignoredEvents: 0,
      parseErrors: 0,
      pingsSent: 0,
      pongsReceived: 0,
    };
  }

  start(): void {
    if (!this.enabled || !this.stopped) return;
    this.stopped = false;
    this.health = { ...this.health, state: 'connecting' };
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close(1000, 'shutdown');
      } catch {
        /* already closed or still connecting */
      }
    }
    this.health = {
      ...this.health,
      state: this.enabled ? 'stopped' : 'disabled',
      connected: false,
    };
  }

  /**
   * Replace the wanted token set. No message is sent when the set is
   * unchanged, so a fast poll loop cannot spam subscriptions. Removed tokens
   * are dropped from the cache; newly added ones wait for a full snapshot.
   */
  setAssets(assetIds: readonly string[]): boolean {
    const next = [...new Set(
      assetIds
        .map((id) => String(id).trim())
        .filter(Boolean),
    )].sort();
    if (sameIds(next, this.wantedAssets)) return false;

    const previous = new Set(this.wantedAssets);
    const wanted = new Set(next);
    this.wantedAssets = next;

    for (const id of next) {
      if (!previous.has(id)) this.awaitingSnapshot.add(id);
    }
    for (const id of [...this.cache.keys()]) {
      if (wanted.has(id)) continue;
      this.cache.delete(id);
      this.awaitingSnapshot.delete(id);
    }

    this.health = { ...this.health, subscribedAssets: next.length };
    // An explicit empty set is a real replacement; the initial `open` with no
    // wanted tokens is not.
    if (this.isOpen()) this.sendSubscription(true);
    return true;
  }

  /** Cached book if it is younger than `maxAgeMs`; does not require a socket. */
  getBook(assetId: string, maxAgeMs = this.maxBookAgeMs): CachedClobBook | null {
    const book = this.cache.get(assetId);
    if (!book) return null;
    if (this.ageMs(book) > maxAgeMs) return null;
    return cloneBook(book);
  }

  /**
   * A book the adapter may trade from: the feed must be connected and the
   * book must not be waiting for the post-reconnect snapshot.
   */
  getFreshBook(assetId: string, maxAgeMs = this.maxBookAgeMs): CachedClobBook | null {
    if (!this.enabled || !this.health.connected) return null;
    if (this.awaitingSnapshot.has(assetId)) return null;
    return this.getBook(assetId, maxAgeMs);
  }

  getFreshBooks(assetIds: readonly string[], maxAgeMs = this.maxBookAgeMs): CachedClobBook[] {
    const out: CachedClobBook[] = [];
    const seen = new Set<string>();
    for (const id of assetIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const book = this.getFreshBook(id, maxAgeMs);
      if (book) out.push(book);
    }
    return out;
  }

  isConnected(): boolean {
    return this.health.connected;
  }

  /** Full health snapshot, including how many cached books are currently fresh. */
  healthSnapshot(): PolymarketBookFeedHealth {
    const now = this.now().getTime();
    let fresh = 0;
    for (const [assetId, book] of this.cache) {
      if (this.awaitingSnapshot.has(assetId)) continue;
      if (Math.max(0, now - book.receivedAtMs) <= this.maxBookAgeMs) fresh += 1;
    }
    return {
      ...this.health,
      subscribedAssets: this.wantedAssets.length,
      cachedBooks: this.cache.size,
      freshBooks: fresh,
    };
  }

  private ageMs(book: CachedClobBook): number {
    return Math.max(0, this.now().getTime() - book.receivedAtMs);
  }

  private isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === OPEN;
  }

  private connect(): void {
    if (this.stopped) return;
    this.reconnectTimer = null;
    this.health = {
      ...this.health,
      state: this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting',
      connected: false,
    };

    let socket: BookWebSocketLike;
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
      // A failed attempt may already have queued a reconnect; this socket is
      // the live one now, so that timer must not open a second connection.
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.reconnectAttempts = 0;
      const at = this.now();
      this.health = {
        ...this.health,
        state: 'connected',
        connected: true,
        lastConnectedAt: at.toISOString(),
        lastError: null,
      };
      /*
       * No replay is available. Every token must be rebuilt from a new `book`
       * snapshot before the cache can be used again.
       */
      for (const assetId of new Set([...this.wantedAssets, ...this.cache.keys()])) {
        this.awaitingSnapshot.add(assetId);
      }
      this.sendSubscription();
      this.startPingTimer();
      this.armStaleTimer();
    });

    socket.addEventListener('message', (event) => {
      if (this.socket !== socket || this.stopped) return;
      const data = event && typeof event === 'object'
        ? (event as { data?: unknown }).data
        : event;
      const payload = messageText(data);
      if (payload === null) {
        this.recordError('Unsupported WebSocket message type');
        return;
      }
      this.handleMessage(payload);
    });

    // Some WebSocket implementations surface control frames as events.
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
      this.clearPingTimer();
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
      /*
       * Some WebSocket implementations report a failed handshake through
       * `error` without a following `close`. Schedule a reconnect only when
       * this socket never opened, so a transient error on a live socket cannot
       * create a second concurrent connection.
       */
      if (socket.readyState !== OPEN && !this.stopped) this.scheduleReconnect();
    });
  }

  private handleMessage(raw: string): void {
    const at = this.now().toISOString();
    const trimmed = raw.trim();
    if (!trimmed) return;

    const upper = trimmed.toUpperCase();
    if (upper === 'PING') {
      this.health = {
        ...this.health,
        lastMessageAt: at,
        lastPingAt: at,
        lastPongAt: at,
      };
      this.sendPong();
      this.armStaleTimer();
      return;
    }
    if (upper === 'PONG') {
      this.health = {
        ...this.health,
        lastMessageAt: at,
        lastPongAt: at,
        pongsReceived: this.health.pongsReceived + 1,
      };
      this.armStaleTimer();
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.health = { ...this.health, parseErrors: this.health.parseErrors + 1 };
      return;
    }

    const events = Array.isArray(parsed) ? parsed : [parsed];
    this.health = { ...this.health, lastMessageAt: at };
    for (const event of events) this.handleEvent(event);
    this.armStaleTimer();
  }

  private handleEvent(event: unknown): void {
    if (!event || typeof event !== 'object') {
      this.health = { ...this.health, ignoredEvents: this.health.ignoredEvents + 1 };
      return;
    }
    const record = event as Record<string, unknown>;
    const type = String(record.event_type ?? record.type ?? '').toLowerCase();
    if (type === 'book') {
      this.applyBook(record);
      return;
    }
    if (type === 'price_change') {
      this.applyPriceChange(record);
      return;
    }
    if (type === 'tick_size_change') {
      this.applyTickSize(record);
      return;
    }
    // last_trade_price and unknown event types are not order-book state.
    this.health = { ...this.health, ignoredEvents: this.health.ignoredEvents + 1 };
  }

  private applyBook(event: Record<string, unknown>): void {
    const assetId = assetIdOf(event);
    if (!assetId) {
      this.health = { ...this.health, parseErrors: this.health.parseErrors + 1 };
      return;
    }
    const at = this.now();
    const stamp = timestampMs(event.timestamp, at.getTime());
    const previous = this.cache.get(assetId);
    const book: CachedClobBook = {
      market: text(event.market) ?? previous?.market ?? '',
      asset_id: assetId,
      timestamp: stamp.raw,
      bids: normalizeLevels(event.bids),
      asks: normalizeLevels(event.asks),
      source: 'ws',
      receivedAt: at.toISOString(),
      receivedAtMs: at.getTime(),
      sourceTimestampMs: stamp.ms,
      tickSize: previous?.tickSize ?? (text(event.tick_size) ?? null),
    };
    this.cache.set(assetId, book);
    this.awaitingSnapshot.delete(assetId);
    this.health = {
      ...this.health,
      lastBookAt: at.toISOString(),
      booksReceived: this.health.booksReceived + 1,
      lastError: null,
    };
    try {
      this.onBook(cloneBook(book));
    } catch (error) {
      this.recordError(error instanceof Error ? error.message : 'Book handler failed');
    }
  }

  private applyPriceChange(event: Record<string, unknown>): void {
    const fallbackAsset = assetIdOf(event);
    const rawChanges = Array.isArray(event.price_changes)
      ? event.price_changes
      : [event];
    for (const rawChange of rawChanges) {
      if (!rawChange || typeof rawChange !== 'object') {
        this.health = { ...this.health, priceChangesIgnored: this.health.priceChangesIgnored + 1 };
        continue;
      }
      const change = rawChange as Record<string, unknown>;
      const assetId = assetIdOf(change) ?? fallbackAsset;
      const book = assetId ? this.cache.get(assetId) : undefined;
      /*
       * A delta without a prior full snapshot is not a book. Ignoring it is
       * what prevents a reconnect from producing fake levels.
       */
      if (!assetId || !book || this.awaitingSnapshot.has(assetId)) {
        this.health = { ...this.health, priceChangesIgnored: this.health.priceChangesIgnored + 1 };
        continue;
      }
      const side = String(change.side ?? '').trim().toUpperCase();
      const price = Number(change.price);
      const size = Number(change.size);
      if (side !== 'BUY' && side !== 'SELL') {
        this.health = { ...this.health, priceChangesIgnored: this.health.priceChangesIgnored + 1 };
        continue;
      }
      if (!Number.isFinite(price) || price <= 0 || price > 1 ||
        !Number.isFinite(size) || size < 0) {
        this.health = { ...this.health, priceChangesIgnored: this.health.priceChangesIgnored + 1 };
        continue;
      }

      const levels = side === 'BUY' ? book.bids : book.asks;
      const index = levels.findIndex((level) => samePrice(level.price, price));
      if (size === 0) {
        if (index >= 0) levels.splice(index, 1);
      } else if (index >= 0) {
        // `size` is the new aggregate size at this price, not an increment.
        levels[index] = { price: String(change.price), size: String(change.size) };
      } else {
        levels.push({ price: String(change.price), size: String(change.size) });
      }

      const at = this.now();
      const stamp = timestampMs(event.timestamp, at.getTime());
      book.timestamp = stamp.raw;
      book.sourceTimestampMs = stamp.ms;
      book.receivedAt = at.toISOString();
      book.receivedAtMs = at.getTime();
      this.health = {
        ...this.health,
        lastPriceChangeAt: at.toISOString(),
        priceChangesApplied: this.health.priceChangesApplied + 1,
      };
    }
  }

  private applyTickSize(event: Record<string, unknown>): void {
    const assetId = assetIdOf(event);
    const book = assetId ? this.cache.get(assetId) : undefined;
    const tickSize = text(event.new_tick_size) ?? text(event.tick_size);
    if (book && tickSize) book.tickSize = tickSize;
    this.health = { ...this.health, tickSizeChanges: this.health.tickSizeChanges + 1 };
  }

  private sendSubscription(force = false): void {
    if (!force && this.wantedAssets.length === 0) return;
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN) return;
    const payload = JSON.stringify({
      assets_ids: this.wantedAssets,
      type: 'market',
    });
    try {
      socket.send(payload);
      this.health = {
        ...this.health,
        subscriptionsSent: this.health.subscriptionsSent + 1,
        subscribedAssets: this.wantedAssets.length,
      };
    } catch (error) {
      this.recordError(error instanceof Error ? error.message : 'Subscription send failed');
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

  private startPingTimer(): void {
    this.clearPingTimer();
    this.pingTimer = setInterval(() => this.sendPing(), this.pingIntervalMs);
  }

  private sendPing(): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN) return;
    try {
      socket.send('PING');
      this.health = {
        ...this.health,
        lastPingAt: this.now().toISOString(),
        pingsSent: this.health.pingsSent + 1,
      };
    } catch (error) {
      this.recordError(error instanceof Error ? error.message : 'PING send failed');
    }
  }

  private armStaleTimer(): void {
    this.clearStaleTimer();
    if (this.pingTimeoutMs <= 0) return;
    this.staleTimer = setTimeout(() => {
      this.staleTimer = null;
      if (this.stopped) return;
      this.recordError('No PONG or book frame received within the timeout');
      this.health = { ...this.health, state: 'degraded', connected: false };
      const socket = this.socket;
      this.socket = null;
      this.clearPingTimer();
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

  private clearPingTimer(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private clearStaleTimer(): void {
    if (this.staleTimer) clearTimeout(this.staleTimer);
    this.staleTimer = null;
  }

  private clearTimers(): void {
    this.clearPingTimer();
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
      reconnects: this.health.reconnects + 1,
    };
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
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
