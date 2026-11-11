import { createHash, randomBytes } from 'node:crypto';
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';

/**
 * Tiny WebSocket client for the Sporthub tree feed.
 *
 * `undici`'s WebSocket intentionally does not let a caller set `Origin` (the
 * server closes with `3003 Access rejected` without it), and adding a general
 * WebSocket package would change the shared backend dependency graph. This
 * helper implements exactly the RFC 6455 subset needed for a one-way binary
 * feed: client masking, continuation frames, ping/pong, close, and a bounded
 * payload size. No extensions are negotiated.
 */

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

export class BetBoomWebSocketError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
    this.name = 'BetBoomWebSocketError';
  }
}

export interface WebSocketRawFrame {
  opcode: number;
  payload: Buffer;
}

/** Encode one masked client frame (RFC 6455 5.3). */
export function encodeClientFrame(payload: Buffer, opcode = 0x2): Buffer {
  const length = payload.length;
  const headerLength = length < 126 ? 2 : length < 65_536 ? 4 : 10;
  const header = Buffer.alloc(headerLength + 4);
  header[0] = 0x80 | (opcode & 0x0f);
  if (length < 126) {
    header[1] = 0x80 | length;
  } else if (length < 65_536) {
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  const maskOffset = headerLength;
  const mask = randomBytes(4);
  mask.copy(header, maskOffset);
  const body = Buffer.allocUnsafe(length);
  for (let index = 0; index < length; index += 1) {
    body[index] = payload[index]! ^ mask[index & 3]!;
  }
  return Buffer.concat([header, body]);
}

/** Streaming parser for server frames (client frames are never parsed here). */
export class WebSocketFrameParser {
  private buffer = Buffer.alloc(0);
  private fragmentedOpcode: number | null = null;
  private fragments: Buffer[] = [];
  private failed: string | null = null;

  push(chunk: Buffer): WebSocketRawFrame[] {
    if (this.failed) return [];
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const frames: WebSocketRawFrame[] = [];
    while (true) {
      const frame = this.next();
      if (!frame) return frames;
      frames.push(frame);
    }
  }

  private next(): WebSocketRawFrame | null {
    if (this.buffer.length < 2) return null;
    const first = this.buffer[0]!;
    const second = this.buffer[1]!;
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (this.buffer.length < 4) return null;
      length = this.buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (this.buffer.length < 10) return null;
      const big = this.buffer.readBigUInt64BE(2);
      if (big > BigInt(MAX_PAYLOAD_BYTES)) {
        this.failed = `frame payload ${big} exceeds ${MAX_PAYLOAD_BYTES}`;
        return null;
      }
      length = Number(big);
      offset = 10;
    }
    if (length > MAX_PAYLOAD_BYTES) {
      this.failed = `frame payload ${length} exceeds ${MAX_PAYLOAD_BYTES}`;
      return null;
    }
    let mask: Buffer | null = null;
    if (masked) {
      if (this.buffer.length < offset + 4) return null;
      mask = this.buffer.subarray(offset, offset + 4);
      offset += 4;
    }
    if (this.buffer.length < offset + length) return null;
    let payload = this.buffer.subarray(offset, offset + length);
    this.buffer = this.buffer.subarray(offset + length);
    if (mask) {
      const unmasked = Buffer.allocUnsafe(length);
      for (let index = 0; index < length; index += 1) {
        unmasked[index] = payload[index]! ^ mask[index & 3]!;
      }
      payload = unmasked;
    } else {
      payload = Buffer.from(payload);
    }

    if (opcode === 0x8 || opcode === 0x9 || opcode === 0xa) {
      return { opcode, payload };
    }
    if (opcode === 0x0) {
      if (this.fragmentedOpcode === null) {
        this.failed = 'continuation frame without a start frame';
        return null;
      }
      this.fragments.push(payload);
      if (!fin) return null;
      const combined = Buffer.concat(this.fragments);
      const startOpcode = this.fragmentedOpcode;
      this.fragmentedOpcode = null;
      this.fragments = [];
      return { opcode: startOpcode, payload: combined };
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (!fin) {
        this.fragmentedOpcode = opcode;
        this.fragments = [payload];
        return null;
      }
      return { opcode, payload };
    }
    this.failed = `unsupported opcode ${opcode}`;
    return null;
  }
}

