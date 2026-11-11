import { describe, expect, it } from 'vitest';
import { parseResultsView, RESULTS_VIEW_STORAGE_KEY } from './resultsView';

describe('results view preference', () => {
  it('keeps the persisted list mode', () => {
    expect(parseResultsView('list')).toBe('list');
  });

  it('falls back to the tile view for a missing or corrupted value', () => {
    expect(parseResultsView(null)).toBe('grid');
    expect(parseResultsView('')).toBe('grid');
    expect(parseResultsView('table')).toBe('grid');
  });

  it('uses a versioned storage key', () => {
    expect(RESULTS_VIEW_STORAGE_KEY).toBe('p756:results-view:v1');
  });
});
