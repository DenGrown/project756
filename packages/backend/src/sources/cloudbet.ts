import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { fetchJson } from './http.js';
import { canonicalSport, sportEnabled } from '../normalization/sports.js';
import { config } from '../config.js';
import { log } from '../monitoring/logger.js';

/**
 * Cloudbet - crypto sportsbook with its own public JSON feed.
 *
 * The sportsbook page loads every price from `sports-api/c/v6`. It is the same
 * data the site renders, with no cookie, token or account:
 *
 *   GET /sports-api/c/v6/sports/<sport>?entities=all&locale=en
 *       -> categories[].competitions[] (key, name, eventCount)
 *   GET /sports-api/c/v6/sports/competitions/<key>/events?from=<unix>&...&markets=<key>&sports=<sport>
 *       -> events[] with markets[<key>].submarkets[...].selections[]
 *
 * Market keys are NOT uniform:
 *   soccer               soccer.match_odds        (1X2, period=ft)
 *   basketball           basketball.moneyline     (12, includes OT)
 *   ice-hockey           ice_hockey.1x2           (1X2, period=ft = regular time)
 *   tennis               tennis.winner            (12, period=default)
 *   american-football    american_football.moneyline
 *   baseball             baseball.moneyline
 *
 * The `x-cloudbet-metadata` header is mandatory for the events endpoint; a
 * request without it is rejected with MALFORMED_REQUEST even though the same
 * URL answers in the browser.
 *
 * Settlement caveat: ice hockey uses the 1X2 market (regular time) on purpose,
 * so it can meet the Russian books' 1X2; the `winner` market includes overtime
 * and must not be compared with a regulation-time market.
 */

export const API = 'https://www.cloudbet.com/sports-api/c/v6/sports';
export const PAGE = 'https://www.cloudbet.com/en/sports';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/** Cloudbet sport key -> its match-winner market. */
export const SPORT_MARKETS: Readonly<Record<string, string>> = {
  soccer: 'soccer.match_odds',
  basketball: 'basketball.moneyline',
  'ice-hockey': 'ice_hockey.1x2',
  tennis: 'tennis.winner',
  'american-football': 'american_football.moneyline',
  baseball: 'baseball.moneyline',
  'counter-strike': 'counter_strike.winner',
  'dota-2': 'dota_2.winner',
  'league-of-legends': 'league_of_legends.winner',
  'esport-valorant': 'esport_valorant.winner',
};

/** Cloudbet esports sport keys -> the game labels used across the system. */
export const ESPORTS_GAMES: Readonly<Record<string, string>> = {
  'counter-strike': 'cs2',
  'dota-2': 'dota-2',
  'league-of-legends': 'lol',
  'esport-valorant': 'valorant',
};

/**
 * Default product scope follows ENABLED_SPORTS. The normal esports-only run
 * keeps the four cyber keys; `all` restores the full catalogue. Set
 * CLOUDBET_SPORTS explicitly to override this list.
 */
const DEFAULT_SPORTS = Object.keys(SPORT_MARKETS)
  .filter((sport) => sportEnabled(sport, config.sports.enabled));

export const HEADERS: Record<string, string> = {
  accept: 'application/json',
  'accept-language': 'en-US',
  'content-type': 'application/json',
  referer: PAGE,
  'x-cloudbet-version': 'v1.2.28',
  // base64 of {"is_ech_enabled":false}; the API rejects requests without it.
  'x-cloudbet-metadata': 'eyJpc19lY2hfZW5hYmxlZCI6ZmFsc2V9',
};

export interface CloudbetSelection {
  outcome?: string;
  price?: number;
  maxStake?: number;
  status?: string;
}

export interface CloudbetMarket {
  submarkets?: Record<string, { selections?: CloudbetSelection[] }>;
}

export interface CloudbetEvent {
  id?: number;
  home?: { name?: string };
  away?: { name?: string };
  startTime?: string;
  status?: string;
  markets?: Record<string, CloudbetMarket>;
}

export interface CloudbetCompetition {
  key?: string;
  name?: string;
  eventCount?: number;
}

export interface CloudbetCatalog {
  categories?: Array<{ competitions?: CloudbetCompetition[] }>;
}

export interface CloudbetEventsResponse {
  events?: CloudbetEvent[];
}

/**
 * The match-winner submarket: full time, not a half/period. Basketball and
 * tennis use combined period keys, so a plain `period=ft` search is not enough.
 */
export function cloudbetMatchSelections(market?: CloudbetMarket): CloudbetSelection[] {
  const entries = Object.entries(market?.submarkets ?? {});
  if (entries.length === 0) return [];

  const fullTime = entries.find(([key]) => /(?:^|&)period=ft(?:&|$)/.test(key));
  const withOvertime = entries.find(([key]) => key.includes('period=ot') && key.includes('period=ft'));
  const regular = entries.find(([key]) => key.includes('period=default'));
  const chosen = fullTime ?? withOvertime ?? regular ?? entries[0];
  if (!chosen) return [];
  return chosen[1]?.selections ?? [];
}

