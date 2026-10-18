import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { Page, Response } from 'playwright';
import { BetbyCollector, captureToQuotes } from './betby-collect.js';

const DESCRIPTIONS = {
  '1': {
    id: '1', name: '1x2', market_type: 'Result',
    variants: { '': [{ outcomes: [
      { id: '1', name: '{$competitor1}' },
      { id: '2', name: 'X' },
      { id: '3', name: '{$competitor2}' },
    ] }] },
  },
};

describe('BetbyCollector capture', () => {
  it('keeps live and prematch chunks apart and tags the live quotes', async () => {
    const emitter = new EventEmitter();
    const collector = new BetbyCollector(emitter as unknown as Page);
    const response = (url: string, body: unknown): Response => ({
      url: () => url,
      status: () => 200,
      text: async () => JSON.stringify(body),
    }) as Response;

    collector.attach();
    emitter.emit('response', response('https://book.test/api/v4/live/brand/123/ru/1', {
      sports: { '9': { slug: 'cs2' } },
      events: { live: {
        desc: { sport: '9', competitors: [{ name: 'Live A' }, { name: 'Live B' }] },
        markets: { '1': { '': { '1': { k: '1.9' }, '2': { k: '3.1' }, '3': { k: '1.9' } } } },
      } },
    }));
    emitter.emit('response', response('https://book.test/api/v3/descriptions/brand/123/markets/ru', DESCRIPTIONS));
    emitter.emit('response', response('https://book.test/api/v4/prematch/brand/123/ru/1', {
      sports: { '1': { slug: 'soccer' } },
      events: { future: {
        desc: { scheduled: 1792139400, sport: '1', competitors: [{ name: 'A' }, { name: 'B' }] },
        markets: { '1': { '': { '1': { k: '2.1' }, '2': { k: '3.2' }, '3': { k: '3.8' } } } },
      } },
    }));
    collector.detach();
    await collector.drain();

    // Descriptions + prematch + live are all captured, but the two books are
    // stored in separate lists.
    expect(collector.capture.chunkCount).toBe(3);
    expect(collector.capture.prematchChunks).toHaveLength(1);
    expect(collector.capture.liveChunks).toHaveLength(1);

    const quotes = captureToQuotes(collector.capture, {
      sourceId: 'roobet', currency: 'USD', commissionRate: 0,
    });
    expect(quotes).toHaveLength(6);

    const live = quotes.filter((quote) => quote.metadata?.isLive === true);
    const prematch = quotes.filter((quote) => quote.metadata?.isLive !== true);
    expect(live).toHaveLength(3);
    expect(prematch).toHaveLength(3);
    // A shared engine event id must produce distinct external ids per book.
    for (const quote of live) expect(quote.externalEventId).toContain('_live_');
    for (const quote of prematch) expect(quote.externalEventId).not.toContain('_live_');
    expect(prematch.map((quote) => quote.rawEventTitle)).toEqual(['A - B', 'A - B', 'A - B']);
    expect(live.map((quote) => quote.metadata?.sport)).toEqual(['esports', 'esports', 'esports']);
  });
});
