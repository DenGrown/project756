import type { OneWinGroup } from './onewin.js';

/**
 * Safe shared 1win group selectors.
 *
 * `onewin.ts` (wire + quote builder) and `onewin-state.ts` (stateful merger)
 * both need the exact esports Winner rule. Keeping it here, with only a
 * type-only import from `onewin.ts`, lets both modules use it without a
 * runtime import cycle.
 */

/** Real esports Winner group id observed on the live 1win feed. */
export const ONEWIN_WINNER_GROUP_ID = '53278';

function stringId(value: number | string | undefined | null): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

/**
 * Exact esports Winner selector: the real group id or an exact `Winner` title.
 * `Map 1. Winner` / `Map 2. Winner` are deliberately never accepted as a
 * fallback: they describe a different market.
 */
export function oneWinGroupForEsports(
  groups: readonly OneWinGroup[],
): OneWinGroup | null {
  const usable = groups.filter(
    (group) => group.isBase !== false && (group.oddsList?.length ?? 0) > 0,
  );
  const byId = usable.find(
    (group) => stringId(group.id) === ONEWIN_WINNER_GROUP_ID,
  );
  if (byId) return byId;
  return usable.find(
    (group) => (group.name ?? '').trim().toLowerCase() === 'winner',
  ) ?? null;
}