function enabled(selection: CloudbetSelection): boolean {
  const status = (selection.status ?? '').trim().toUpperCase();
  return status === '' || status.endsWith('ENABLED');
}

/** `/en/sports/<sport>/<league-without-sport-prefix>/<eventId>`. */
export function cloudbetEventUrl(sportKey: string, competitionKey: string, eventId: number): string {
  const prefix = `${sportKey}-`;
  const league = competitionKey.startsWith(prefix)
    ? competitionKey.slice(prefix.length)
    : competitionKey;
  return `${PAGE}/${sportKey}/${league}/${eventId}`;
}

/** One Cloudbet event -> role-tagged full-time winner quotes. */
export function cloudbetEventToQuotes(
  event: CloudbetEvent,
  sportKey: string,
  competition: CloudbetCompetition,
  now: Date,
): RawQuote[] {
  const marketKey = SPORT_MARKETS[sportKey];
  if (!marketKey) return [];
  if (!event.id || !event.home?.name || !event.away?.name) return [];
  // Cloudbet lists virtual football (and other simulated leagues) under the
  // real sport. Those are not competitive fixtures and must never be compared.
  if (/virtual/i.test(`${competition.key ?? ''} ${competition.name ?? ''}`)) return [];
  if (event.status && event.status !== 'TRADING') return [];

  const startMs = event.startTime ? Date.parse(event.startTime) : NaN;
  if (!Number.isFinite(startMs) || startMs <= now.getTime()) return [];

  const best = new Map<'home' | 'draw' | 'away', CloudbetSelection>();
  for (const selection of cloudbetMatchSelections(event.markets?.[marketKey])) {
    const outcome = (selection.outcome ?? '').trim().toLowerCase();
    if (outcome !== 'home' && outcome !== 'draw' && outcome !== 'away') continue;
    if (!enabled(selection)) continue;
    const price = Number(selection.price);
    if (!Number.isFinite(price) || price <= 1) continue;
    const current = best.get(outcome);
    if (!current || price > Number(current.price)) best.set(outcome, selection);
  }

  const home = best.get('home');
  const away = best.get('away');
  if (!home || !away) return [];
  const draw = best.get('draw');

  const declared: Array<'home' | 'draw' | 'away'> = draw
    ? ['home', 'draw', 'away']
    : ['home', 'away'];
  const externalEventId = `cloudbet_${event.id}`;
  const externalMarketId = `${externalEventId}:1x2`;
  const esportsGame = ESPORTS_GAMES[sportKey] ?? null;
  const sport = esportsGame ? 'esports' : canonicalSport(sportKey) ?? sportKey;
  const eventUrl = competition.key
    ? cloudbetEventUrl(sportKey, competition.key, event.id)
    : PAGE;

  return declared.map((role) => {
    const selection = role === 'home' ? home : role === 'draw' ? draw! : away;
    return {
      sourceId: 'cloudbet',
      externalEventId,
      externalMarketId,
      externalOutcomeId: `${externalMarketId}:${role}`,
      rawEventTitle: `${event.home!.name} - ${event.away!.name}`,
      rawMarketTitle: declared.length === 3 ? 'Match Winner (1X2)' : 'Match Winner (12)',
      rawOutcomeLabel: role === 'home' ? 'Home' : role === 'draw' ? 'Draw' : 'Away',
      rawValue: Number(selection.price),
      oddsType: 'decimal',
      side: role === 'away' ? 'no' : 'yes',
      currency: 'USD',
      commissionRate: 0,
      priceSide: 'ask',
      marketStatus: 'open',
      eventUrl,
      metadata: {
        sport,
        league: competition.name ?? null,
        startTime: new Date(startMs).toISOString(),
        outcomes: declared,
        competitorName:
          role === 'draw'
            ? null
            : role === 'home'
              ? event.home!.name
              : event.away!.name,
        cloudbetEventId: String(event.id),
        cloudbetMarketKey: marketKey,
        maxStake: Number(selection.maxStake) || null,
        esportsGame,
        linkParts: {
          sportKey,
          competitionKey: competition.key ?? null,
          eventId: event.id,
        },
        scraped: true,
      },
    } satisfies RawQuote;
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run `worker` over `items` with a bounded number of parallel requests. */
async function mapLimit<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (true) {
        const current = index;
        index += 1;
        if (current >= items.length) return;
        await worker(items[current]!);
      }
    },
  );
  await Promise.all(runners);
}

