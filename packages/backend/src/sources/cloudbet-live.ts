/**
 * Cloudbet in-play odds over the public sportsbook HTTP API.
 *
 * The live esports page issues exactly one request for its whole in-play slice:
 *
 *   GET https://www.cloudbet.com/sports-api/c/v6/sports/events
 *       ?live=true&locale=en
 *       &markets=counter_strike.winner&markets=dota_2.winner...
 *       &sports=counter-strike&sports=dota-2...
 *
 * It is the same `c/v6` surface the prematch adapter already reads, but the
 * `/sports/events` route with `live=true` returns the events that are currently
 * in play, with live market prices under each event. No cookie, token or
 * account is involved.
 *
 * The response is grouped as:
 *
 *   { data: { sports: [ { key, competitions: [ { key, events: [ {
 *       id, home, away, startTime, status: "TRADING_LIVE", markets: {...}
 *   } ] } ] } ] } }
 *
 * Only the match-winner market is used: per-map winners, map handicaps and map
 * totals are different markets and must never be compared with another venue's
 * match winner.
 */
import type { RawQuote } from '../domain/types.js';
import { canonicalSport } from '../normalization/sports.js';
import {
  API,
  PAGE,
  HEADERS,
  SPORT_MARKETS,
  ESPORTS_GAMES,
  cloudbetMatchSelections,
  type CloudbetEvent,
  type CloudbetSelection,
} from './cloudbet.js';
import { fetchJson } from './http.js';

const SITE_ORIGIN = new URL(PAGE).origin;

/** The four esports titles the rest of the system knows how to match. */
export const CLOUDBET_LIVE_SPORTS: readonly string[] = [
  'counter-strike',
  'dota-2',
  'league-of-legends',
  'esport-valorant',
];

/** Live page uses the esports section, which is also the canonical deep link. */
const LIVE_REFERER = `${SITE_ORIGIN}/en/esports/live`;

const LIVE_HEADERS: Record<string, string> = {
  ...HEADERS,
  referer: LIVE_REFERER,
};

export interface CloudbetLiveEventMetadata {
  lastModified?: string | number;
  eventStatus?: string;
  score?: number[];
  [key: string]: unknown;
}

export interface CloudbetLiveEvent extends CloudbetEvent {
  metadata?: CloudbetLiveEventMetadata;
}

export interface CloudbetLiveCompetition {
  key?: string;
  name?: string;
  events?: CloudbetLiveEvent[];
}

export interface CloudbetLiveSport {
  key?: string;
  name?: string;
  competitions?: CloudbetLiveCompetition[];
}

export interface CloudbetLiveResponse {
  data?: { sports?: CloudbetLiveSport[] };
  sports?: CloudbetLiveSport[];
}

export interface CloudbetLiveFetchOptions {
  /** Injectable fetch for tests / alternate transports. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Restrict the request to a subset of the four supported sports. */
  sports?: readonly string[];
}

/** Build the exact live-events URL the Cloudbet esports page uses. */
export function cloudbetLiveUrl(sports: readonly string[] = CLOUDBET_LIVE_SPORTS): string {
  const params = new URLSearchParams({ live: 'true', locale: 'en' });
  const selected = sports.filter((sport) => SPORT_MARKETS[sport] !== undefined);
  for (const sport of selected) params.append('sports', sport);
  for (const sport of selected) {
    const market = SPORT_MARKETS[sport];
    if (market) params.append('markets', market);
  }
  return `${API}/events?${params.toString()}`;
}

/** `/en/esports/<sport>/<league-without-sport-prefix>/<eventId>`. */
export function cloudbetLiveEventUrl(
  sportKey: string,
  competitionKey: string,
  eventId: number,
): string {
  const prefix = `${sportKey}-`;
  const league = competitionKey.startsWith(prefix)
    ? competitionKey.slice(prefix.length)
    : competitionKey;
  const section = CLOUDBET_LIVE_SPORTS.includes(sportKey) ? 'esports' : 'sports';
  return `${SITE_ORIGIN}/en/${section}/${sportKey}/${league}/${eventId}`;
}

function selectionEnabled(selection: CloudbetSelection): boolean {
  const status = (selection.status ?? '').trim().toUpperCase();
  return status === '' || status.endsWith('ENABLED');
}

