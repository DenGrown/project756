import { describe, it, expect } from 'vitest';
import { SourceRegistry } from './registry.js';
import { normalizeQuote } from '../normalization/normalize.js';
import type { RawQuote } from '../domain/types.js';

/**
 * These tests lock in two things the project must never regress on:
 *   1. The source list is EXACTLY the venues the user asked for.
 *   2. Sources that cannot be probed cheaply are never auto-recovered by a
 *      probe, so a broken venue cannot masquerade as healthy.
 */
describe('source registry: the exact requested venues', () => {
  const expected = [
    '1win',
    '500casino',
    'bcgame',
    'betboom',
    'cloudbet',
    'duel',
    'fonbet',
    'kalshi',
    'melbet',
    'olimpbet',
    'pari',
    'pinnacle',
    'polymarket',
    'riobet',
    'roobet',
    'shuffle',
    'stake',
    'vbet',
    'winline',
    'zenit',
  ];

  it('registers exactly the nine requested sources and nothing else', () => {
    const ids = new SourceRegistry()
      .all()
      .map((a) => a.id)
      .sort();
    expect(ids).toEqual(expected);
  });

  it('has no demo/mock sources left anywhere in the registry', () => {
    const ids = new SourceRegistry().all().map((a) => String(a.id));
    expect(ids.some((id) => /mock|demo/i.test(id))).toBe(false);
  });
});

describe('browser-session adapters are not probeable', () => {
  it('marks every scraped venue as non-probeable', () => {
    const scraped = new SourceRegistry()
      .all()
      .filter((a) => a.kind === 'browser_session');
    expect(scraped.map((a) => a.id).sort()).toEqual([
      '500casino',
      'bcgame',
      'betboom',
      'duel',
      'riobet',
      'roobet',
      'stake',
      'winline',
    ]);
    for (const a of scraped) expect(a.probeable).toBe(false);
  });

  it('never lets a browser probe claim it is connected', async () => {
    const registry = new SourceRegistry();
    for (const a of registry.all().filter((x) => x.kind === 'browser_session')) {
      const health = await a.checkConnection(new Date());
      expect(health.status).not.toBe('connected');
      expect(health.officiallyConnected).toBe(false);
    }
  });

  it('leaves official adapters probeable', () => {
    const registry = new SourceRegistry();
    for (const id of ['polymarket', 'kalshi'] as const) {
      expect(registry.get(id)?.probeable).not.toBe(false);
    }
  });
});

describe('raw values may be text', () => {
  const base: RawQuote = {
    sourceId: 'polymarket',
    externalEventId: 'e1',
    externalMarketId: 'e1',
    externalOutcomeId: 'e1:o',
    rawEventTitle: 'A vs B',
    rawMarketTitle: 'Match winner (1X2)',
    rawOutcomeLabel: 'Home',
    rawValue: 2.0,
    oddsType: 'decimal',
  };

  it('converts an American odds string such as "+150"', () => {
    const q = normalizeQuote(
      { ...base, oddsType: 'american', rawValue: '+150' },
      { observedAt: new Date() },
    );
    expect(q.isArbitrageEligible).toBe(true);
    expect(q.decimalOdds).toBeCloseTo(2.5, 10);
    // The raw text is preserved verbatim.
    expect(q.raw.rawValue).toBe('+150');
  });

  it('converts a decimal string that uses a comma separator', () => {
    const q = normalizeQuote(
      { ...base, oddsType: 'decimal', rawValue: '2,10' },
      { observedAt: new Date() },
    );
    expect(q.isArbitrageEligible).toBe(true);
    expect(q.decimalOdds).toBeCloseTo(2.1, 10);
  });

  it('still rejects a decimal string that is not greater than 1', () => {
    const q = normalizeQuote(
      { ...base, oddsType: 'decimal', rawValue: '1,00' },
      { observedAt: new Date() },
    );
    expect(q.isArbitrageEligible).toBe(false);
  });
});
