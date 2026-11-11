import type { RawQuote, SourceHealth, SourceId } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { scrapeVenue, closeVenue } from '../session/browser.js';
import { VENUE_PROFILES, type VenueKey } from '../session/venues.js';
import { BETBY_ENDPOINTS, fetchBetbyBookHttp } from '../session/betby-http.js';
import { captureToQuotes } from '../session/betby-collect.js';
import { config } from '../config.js';
import { sportEnabled } from '../normalization/sports.js';
import { log } from '../monitoring/logger.js';

/**
 * A book whose odds come from the JSON its own sportsbook page loads.
 *
 * Two transports, same payloads:
 *
 *  - `http`     - the default. The page's own book endpoints answer a plain
 *                 request with no cookie and no token, so no browser is needed.
 *                 Verified 18.10.2026 on all four white-label books: the HTTP
 *                 reader returned 6207 of the 6266 quotes the browser returned
 *                 for Riobet, in 5 s instead of 17 s and with no Chromium
 *                 resident at all.
 *  - `browser`  - the original path, kept as an automatic fallback and for the
 *                 in-play contour, which still needs a rendered page.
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
    'Odds are parsed from the responses the sportsbook page itself loads, not an official API integration.';

  get baseUrl(): string | null {
    // `500casino` is not a dot-com, so take the origin of the configured
    // sportsbook page instead of guessing it from the venue key.
    return new URL(VENUE_PROFILES[this.venue].sportUrl).origin;
  }

  /** `BETBY_TRANSPORT_<VENUE>` wins over the global `BETBY_TRANSPORT`. */
  private transport(): string {
    const perVenue = process.env[`BETBY_TRANSPORT_${this.venue.toUpperCase()}`];
    return (perVenue ?? config.betby.transport).trim().toLowerCase();
  }

  private async readOverHttp(): Promise<{ quotes: RawQuote[]; transportNote: string; networkFailure: boolean }> {
    const result = await fetchBetbyBookHttp(BETBY_ENDPOINTS[this.venue], {
      gapMs: config.betby.httpGapMs,
      budgetMs: config.betby.httpBudgetMs,
      maxChunks: config.betby.httpMaxChunks,
      deltaHops: config.betby.httpDeltaHops,
    });
    const quotes = captureToQuotes(result.capture, {
      sourceId: this.id,
      currency: this.currency,
      commissionRate: this.commissionRate,
    }).filter((quote) => sportEnabled(quote.metadata?.sport, config.sports.enabled));
    const transportNote =
      `http: ${result.versionsRead}/${result.versionsAvailable} chunks, ${quotes.length} quotes` +
      (result.partial ? ', partial' : '') +
      (result.notes.length ? `, ${result.notes.join('; ')}` : '');
    return { quotes, transportNote, networkFailure: result.networkFailure };
  }

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    const transport = this.transport();
    const floor = config.betby.httpMinQuotes;

    if (transport !== 'browser') {
      try {
        const { quotes, transportNote, networkFailure } = await this.readOverHttp();
        if (quotes.length >= floor) {
          log.info('collector', `${this.id}: read over HTTP`, { transportNote });
          /*
           * A previous cycle may have left a cached browser behind (a fallback
           * or an older configuration). Release it as soon as HTTP works again:
           * a dormant context still holds ~1.3 GB.
           */
          await closeVenue(this.venue).catch(() => undefined);
          return quotes;
        }
        const reason = `${transportNote} (below the ${floor} quote floor)`;
        if (networkFailure) {
          // The venue is unreachable at the network level; a browser would fail
          // the same way and only cost memory.
          throw new Error(`${this.displayName}: unreachable over HTTP - ${reason}`);
        }
        if (transport === 'http' || !config.betby.browserFallback) {
          throw new Error(`${this.displayName}: HTTP book was empty or too small - ${reason}`);
        }
        log.warn('collector', `${this.id}: HTTP book too small, using the browser`, { reason });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (transport === 'http' || !config.betby.browserFallback) {
          throw new Error(`${this.displayName}: HTTP book failed - ${message}`);
        }
        log.warn('collector', `${this.id}: HTTP book failed, using the browser`, { error: message });
      }
    }

    const quotes = await scrapeVenue(this.venue, this.id, {
      headed: process.env.SCRAPE_HEADED !== 'false',
      settleMs: Number(process.env.SCRAPE_SETTLE_MS ?? 20_000),
    });
    return quotes.filter((quote) => sportEnabled(quote.metadata?.sport, config.sports.enabled));
  }

  async checkConnection(now: Date): Promise<SourceHealth> {
    /*
     * Neither transport can be probed cheaply: reachability is only known after
     * a real read. This adapter is marked `probeable = false`, so this method is
     * never used to auto-recover the source; it must not claim success it has
     * not observed.
     */
    return {
      sourceId: this.id,
      displayName: this.displayName,
      kind: this.kind,
      status: 'degraded',
      statusReason: 'Reachability is only known after a full read.',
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
  { id: '500casino', venue: '500casino', name: '500 Casino' },
];
