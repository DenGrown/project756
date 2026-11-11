import type { CanonicalAliasRegistry } from '../matching/canonicalAliases.js';

/**
 * Polymarket status -> canonical event resolver for the stable-id prototype.
 *
 * Polymarket's sports feed carries a Gamma `gameId`; the odds adapter carries
 * the Gamma event id. Both are *refs*, never canonical ids of their own. This
 * resolver only looks them up:
 *
 *   gameId/eventId -> source ref -> alias chain -> canonical event
 *
 * It deliberately has no "create an event" path. An unmatched status frame must
 * wait for the catalogue/matcher to bind the ref, exactly like the Phase 2A
 * writer does today. In particular it can never create the old
 * `polymarket:<gameId>` status-only row.
 */

export type PolymarketStatusRef = 'gameId' | 'externalEventId';

export interface PolymarketStatusTarget {
  canonicalEventId: string | null;
  /** Which Polymarket identity matched, or null when nothing is bound yet. */
  matchedRef: PolymarketStatusRef | null;
  provider: 'polymarket';
  externalEventId: string;
  gameId: string | null;
  reason: string;
}

export interface PolymarketStatusLookup {
  gameId?: string | null;
  externalEventId?: string | null;
}

export interface StableStatusResolver {
  resolvePolymarketStatus(input: PolymarketStatusLookup): PolymarketStatusTarget;
}

function text(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

export function resolvePolymarketStatusTarget(
  input: PolymarketStatusLookup,
  registry: CanonicalAliasRegistry,
): PolymarketStatusTarget {
  const gameId = text(input.gameId);
  const externalEventId = text(input.externalEventId) ?? '';
  const candidates: Array<{ ref: PolymarketStatusRef; id: string }> = [];
  if (gameId) candidates.push({ ref: 'gameId', id: gameId });
  if (externalEventId) candidates.push({ ref: 'externalEventId', id: externalEventId });

  for (const candidate of candidates) {
    const canonicalEventId = registry.resolveRef('polymarket', candidate.id);
    if (!canonicalEventId) continue;
    return {
      canonicalEventId,
      matchedRef: candidate.ref,
      provider: 'polymarket',
      externalEventId,
      gameId,
      reason: `Polymarket ${candidate.ref} ${candidate.id} resolves through a canonical ref/alias.`,
    };
  }

  return {
    canonicalEventId: null,
    matchedRef: null,
    provider: 'polymarket',
    externalEventId,
    gameId,
    reason:
      'No canonical Polymarket ref is bound for this gameId/event id; the status must wait for a ref instead of creating a status-only event.',
  };
}

/**
 * Guard for a status writer: only write to the resolved canonical match.
 * Returns null when the ref is unknown or points at a non-match event.
 */
export function canonicalMatchIdForPolymarketStatus(
  input: PolymarketStatusLookup,
  registry: CanonicalAliasRegistry,
  isMatch: (id: string) => boolean,
): string | null {
  const target = resolvePolymarketStatusTarget(input, registry);
  if (!target.canonicalEventId) return null;
  return isMatch(target.canonicalEventId) ? target.canonicalEventId : null;
}
