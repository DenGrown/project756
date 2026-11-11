import { describe, expect, it } from 'vitest';
import type { ArbitrageOpportunity } from '../domain/types.js';
import { diffRows, fingerprintOpportunity } from './streamDelta.js';

function row(id: string, overrides: Partial<ArbitrageOpportunity> = {}): ArbitrageOpportunity {
  return {
    id,
    isLive: true,
    updatedAt: '2026-11-11T12:00:00.000Z',
    lastSeenAt: '2026-11-11T12:00:00.000Z',
    oldestLegAgeSeconds: 5,
    grossRoiPercent: 2,
    ...overrides,
  } as ArbitrageOpportunity;
}

describe('SSE row deltas', () => {
  it('ignores volatile check timestamps in the content fingerprint', () => {
    const left = row('a', {
      legs: [{ observedAt: '2026-11-11T12:00:00.000Z' }],
    } as unknown as Partial<ArbitrageOpportunity>);
    const right = row('a', {
      updatedAt: '2026-11-11T12:00:01.000Z',
      lastSeenAt: '2026-11-11T12:00:01.000Z',
      oldestLegAgeSeconds: 9,
      legs: [{ observedAt: '2026-11-11T12:00:01.000Z' }],
    } as unknown as Partial<ArbitrageOpportunity>);
    expect(fingerprintOpportunity(left)).toBe(fingerprintOpportunity(right));
  });

  it('upserts only rows whose content changed and reports removed ids', () => {
    const first = row('a');
    const second = row('b');
    const previous = new Map([
      ['a', { fingerprint: fingerprintOpportunity(first), row: first }],
      ['b', { fingerprint: fingerprintOpportunity(second), row: second }],
    ]);

    const changed = row('a', { grossRoiPercent: 3 });
    const next = diffRows(previous, [changed, row('c')]);

    expect(next.upserts.map((item) => item.id)).toEqual(['a', 'c']);
    expect(next.removes).toEqual(['b']);
    expect(next.next.has('b')).toBe(false);
  });

  it('sends an empty diff for a tick where only the frame clock moved', () => {
    const stable = row('a');
    const previous = new Map([
      ['a', { fingerprint: fingerprintOpportunity(stable), row: stable }],
    ]);
    const tick = row('a', {
      updatedAt: '2026-11-11T12:00:01.000Z',
      lastSeenAt: '2026-11-11T12:00:01.000Z',
    });

    expect(diffRows(previous, [tick]).upserts).toEqual([]);
    expect(diffRows(previous, [tick]).removes).toEqual([]);
  });
});