/** Cloudbet publishes `lastModified` as an epoch-millisecond string. */
function lastModifiedIso(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value < 1_000_000_000_000 ? value * 1000 : value).toISOString();
  }
  if (typeof value === 'string') {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) {
      return new Date(numeric < 1_000_000_000_000 ? numeric * 1000 : numeric).toISOString();
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

/**
 * One live Cloudbet event -> role-tagged match-winner quotes.
 *
 * Unlike the prematch converter this accepts an event that has already
 * started: `live=true` is the caller's proof that the event is in play.
 * Suspended / interrupted / closed events and disabled selections are dropped.
 */
export function cloudbetLiveEventToQuotes(
  event: CloudbetLiveEvent,
  sportKey: string,
  competition: CloudbetLiveCompetition,
  now: Date,
): RawQuote[] {
  const marketKey = SPORT_MARKETS[sportKey];
  if (!marketKey) return [];
  if (!event.id || !event.home?.name || !event.away?.name) return [];

  const status = (event.status ?? '').trim().toUpperCase();
  if (status !== 'TRADING_LIVE' && status !== 'TRADING') return [];

  const startMs = event.startTime ? Date.parse(event.startTime) : Number.NaN;
  if (!Number.isFinite(startMs)) return [];

  const best = new Map<'home' | 'draw' | 'away', CloudbetSelection>();
  for (const selection of cloudbetMatchSelections(event.markets?.[marketKey])) {
    const outcome = (selection.outcome ?? '').trim().toLowerCase();
    if (outcome !== 'home' && outcome !== 'draw' && outcome !== 'away') continue;
    if (!selectionEnabled(selection)) continue;
    const price = Number(selection.price);
    if (!Number.isFinite(price) || price <= 1 || price >= 10_000) continue;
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
  const externalEventId = `cloudbet_live_${event.id}`;
  const externalMarketId = `${externalEventId}:1x2`;
  const esportsGame = ESPORTS_GAMES[sportKey] ?? null;
  const sport = canonicalSport(sportKey) ?? (esportsGame ? 'esports' : sportKey);
  const eventUrl = competition.key
    ? cloudbetLiveEventUrl(sportKey, competition.key, event.id)
    : LIVE_REFERER;
  const sourceUpdatedAt = lastModifiedIso(event.metadata?.lastModified);
  const observedAt = now.toISOString();
  const eventStatus = event.metadata?.eventStatus ?? null;
  const score = Array.isArray(event.metadata?.score) ? event.metadata.score : null;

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
      ...(sourceUpdatedAt ? { sourceUpdatedAt } : {}),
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
        isLive: true,
        observedAt,
        liveEventStatus: eventStatus,
        liveScore: score,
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

/**
 * Pure payload parser. Exported so the shape can be tested without network and
 * so a caller that already fetched the in-play slice can reuse it.
 */
export function cloudbetLiveQuotesFromPayload(
  payload: CloudbetLiveResponse,
  now: Date,
  sports: readonly string[] = CLOUDBET_LIVE_SPORTS,
): RawQuote[] {
  const root = payload.data ?? payload;
  const allowed = new Set(sports.filter((sport) => SPORT_MARKETS[sport] !== undefined));
  const quotes: RawQuote[] = [];
  const seen = new Set<string>();

  for (const sport of root.sports ?? []) {
    const sportKey = sport.key?.trim().toLowerCase().replace(/_/g, '-');
    if (!sportKey || !allowed.has(sportKey)) continue;
    for (const competition of sport.competitions ?? []) {
      for (const event of competition.events ?? []) {
        for (const quote of cloudbetLiveEventToQuotes(event, sportKey, competition, now)) {
          if (seen.has(quote.externalOutcomeId)) continue;
          seen.add(quote.externalOutcomeId);
          quotes.push(quote);
        }
      }
    }
  }

  return quotes;
}

/**
 * Fetch the live esports slice. Returns [] when Cloudbet simply has no live
 * esports at this moment; network/HTTP failures throw instead of pretending the
 * book is empty.
 */
export async function fetchCloudbetLiveQuotes(
  now: Date,
  opts: CloudbetLiveFetchOptions = {},
): Promise<RawQuote[]> {
  const sports = (opts.sports && opts.sports.length > 0 ? opts.sports : CLOUDBET_LIVE_SPORTS)
    .filter((sport) => SPORT_MARKETS[sport] !== undefined);
  if (sports.length === 0) return [];

  const url = cloudbetLiveUrl(sports);
  const timeoutMs = opts.timeoutMs ?? 20_000;
  let payload: CloudbetLiveResponse;

  if (opts.fetchImpl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await opts.fetchImpl(url, {
        headers: LIVE_HEADERS,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Cloudbet live HTTP ${response.status} ${response.statusText}`);
      }
      payload = (await response.json()) as CloudbetLiveResponse;
    } finally {
      clearTimeout(timer);
    }
  } else {
    payload = await fetchJson<CloudbetLiveResponse>(url, {
      headers: LIVE_HEADERS,
      timeoutMs,
      source: 'cloudbet',
    });
  }

  return cloudbetLiveQuotesFromPayload(payload, now, sports);
}
