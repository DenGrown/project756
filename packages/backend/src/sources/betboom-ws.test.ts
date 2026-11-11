import { describe, expect, it } from 'vitest';
import { WebSocketFrameParser, encodeClientFrame } from './betboom-ws.js';

function unmaskedFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const first = (fin ? 0x80 : 0) | (opcode & 0x0f);
  const length = payload.length;
  if (length < 126) {
    return Buffer.concat([Buffer.from([first, length]), payload]);
  }
  if (length < 65_536) {
    const header = Buffer.alloc(4);
    header[0] = first;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = first;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(length), 2);
  return Buffer.concat([header, payload]);
}

describe('betboom websocket framing', () => {
  it('masks a client frame and unmasks it in the parser', () => {
    const payload = Buffer.from('sporthub-tree');
    const encoded = encodeClientFrame(payload);
    expect(encoded[1]! & 0x80).toBe(0x80);
    const frames = new WebSocketFrameParser().push(encoded);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.opcode).toBe(0x2);
    expect(frames[0]!.payload.toString()).toBe('sporthub-tree');
  });

  it('reassembles a fragmented binary message', () => {
    const parser = new WebSocketFrameParser();
    const first = unmaskedFrame(0x2, Buffer.from('abc'), false);
    const second = unmaskedFrame(0x0, Buffer.from('def'), true);
    expect(parser.push(first)).toEqual([]);
    const frames = parser.push(second);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.opcode).toBe(0x2);
    expect(frames[0]!.payload.toString()).toBe('abcdef');
  });

  it('keeps control frames separate and handles a partial header', () => {
    const parser = new WebSocketFrameParser();
    const ping = unmaskedFrame(0x9, Buffer.from('p'));
    expect(parser.push(ping.subarray(0, 1))).toEqual([]);
    const frames = parser.push(ping.subarray(1));
    expect(frames).toHaveLength(1);
    expect(frames[0]!.opcode).toBe(0x9);
    expect(frames[0]!.payload.toString()).toBe('p');
  });

  it('handles a 126-byte length header', () => {
    const payload = Buffer.alloc(300, 0x41);
    const frames = new WebSocketFrameParser().push(unmaskedFrame(0x2, payload));
    expect(frames).toHaveLength(1);
    expect(frames[0]!.payload.length).toBe(300);
  });
});
