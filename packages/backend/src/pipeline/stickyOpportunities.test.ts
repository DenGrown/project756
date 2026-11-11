import { describe, expect, it } from 'vitest';
import type { ArbitrageOpportunity } from '../domain/types.js';
import {
  activeStickyIds,
  collectStickyOpportunities,
} from './stickyOpportunities.js';

function row(id: string, roi = -1): ArbitrageOpportunity {
  return { id, netRoiPercent: roi, grossRoiPercent: roi } as ArbitrageOpportunity;
}

describe('sticky opportunities', () => {
  it('drops ids that have been unbuildable for longer than the TTL', () => {
    const now = new Date('2026-11-11T12:00:00.000Z');
    const seen = new Map([
      ['active', now.getTime() - 1_000],
      ['expired', now.getTime() - 61_000],
    ]);

    expect(activeStickyIds(seen, now, 60_000)).toEqual(['active']);
    expect(seen.has('expired')).toBe(false);
  });

  it('keeps a previously visible row when it becomes negative', () => {
    const first = new Date('2026-11-11T12:00:00.000Z');
    const second = new Date('2026-11-11T12:00:10.000Z');
    const seen = new Map<string, number>();

    expect(collectStickyOpportunities(seen, [row('arb-a', 2)], [], first)).toEqual([]);

    const tracked = row('arb-a', -1);
    const sticky = collectStickyOpportunities(seen, [], [tracked], second);

    expect(sticky).toHaveLength(1);
    expect(sticky[0]!.id).toBe('arb-a');
    expect(sticky[0]!.sticky).toBe(true);
    expect(tracked.sticky).toBeUndefined();
  });

  it('never exposes a tracked row that was not previously visible', () => {
    const now = new Date('2026-11-11T12:00:00.000Z');
    const seen = new Map<string, number>();

    expect(collectStickyOpportunities(seen, [], [row('pinned-only')], now)).toEqual([]);
  });

  it('refreshes an active negative row so it does not expire', () => {
    const start = new Date('2026-11-11T12:00:00.000Z');
    const later = new Date('2026-11-11T12:30:00.000Z');
    const seen = new Map<string, number>();

    collectStickyOpportunities(seen, [row('arb-a', 2)], [], start);
    const sticky = collectStickyOpportunities(seen, [], [row('arb-a', -1)], later, 60_000);

    expect(sticky).toHaveLength(1);
    expect(activeStickyIds(seen, later, 60_000)).toEqual(['arb-a']);
  });
});
