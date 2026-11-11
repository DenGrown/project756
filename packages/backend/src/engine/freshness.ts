import type { FreshnessStatus, OddsQuote } from '../domain/types.js';
import { config } from '../config.js';

/**
 * Freshness rules.
 *
 * A stale price is never allowed to masquerade as a current one. When a venue
 * stops responding we keep its last price for history, but it is marked stale
 * and dropped from the live list.
 */

export interface FreshnessVerdict {
  isFresh: boolean;
  status: FreshnessStatus;
  /** Age based on when WE observed the quote. */
  ageSeconds: number;
  /** Age based on the venue's own update timestamp, when it supplied one. */
  sourceAgeSeconds: number | null;
  reason: string;
}

/** Age of a quote in seconds, based on when WE observed it. */
export function quoteAgeSeconds(quote: OddsQuote, now: Date): number {
  return Math.max(0, (now.getTime() - Date.parse(quote.observedAt)) / 1000);
}

/**
 * Age of the venue's own last-update timestamp. This is deliberately separate
 * from our observation age: a poller can re-read an unchanged snapshot every
 * second while the venue stopped changing the price 20 minutes ago.
 */
export function sourceQuoteAgeSeconds(quote: OddsQuote, now: Date): number | null {
  if (!quote.sourceUpdatedAt) return null;
  const sourceTime = Date.parse(quote.sourceUpdatedAt);
  if (!Number.isFinite(sourceTime)) return null;
  return Math.max(0, (now.getTime() - sourceTime) / 1000);
}

export function evaluateFreshness(
  quote: OddsQuote,
  now: Date,
  opts: { sourceDown?: boolean; checkSourceAge?: boolean } = {},
): FreshnessVerdict {
  const ageSeconds = quoteAgeSeconds(quote, now);
  const sourceAgeSeconds = sourceQuoteAgeSeconds(quote, now);

  if (quote.isDemo) {
    return {
      isFresh: true,
      status: 'demo',
      ageSeconds,
      sourceAgeSeconds,
      reason: 'Deterministic demonstration data, not a live price.',
    };
  }

  const isLive = quote.raw.metadata?.isLive === true;
  const maxAge = (isLive ? config.freshness.maxLiveQuoteAgeMs : config.freshness.maxQuoteAgeMs) / 1000;

  if (ageSeconds > maxAge) {
    if (opts.sourceDown && config.freshness.markStaleOnSourceFailure) {
      return {
        isFresh: false,
        status: 'stale_source_down',
        ageSeconds,
        sourceAgeSeconds,
        reason: `Source unreachable; keeping the last price (${Math.round(ageSeconds)}s old) for history only.`,
      };
    }
    return {
      isFresh: false,
      status: 'stale',
      ageSeconds,
      sourceAgeSeconds,
      reason: `Quote is ${Math.round(ageSeconds)}s old, exceeding the ${Math.round(maxAge)}s freshness limit.`,
    };
  }

  const checkSourceAge = opts.checkSourceAge ?? config.freshness.liveSourceAgeGateEnabled;
  const sourceAgeGateApplies = config.freshness.liveSourceAgeGateSources.includes(quote.sourceId);
  const maxSourceAge = config.freshness.maxLiveSourceAgeMs / 1000;
  if (
    isLive
    && checkSourceAge
    && sourceAgeGateApplies
    && sourceAgeSeconds !== null
    && sourceAgeSeconds > maxSourceAge
  ) {
    return {
      isFresh: false,
      status: 'stale',
      ageSeconds,
      sourceAgeSeconds,
      reason: `Venue timestamp is ${Math.round(sourceAgeSeconds)}s old, exceeding the ${Math.round(maxSourceAge)}s source-age limit; the last observed price is not current.`,
    };
  }

  return {
    isFresh: true,
    status: 'fresh',
    ageSeconds,
    sourceAgeSeconds,
    reason: 'Within the freshness window.',
  };
}

/**
 * Difference between the newest and oldest leg, in seconds. A wide skew means
 * the two prices were not observed simultaneously and the "arb" may already
 * have vanished.
 */
export function legTimeSkewSeconds(
  quotes: readonly { observedAt: string }[],
): number {
  if (quotes.length < 2) return 0;
  const times = quotes.map((q) => Date.parse(q.observedAt)).filter(Number.isFinite);
  if (times.length < 2) return 0;
  return (Math.max(...times) - Math.min(...times)) / 1000;
}

/** Live legs need a tighter clock-skew allowance than prematch legs. */
export function maxLegSkewMsFor(quotes: readonly OddsQuote[]): number {
  return quotes.some((quote) => quote.raw.metadata?.isLive === true)
    ? config.freshness.maxLiveLegSkewMs
    : config.freshness.maxLegSkewMs;
}

export function hasExcessiveSkew(quotes: readonly OddsQuote[]): boolean {
  return legTimeSkewSeconds(quotes) * 1000 > maxLegSkewMsFor(quotes);
}

/** Filter a list down to quotes that may be used right now. */
export function keepUsableQuotes(quotes: OddsQuote[], now: Date): OddsQuote[] {
  return quotes.filter((q) => {
    if (!q.isArbitrageEligible) return false;
    return evaluateFreshness(q, now).isFresh;
  });
}