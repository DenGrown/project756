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
  ageSeconds: number;
  reason: string;
}

/** Age of a quote in seconds, based on when WE observed it. */
export function quoteAgeSeconds(quote: OddsQuote, now: Date): number {
  return Math.max(0, (now.getTime() - Date.parse(quote.observedAt)) / 1000);
}

export function evaluateFreshness(
  quote: OddsQuote,
  now: Date,
  opts: { sourceDown?: boolean } = {},
): FreshnessVerdict {
  const ageSeconds = quoteAgeSeconds(quote, now);

  if (quote.isDemo) {
    return {
      isFresh: true,
      status: 'demo',
      ageSeconds,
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
        reason: `Source unreachable; keeping the last price (${Math.round(ageSeconds)}s old) for history only.`,
      };
    }
    return {
      isFresh: false,
      status: 'stale',
      ageSeconds,
      reason: `Quote is ${Math.round(ageSeconds)}s old, exceeding the ${Math.round(maxAge)}s freshness limit.`,
    };
  }

  return {
    isFresh: true,
    status: 'fresh',
    ageSeconds,
    reason: 'Within the freshness window.',
  };
}

/**
 * Difference between the newest and oldest leg, in seconds. A wide skew means
 * the two prices were not observed simultaneously and the "arb" may already
 * have vanished.
 */
export function legTimeSkewSeconds(
  quotes: Array<{ observedAt: string }>,
): number {
  if (quotes.length < 2) return 0;
  const times = quotes.map((q) => Date.parse(q.observedAt)).filter(Number.isFinite);
  if (times.length < 2) return 0;
  return (Math.max(...times) - Math.min(...times)) / 1000;
}

export function hasExcessiveSkew(quotes: Array<{ observedAt: string }>): boolean {
  return legTimeSkewSeconds(quotes) * 1000 > config.freshness.maxLegSkewMs;
}

/** Filter a list down to quotes that may be used right now. */
export function keepUsableQuotes(quotes: OddsQuote[], now: Date): OddsQuote[] {
  return quotes.filter((q) => {
    if (!q.isArbitrageEligible) return false;
    return evaluateFreshness(q, now).isFresh;
  });
}