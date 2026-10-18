import type { RawQuote, SourceHealth, SourceId } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { scrapeVenue } from '../session/browser.js';
import type { VenueKey } from '../session/venues.js';

/**
 * A book whose odds are read from its own website through a browser session.
 *
 * This is NOT an official API integration. It is reported as such everywhere so
 * nobody mistakes it for a licensed feed.
 */
export class BrowserSessionAdapter implements SourceAdapter {
  readonly officiallySupported = false;
  readonly probeable = false;
  readonly docsUrl = null;
  readonly kind = 'browser_session' as const;
  readonly currency = 'USD';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;

  constructor(
    readonly id: SourceId,
    readonly venue: VenueKey,
    readonly displayName: string,
  ) {}

  readonly accessNote =
    'Odds are parsed from responses loaded by the sportsbook in a browser session, not an official API integration.';

  get baseUrl(): string | null {
    return `https://${this.venue}.com`;
  }

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    return scrapeVenue(this.venue, this.id, {
      headed: process.env.SCRAPE_HEADED !== 'false',
      settleMs: Number(process.env.SCRAPE_SETTLE_MS ?? 20_000),
    });
  }

  async checkConnection(now: Date): Promise<SourceHealth> {
    /*
     * A browser session cannot be probed cheaply: its reachability is only
     * known after a full scrape. This adapter is marked `probeable = false`, so
     * this method is never used to auto-recover the source; it must not claim
     * success it has not observed.
     */
    return {
      sourceId: this.id,
      displayName: this.displayName,
      kind: this.kind,
      status: 'degraded',
      statusReason: 'Browser-session reachability is only known after a scrape.',
      officiallyConnected: false,
      lastFetchAt: now.toISOString(),
      lastSuccessAt: null,
      latencyMs: null,
      quotesLastRun: 0,
      errorCount: 0,
      lastError: null,
      isDemo: false,
      baseUrl: this.baseUrl,
      docsUrl: null,
    };
  }
}

export const BROWSER_SOURCES: Array<{
  id: SourceId;
  venue: VenueKey;
  name: string;
}> = [
  { id: 'riobet', venue: 'riobet', name: 'Riobet' },
  { id: 'duel', venue: 'duel', name: 'Duel.com' },
  { id: 'bcgame', venue: 'bcgame', name: 'BC.Game' },
  { id: 'roobet', venue: 'roobet', name: 'Roobet' },
  { id: 'gamdom', venue: 'gamdom', name: 'Gamdom' },
];
