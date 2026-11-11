import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { parsePari, pariRowToQuotes, type PariPayload } from './pari.js';
import { fetchWithProxy } from './http.js';
import { sportEnabled } from '../normalization/sports.js';
import { config } from '../config.js';

/**
 * Fonbet — the same line protocol PARI runs (Fonbet-family packet, factors
 * 921/922/923 for the full-time result), with two differences:
 *
 *   host  line-<node>.bk6bba-resources.com
 *   path  /ma/events/listBase?lang=en&scopeMarket=1600
 *
 * The bare GET needs no cookie or token (verified 24.10.2026: 15.6 MB, 15 841
 * events, English team names). The packet is identical, so the PARI parser is
 * reused instead of duplicating the format.
 */

const HOSTS = [
  'https://line-lb54-w.bk6bba-resources.com',
  'https://line-lb61-w.bk6bba-resources.com',
];
const PATH = '/ma/events/listBase?lang=en&scopeMarket=1600';
const PAGE_URL = 'https://fon.bet/sports';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const HEADERS: Record<string, string> = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  origin: 'https://fon.bet',
  referer: 'https://fon.bet/',
  'user-agent': UA,
};

export class FonbetAdapter implements SourceAdapter {
  readonly id = 'fonbet' as const;
  readonly displayName = 'Fonbet';
  readonly kind = 'bookmaker' as const;
  readonly officiallySupported = true;
  readonly accessNote =
    'Public Fonbet line JSON (/ma/events/listBase?lang=en); the same packet the page loads, no cookie, token or browser required.';
  readonly docsUrl = null;
  readonly baseUrl = PAGE_URL;
  readonly currency = 'RUB';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;

  private host: string | null = null;

  private async fetchPayload(): Promise<PariPayload> {
    const hosts = this.host ? [this.host, ...HOSTS.filter((h) => h !== this.host)] : HOSTS;
    let lastError: unknown = null;
    for (const host of hosts) {
      try {
        const response = await fetchWithProxy(`${host}${PATH}`, {
          headers: HEADERS,
          signal: AbortSignal.timeout(90_000),
        }, 'fonbet');
        if (!response.ok) {
          lastError = new Error(`HTTP ${response.status} from ${host}`);
          continue;
        }
        const payload = (await response.json()) as PariPayload;
        if (!Array.isArray(payload.events) || payload.events.length === 0) {
          lastError = new Error(`empty payload from ${host}`);
          continue;
        }
        this.host = host;
        return payload;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    const payload = await this.fetchPayload();
    const rows = parsePari(payload, now)
      .filter((row) => sportEnabled(row.sport, config.sports.enabled));
    const quotes = rows.flatMap((row) => pariRowToQuotes(row, 'fonbet'));
    if (quotes.length === 0) throw new Error('Fonbet: no prematch esports 1X2 quotes in the payload.');
    return quotes;
  }

  async checkConnection(): Promise<SourceHealth> {
    const started = Date.now();
    await this.fetchPayload();
    return {
      sourceId: this.id,
      displayName: this.displayName,
      kind: this.kind,
      status: 'connected',
      statusReason: 'Fonbet line API answered.',
      officiallyConnected: true,
      lastFetchAt: new Date().toISOString(),
      lastSuccessAt: new Date().toISOString(),
      latencyMs: Date.now() - started,
      quotesLastRun: 0,
      errorCount: 0,
      lastError: null,
      isDemo: false,
      baseUrl: this.baseUrl,
      docsUrl: this.docsUrl,
    };
  }
}
