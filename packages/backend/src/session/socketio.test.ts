import { describe, it, expect } from 'vitest';
import { decodeEngineIo, decodeOddsFrame, decodeSocketIoEvent } from './socketio.js';

describe('decodeEngineIo', () => {
  it('classifies the frames seen live during the socket upgrade', () => {
    expect(decodeEngineIo('2probe')).toEqual({ type: 'ping', payload: 'probe' });
    expect(decodeEngineIo('3probe')).toEqual({ type: 'pong', payload: 'probe' });
    expect(decodeEngineIo('5')).toEqual({ type: 'upgrade', payload: '' });
    expect(decodeEngineIo('2')).toEqual({ type: 'ping', payload: '' });
    expect(decodeEngineIo('3')).toEqual({ type: 'pong', payload: '' });
    expect(decodeEngineIo('0{"sid":"abc"}')).toEqual({
      type: 'open',
      payload: '{"sid":"abc"}',
    });
  });

  it('marks a message frame and keeps the socket.io packet intact', () => {
    expect(decodeEngineIo('42["ev",1]')).toEqual({ type: 'message', payload: '2["ev",1]' });
  });

  it('rejects non-frames', () => {
    expect(decodeEngineIo('')).toBeNull();
    expect(decodeEngineIo('hello')).toBeNull();
    expect(decodeEngineIo('9')).toBeNull();
  });
});

describe('decodeSocketIoEvent', () => {
  it('decodes a plain event', () => {
    const e = decodeSocketIoEvent('2["odds",{"id":7}]');
    expect(e).toEqual({ name: 'odds', args: [{ id: 7 }] });
  });

  it('decodes an event with several args', () => {
    const e = decodeSocketIoEvent('2["match",123,"live"]');
    expect(e?.name).toBe('match');
    expect(e?.args).toEqual([123, 'live']);
  });

  it('strips a namespace prefix', () => {
    const e = decodeSocketIoEvent('2/sportsbook,["odds",1]');
    expect(e).toEqual({ name: 'odds', args: [1] });
  });

  it('strips an ack id', () => {
    const e = decodeSocketIoEvent('243["odds",1]');
    expect(e).toEqual({ name: 'odds', args: [1] });
  });

  it('returns null for non-event packets', () => {
    expect(decodeSocketIoEvent('0')).toBeNull(); // connect
    expect(decodeSocketIoEvent('1')).toBeNull(); // disconnect
    expect(decodeSocketIoEvent('3[1]')).toBeNull(); // ack
    expect(decodeSocketIoEvent('2not-json')).toBeNull();
    expect(decodeSocketIoEvent('2{"not":"array"}')).toBeNull();
    expect(decodeSocketIoEvent('2[42]')).toBeNull(); // first arg is not a name
  });
});

describe('decodeOddsFrame', () => {
  it('goes from a raw engine frame to a socket event', () => {
    const e = decodeOddsFrame('42["update",{"market":"1x2"}]');
    expect(e?.name).toBe('update');
    expect(e?.args).toEqual([{ market: '1x2' }]);
  });

  it('ignores heartbeats and upgrades', () => {
    expect(decodeOddsFrame('2')).toBeNull();
    expect(decodeOddsFrame('3probe')).toBeNull();
    expect(decodeOddsFrame('5')).toBeNull();
  });
});
