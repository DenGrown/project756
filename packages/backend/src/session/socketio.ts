/**
 * Engine.IO v3 / Socket.IO v2 frame decoding.
 *
 * The sportsbooks run a Socket.IO sports engine. The browser negotiates the
 * socket and subscribes; we only need to decode the frames the page already
 * receives, so this module is pure string parsing and fully unit-testable.
 *
 * Frame shapes observed live (Riobet):
 *   "2probe" / "3probe"  - Engine.IO ping/pong used during upgrade
 *   "5"                  - Engine.IO upgrade
 *   "2" / "3"            - Engine.IO ping / pong heartbeat
 *   "42[...]"            - Engine.IO message carrying a Socket.IO EVENT
 */

export type EngineIoType =
  | 'open'
  | 'close'
  | 'ping'
  | 'pong'
  | 'message'
  | 'upgrade'
  | 'noop';

export interface EngineIoFrame {
  type: EngineIoType;
  /** Everything after the leading type digit. */
  payload: string;
}

const ENGINE_TYPES: Record<string, EngineIoType> = {
  '0': 'open',
  '1': 'close',
  '2': 'ping',
  '3': 'pong',
  '4': 'message',
  '5': 'upgrade',
  '6': 'noop',
};

/** Decode one Engine.IO frame. Returns null for input that is not a frame. */
export function decodeEngineIo(raw: string): EngineIoFrame | null {
  if (!raw) return null;
  const digit = raw[0];
  if (digit === undefined) return null;
  const type = ENGINE_TYPES[digit];
  if (!type) return null;
  return { type, payload: raw.slice(1) };
}

export interface SocketIoEvent {
  /** Event name, e.g. "sportsbook/odds". */
  name: string;
  args: unknown[];
}

/**
 * Decode a Socket.IO v2 EVENT packet (type '2').
 *
 * Grammar: `2[<namespace>,][<ackId>]<json array>`.
 * Returns null for packets that are not events (connect/ack/error/binary).
 */
export function decodeSocketIoEvent(payload: string): SocketIoEvent | null {
  if (payload[0] !== '2') return null;
  let body = payload.slice(1);

  // Optional namespace: "2/admin,["ev"]" or "2/admin,42["ev"]".
  if (body[0] === '/') {
    const comma = body.indexOf(',');
    if (comma === -1) return null;
    body = body.slice(comma + 1);
  }

  // Optional ack id: "243["ev"]".
  const ack = /^\d+/.exec(body);
  if (ack) body = body.slice(ack[0].length);

  const parsed = safeJson(body);
  if (!Array.isArray(parsed) || typeof parsed[0] !== 'string') return null;
  return { name: parsed[0], args: parsed.slice(1) };
}

/** Convenience: engine frame -> socket event, when the frame carries one. */
export function decodeOddsFrame(raw: string): SocketIoEvent | null {
  const frame = decodeEngineIo(raw);
  if (!frame || frame.type !== 'message') return null;
  return decodeSocketIoEvent(frame.payload);
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
