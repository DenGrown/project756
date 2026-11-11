import type { RawQuote, SourceHealth, SourceId } from '../domain/types.js';

/**
 * Uniform adapter contract every venue integration implements.
 *
 * Adapters are allowed to be NOT CONNECTED. That is a first-class state: the
 * registry still lists the source, the API still reports it, and the UI still
 * shows it - it simply never contributes prices.
 */
export interface SourceAdapter {
  readonly id: SourceId;
  readonly displayName: string;
  readonly kind: 'bookmaker' | 'exchange' | 'casino' | 'browser_session';

  /**
   * Whether an official, documented, permitted endpoint exists that we can
   * actually reach. Adapters that cannot answer `true` must not fabricate
   * data - they report themselves as disconnected.
   */
  readonly officiallySupported: boolean;

  /** Human-readable justification, surfaced in the UI and in /api/sources. */
  readonly accessNote: string;

  readonly docsUrl: string | null;
  readonly baseUrl: string | null;

  /** Reported configuration / commission for this venue. */
  readonly currency: string;
  readonly commissionRate: number;

  /** Cheapest price side we are allowed to use when looking for arbs. */
  readonly priceSide: 'ask' | 'bid' | 'last' | 'mid';

  /**
   * Fetch raw quotes. Must throw on failure rather than returning fake data.
   */
  fetchQuotes(now: Date): Promise<RawQuote[]>;

  /**
   * Cheap reachability probe used to set connected / degraded / disconnected.
   *
   * Only called for adapters whose `probeable` is not false. A probe must be
   * cheap and must NOT fabricate a success it did not observe.
   */
  checkConnection(now: Date): Promise<SourceHealth>;

  /**
   * Whether `checkConnection` can decide this source's state on its own.
   *
   * Browser-session scrapers are NOT probeable: the only way to know whether
   * their page renders markets is to run a full scrape. A probe would either be
   * as expensive as a scrape or would lie, so they must be left to the fetch
   * path and never auto-recovered by a probe.
   */
  readonly probeable?: boolean;

  /** Optional cleanup. */
  dispose?(): Promise<void>;
}