export type ResultsView = 'grid' | 'list';

export const RESULTS_VIEW_STORAGE_KEY = 'p756:results-view:v1';

/** Unknown or missing values must fall back to the original tile view. */
export function parseResultsView(value: string | null): ResultsView {
  return value === 'list' ? 'list' : 'grid';
}
