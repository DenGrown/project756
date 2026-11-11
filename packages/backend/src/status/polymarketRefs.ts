import type { RawQuote } from '../domain/types.js';
import type { CanonicalEventRefInput } from './eventStatus.js';

/**
 * Read Polymarket's optional `eventMetadata.pandascoreMatchId`.
 *
 * Gamma does not guarantee this field. We only accept a non-empty id, never
 * derive one from a title or slug, and never call PandaScore in Phase 1.
 */
export function pandascoreMatchIdFromGammaMetadata(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = (value as Record<string, unknown>).pandascoreMatchId;
  if (typeof raw === 'string') {
    const text = raw.trim();
    return text ? text : null;
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return String(raw);
  }
  return null;
}

/**
 * Build canonical refs for one already-matched Polymarket quote.
 *
 * - the Gamma event id (and market id) is always safe to record;
 * - a PandaScore ref is added only when Gamma actually supplied the id.
 */
export function canonicalRefsForPolymarketQuote(
  quote: Pick<RawQuote, 'sourceId' | 'externalEventId' | 'externalMarketId' | 'metadata'>,
  canonicalEventId: string,
): CanonicalEventRefInput[] {
  if (quote.sourceId !== 'polymarket') return [];

  const refs: CanonicalEventRefInput[] = [{
    canonicalEventId,
    provider: 'polymarket',
    externalEventId: quote.externalEventId,
    externalMarketId: quote.externalMarketId,
  }];

  const pandascoreMatchId = pandascoreMatchIdFromGammaMetadata({
    pandascoreMatchId: quote.metadata?.pandascoreMatchId,
  });
  if (pandascoreMatchId) {
    refs.push({
      canonicalEventId,
      provider: 'pandascore',
      externalEventId: pandascoreMatchId,
      externalMarketId: null,
    });
  }

  return refs;
}