export class CloudbetAdapter implements SourceAdapter {
  readonly id = 'cloudbet' as const;
  readonly displayName = 'Cloudbet';
  readonly kind = 'bookmaker' as const;
  readonly officiallySupported = true;
  readonly accessNote =
    'Public JSON loaded by Cloudbet’s own sportsbook page (sports-api v6); the same prices the site renders, no cookie or token.';
  readonly docsUrl = null;
  readonly baseUrl = PAGE;
  readonly currency = 'USD';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    const sports = (process.env.CLOUDBET_SPORTS ?? DEFAULT_SPORTS.join(','))
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value !== '' && SPORT_MARKETS[value] !== undefined);
    const compsPerSport = Math.max(1, Number(process.env.CLOUDBET_COMPS_PER_SPORT ?? 6));
    const eventLimit = Math.max(
      1,
      Math.min(50, Number(process.env.CLOUDBET_EVENT_LIMIT ?? 25)),
    );

    const quotes: RawQuote[] = [];
    const seen = new Set<string>();
    const errors: string[] = [];
    const jobs: Array<{
      sport: string;
      competition: CloudbetCompetition;
      marketKey: string;
    }> = [];

    for (const sport of sports) {
      const marketKey = SPORT_MARKETS[sport];
      if (!marketKey) continue;
      let catalog: CloudbetCatalog;
      try {
        catalog = await fetchJson<CloudbetCatalog>(`${API}/${sport}?entities=all&locale=en`, {
          headers: HEADERS,
          timeoutMs: 25_000,
          source: 'cloudbet',
        });
      } catch (error) {
        errors.push(`${sport}: ${errorMessage(error)}`);
        continue;
      }

      const competitions = (catalog.categories ?? [])
        .flatMap((category) => category.competitions ?? [])
        .filter(
          (competition) =>
            competition.key &&
            (competition.eventCount ?? 0) > 0 &&
            !/virtual/i.test(`${competition.key} ${competition.name ?? ''}`),
        )
        .sort((a, b) => (b.eventCount ?? 0) - (a.eventCount ?? 0))
        .slice(0, compsPerSport);

      for (const competition of competitions) {
        jobs.push({ sport, competition, marketKey });
      }
    }

    /*
     * Competitions are independent reads. They used to run one after another
     * (~40 requests, ~16 s); four at a time keeps the same rate per host while
     * cutting the wall-clock time to a few seconds.
     */
    const concurrency = Math.max(1, Number(process.env.CLOUDBET_CONCURRENCY ?? 4));
    await mapLimit(jobs, concurrency, async ({ sport, competition, marketKey }) => {
      const key = competition.key!;
      const url =
        `${API}/competitions/${encodeURIComponent(key)}/events` +
        `?from=${Math.floor(now.getTime() / 1000)}` +
        '&include-all-event-types=false&include-pretrading=false' +
        `&limit=${eventLimit}&locale=en&markets=${marketKey}&sports=${sport}`;
      try {
        const data = await fetchJson<CloudbetEventsResponse>(url, {
          headers: HEADERS,
          timeoutMs: 30_000,
          source: 'cloudbet',
        });
        for (const event of data.events ?? []) {
          for (const quote of cloudbetEventToQuotes(event, sport, competition, now)) {
            if (seen.has(quote.externalOutcomeId)) continue;
            seen.add(quote.externalOutcomeId);
            quotes.push(quote);
          }
        }
      } catch (error) {
        errors.push(`${key}: ${errorMessage(error)}`);
      }
    });

    if (quotes.length === 0) {
      throw new Error(
        `Cloudbet: no quotes${errors.length ? ` (${errors.slice(0, 3).join('; ')})` : ''}`,
      );
    }
    if (errors.length > 0) {
      log.warn('collector', 'cloudbet: partial read', { errors: errors.slice(0, 5) });
    }
    return quotes;
  }

  async checkConnection(now: Date): Promise<SourceHealth> {
    const started = Date.now();
    try {
      await fetchJson<CloudbetCatalog>(`${API}/soccer?entities=all&locale=en`, {
        headers: HEADERS,
        timeoutMs: 20_000,
        source: 'cloudbet',
      });
      return {
        sourceId: this.id,
        displayName: this.displayName,
        kind: this.kind,
        status: 'connected',
        statusReason: 'Cloudbet sports catalog answered.',
        officiallyConnected: true,
        lastFetchAt: now.toISOString(),
        lastSuccessAt: now.toISOString(),
        latencyMs: Date.now() - started,
        quotesLastRun: 0,
        errorCount: 0,
        lastError: null,
        isDemo: false,
        baseUrl: this.baseUrl,
        docsUrl: this.docsUrl,
      };
    } catch (error) {
      const message = errorMessage(error);
      return {
        sourceId: this.id,
        displayName: this.displayName,
        kind: this.kind,
        status: 'degraded',
        statusReason: `Cloudbet catalog failed: ${message}`,
        officiallyConnected: false,
        lastFetchAt: now.toISOString(),
        lastSuccessAt: null,
        latencyMs: Date.now() - started,
        quotesLastRun: 0,
        errorCount: 0,
        lastError: message,
        isDemo: false,
        baseUrl: this.baseUrl,
        docsUrl: this.docsUrl,
      };
    }
  }
}
