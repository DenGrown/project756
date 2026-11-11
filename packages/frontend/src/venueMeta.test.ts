import { describe, expect, it } from 'vitest';
import { venueBadgeMeta, venueInitials, venueLabel } from './venueMeta';

describe('venue display metadata', () => {
  it('keeps the requested bookmakers readable on cards', () => {
    expect(venueLabel('fonbet')).toBe('Fonbet');
    expect(venueLabel('winline')).toBe('Winline');
    expect(venueLabel('bcgame')).toBe('BC.Game');
  });

  it('returns the raw id when the catalog has no label yet', () => {
    expect(venueLabel('newbook')).toBe('newbook');
  });

  it('builds a visible fallback for logos that are not shipped yet', () => {
    for (const id of ['betboom', 'melbet', 'zenit']) {
      const badge = venueBadgeMeta(id);
      expect(badge.label).toMatch(/^[A-Z0-9]{1,3}$/);
      expect(badge.background).toMatch(/^#[0-9a-f]{6}$/i);
    }
    expect(venueBadgeMeta('betboom').label).toBe('BB');
    expect(venueBadgeMeta('melbet').label).toBe('M');
    expect(venueBadgeMeta('zenit').label).toBe('Z');
  });

  it('derives initials for an unknown venue instead of an empty badge', () => {
    expect(venueInitials('BC.Game')).toBe('BG');
    expect(venueInitials('New Book')).toBe('NB');
    expect(venueInitials('')).toBe('?');
  });
});