export interface BetBoomWebSocketOptions {
  url: string;
  origin: string;
  userAgent?: string;
  connectTimeoutMs?: number;
  /** Invoked for every complete text/binary frame. */
  onMessage: (payload: Buffer, opcode: number) => void;
  onClose?: (code: number, reason: string) => void;
  onError?: (error: Error) => void;
  onActivity?: () => void;
  /** Test seam. Must behave like net/tls connect. */
  socketFactory?: (url: URL) => Socket;
}

export class BetBoomWebSocket {
  private socket: Socket | null = null;
  private parser = new WebSocketFrameParser();
  private handshakeBuffer = Buffer.alloc(0);
  private handshook = false;
  private open = false;
  private closed = false;
  private lastActivity = Date.now();
  private readonly key = randomBytes(16).toString('base64');

  constructor(private readonly options: BetBoomWebSocketOptions) {}

  get isOpen(): boolean {
    return this.open && !this.closed;
  }

  get lastActivityAt(): number {
    return this.lastActivity;
  }

  connect(): Promise<void> {
    if (this.open) return Promise.resolve();
    if (this.closed) return Promise.reject(new BetBoomWebSocketError('socket already closed'));
    const url = new URL(this.options.url);
    const timeoutMs = Math.max(1_000, this.options.connectTimeoutMs ?? 15_000);
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.fail(new BetBoomWebSocketError(`handshake timed out after ${timeoutMs} ms`));
        reject(new BetBoomWebSocketError(`handshake timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const socket = this.options.socketFactory
        ? this.options.socketFactory(url)
        : this.createSocket(url);
      this.socket = socket;
      if (typeof (socket as TLSSocket).setNoDelay === 'function') {
        (socket as TLSSocket).setNoDelay(true);
      }
      socket.on('error', (error) => {
        finish(error instanceof Error ? error : new Error(String(error)));
        this.fail(error instanceof Error ? error : new Error(String(error)));
      });
      socket.on('close', () => {
        const wasOpen = this.open;
        this.open = false;
        this.closed = true;
        this.options.onClose?.(1006, 'socket closed');
        if (!settled) finish(new BetBoomWebSocketError('socket closed during handshake'));
        if (wasOpen) this.options.onActivity?.();
      });
      socket.on('data', (chunk) => this.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), finish));
      const readyEvent = url.protocol === 'wss:' ? 'secureConnect' : 'connect';
      socket.once(readyEvent, () => {
        const path = `${url.pathname}${url.search}`;
        const host = url.port ? `${url.hostname}:${url.port}` : url.hostname;
        const request = [
          `GET ${path} HTTP/1.1`,
          `Host: ${host}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          `Sec-WebSocket-Key: ${this.key}`,
          `Origin: ${this.options.origin}`,
          `User-Agent: ${this.options.userAgent ?? DEFAULT_USER_AGENT}`,
          '',
          '',
        ].join('\r\n');
        socket.write(request);
      });
    });
  }

  send(payload: Buffer): void {
    if (!this.isOpen || !this.socket) throw new BetBoomWebSocketError('websocket is not open');
    this.socket.write(encodeClientFrame(payload));
    this.lastActivity = Date.now();
  }

  ping(): void {
    if (!this.isOpen) return;
    this.socket?.write(encodeClientFrame(randomBytes(8), 0x9));
    this.lastActivity = Date.now();
  }

  close(code = 1000, reason = 'client close'): void {
    if (this.closed) return;
    this.closed = true;
    if (this.socket) {
      const reasonBytes = Buffer.from(reason, 'utf8').subarray(0, 123);
      const payload = Buffer.alloc(2 + reasonBytes.length);
      payload.writeUInt16BE(code, 0);
      reasonBytes.copy(payload, 2);
      try {
        this.socket.write(encodeClientFrame(payload, 0x8));
      } catch {
        // The socket may already be gone; destroy below is enough.
      }
      const socket = this.socket;
      setTimeout(() => socket.destroy(), 50).unref?.();
    }
    this.open = false;
    this.socket = null;
  }

  private createSocket(url: URL): Socket {
    if (url.protocol === 'wss:') {
      return tlsConnect({
        host: url.hostname,
        port: Number(url.port || 443),
        servername: url.hostname,
      });
    }
    if (url.protocol === 'ws:') {
      return netConnect({ host: url.hostname, port: Number(url.port || 80) });
    }
    throw new BetBoomWebSocketError(`unsupported websocket protocol ${url.protocol}`);
  }

  private onData(chunk: Buffer, finish: (error?: Error) => void): void {
    this.lastActivity = Date.now();
    this.options.onActivity?.();
    if (!this.handshook) {
      this.handshakeBuffer = Buffer.concat([this.handshakeBuffer, chunk]);
      const end = this.handshakeBuffer.indexOf('\r\n\r\n');
      if (end < 0) {
        if (this.handshakeBuffer.length > 64 * 1024) {
          finish(new BetBoomWebSocketError('websocket handshake response is too large'));
          this.fail(new BetBoomWebSocketError('websocket handshake response is too large'));
        }
        return;
      }
      const headerText = this.handshakeBuffer.subarray(0, end).toString('latin1');
      const remainder = this.handshakeBuffer.subarray(end + 4);
      this.handshakeBuffer = Buffer.alloc(0);
      const lines = headerText.split('\r\n');
      const status = lines[0] ?? '';
      if (!/^HTTP\/1\.[01] 101\b/i.test(status)) {
        const error = new BetBoomWebSocketError(`websocket upgrade rejected: ${status || 'empty response'}`);
        finish(error);
        this.fail(error);
        return;
      }
      const headers = new Map<string, string>();
      for (const line of lines.slice(1)) {
        const separator = line.indexOf(':');
        if (separator <= 0) continue;
        headers.set(line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim());
      }
      const expected = createHash('sha1').update(this.key + GUID).digest('base64');
      if (headers.get('sec-websocket-accept') !== expected) {
        const error = new BetBoomWebSocketError('websocket accept key mismatch');
        finish(error);
        this.fail(error);
        return;
      }
      this.handshook = true;
      this.open = true;
      this.closed = false;
      finish();
      if (remainder.length > 0) this.consumeFrames(remainder);
      return;
    }
    this.consumeFrames(chunk);
  }

  private consumeFrames(chunk: Buffer): void {
    let frames: WebSocketRawFrame[];
    try {
      frames = this.parser.push(chunk);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    for (const frame of frames) {
      if (frame.opcode === 0x1 || frame.opcode === 0x2) {
        try {
          this.options.onMessage(frame.payload, frame.opcode);
        } catch (error) {
          this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
        }
      } else if (frame.opcode === 0x9) {
        this.socket?.write(encodeClientFrame(frame.payload, 0xa));
        this.lastActivity = Date.now();
      } else if (frame.opcode === 0xa) {
        this.lastActivity = Date.now();
      } else if (frame.opcode === 0x8) {
        const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005;
        const reason = frame.payload.length > 2 ? frame.payload.subarray(2).toString('utf8') : '';
        this.open = false;
        this.closed = true;
        this.options.onClose?.(code, reason);
        const socket = this.socket;
        this.socket = null;
        socket?.end();
        socket?.destroy();
      }
    }
  }

  private fail(error: Error): void {
    this.closed = true;
    this.open = false;
    this.options.onError?.(error);
    const socket = this.socket;
    this.socket = null;
    socket?.destroy();
  }
}
