import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { canonicalSport, isVirtualSport } from '../normalization/sports.js';
import { fetchWithProxy } from './http.js';

/**
 * Olimpbet — Russian bookmaker with a JSON line API that answers plain HTTP
 * (verified 24.10.2026): the page calls /api/v4/0/line/... and needs no cookie
 * or token, so no browser is involved.
 *
 * The "top" line endpoint returns every sport with its top competitions and
 * events, together with all outcomes. That is a 14 MB payload; one request per
 * cycle covers the liquid part of the book, which is the part other venues
 * overlap with.
 *
 * Odds arrive in `outcomes[].probability` as decimal strings. The full-time
 * result is `tableType: "RESULT"` with short names П1 / Х / П2; handicaps,
 * totals and player props share the same array and must never become a
 * moneyline.
 */

const API = 'https://www.olimp.bet';
const LINE_URL =
  `${API}/api/v4/0/line/top/sports-with-competitions-with-events?vids%5B%5D=`;
const PAGE_URL = `${API}/line`;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const HEADERS: Record<string, string> = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  origin: API,
  referer: `${API}/`,
  'user-agent': UA,
};

export interface OlimpOutcome {
  id: string;
  tableType?: string;
  groupName?: string;
  probability?: string | number;
  unprocessedName?: string;
  shortName?: string;
  marketId?: number | string;
}

export interface OlimpEvent {
  id: string;
  sportId: string;
  competitionId: string;
  competitionName?: string;
  /** Unix seconds. */
  startDateTime?: number;
  names?: Record<string, string>;
  name?: string;
  team1Name?: string;
  team2Name?: string;
  state?: string;
  outcomes?: OlimpOutcome[];
}

export interface OlimpSportItem {
  payload?: {
    sport?: { id: string; names?: Record<string, string>; name?: string };
    competitionsWithEvents?: Array<{
      id: string;
      competition?: { id?: string; name?: string; names?: Record<string, string> };
      events?: OlimpEvent[];
    }>;
  };
}

const RESULT_SHORT = new Map<string, 'home' | 'draw' | 'away'>([
  ['п1', 'home'],
  ['1', 'home'],
  ['х', 'draw'],
  ['x', 'draw'],
  ['п2', 'away'],
  ['2', 'away'],
]);

/**
 * Olimpbet publishes team-statistics markets as their own "events" with the
 * same clubs and kickoff: "Yellow Cards Arsenal - Yellow Cards Everton",
 * "Corners ...", "Arsenal (throw-ins) - Everton (throw-ins)". They are not the
 * match, and mixing their 1X2 with the real one produced +163% "arbs".
 */
const STAT_TITLE = /\((?:corners?|fouls?|throw-?ins?|shots?|shots on target|offsides?|cards?|yellow|red|saves?|goals?|post|crossbar|possession)\)|^(?:yellow cards?|corners?|fouls?|throw-?ins?|shots?|offsides?|cards?|saves?)\b/i;

export function isStatisticsEvent(event: OlimpEvent, competitionName: string): boolean {
  if (/statistic|статистик/i.test(competitionName)) return true;
  const title = englishTitle(event);
  return STAT_TITLE.test(title);
}

/** The event's English title, falling back to the localised one. */
function englishTitle(event: OlimpEvent): string {
  return (event.names?.['2'] ?? event.name ?? '').trim();
}

function splitTitle(event: OlimpEvent): [string, string] | null {
  const title = englishTitle(event);
  const parts = title.split(/\s+-\s+/);
  if (parts.length === 2 && parts[0] && parts[1]) return [parts[0].trim(), parts[1].trim()];
  if (event.team1Name && event.team2Name) return [event.team1Name, event.team2Name];
  return null;
}

/**
 * Full-time 1X2 outcomes of one event, mapped to roles. Only the RESULT table
 * and the П1/Х/П2 short names are accepted: a handicap also has two team
 * names, but it is a different bet.
 */
export function resultOutcomes(event: OlimpEvent, teams: [string, string]): Partial<Record<'home' | 'draw' | 'away', OlimpOutcome>> {
  const out: Partial<Record<'home' | 'draw' | 'away', OlimpOutcome>> = {};
  for (const outcome of event.outcomes ?? []) {
    if (outcome.tableType !== 'RESULT') continue;
    const odds = Number(outcome.probability);
    if (!Number.isFinite(odds) || odds <= 1) continue;
    const short = (outcome.shortName ?? '').trim().toLowerCase();
    let role = RESULT_SHORT.get(short) ?? null;
    if (!role && outcome.unprocessedName) {
      const name = outcome.unprocessedName.trim().toLowerCase();
      if (name === teams[0].toLowerCase()) role = 'home';
      else if (name === teams[1].toLowerCase()) role = 'away';
    }
    if (!role) continue;
    out[role] = outcome;
  }
  return out;
}

/** Turn one Olimpbet event into role-tagged full-time-result quotes. */
export function eventToQuotes(
  event: OlimpEvent,
  sportName: string,
  competitionName: string,
  now: Date,
): RawQuote[] {
  if (event.state && event.state !== 'OPEN') return [];
  if (!event.startDateTime) return [];
  if (isStatisticsEvent(event, competitionName)) return [];
  const startTime = new Date(event.startDateTime * 1000).toISOString();
  if (Date.parse(startTime) <= now.getTime()) return [];

  const sport = canonicalSport(sportName);
  if (!sport || isVirtualSport(sportName)) return [];

  const teams = splitTitle(event);
  if (!teams) return [];

  const outcomes = resultOutcomes(event, teams);
  if (!outcomes.home || !outcomes.away) return [];

  const declared: Array<'home' | 'draw' | 'away'> = outcomes.draw
    ? ['home', 'draw', 'away']
    : ['home', 'away'];
  const externalEventId = `olimpbet_${event.id}`;
  const externalMarketId = `${externalEventId}:1x2`;
  const title = `${teams[0]} - ${teams[1]}`;
  const quotes: RawQuote[] = [];

  for (const role of declared) {
    const outcome = outcomes[role];
    if (!outcome) continue;
    quotes.push({
      sourceId: 'olimpbet',
      externalEventId,
      externalMarketId,
      externalOutcomeId: `${externalMarketId}:${role}`,
      rawEventTitle: title,
      rawMarketTitle: 'Match Winner (1X2)',
      rawOutcomeLabel: role === 'home' ? 'Home' : role === 'away' ? 'Away' : 'Draw',
      rawValue: Number(outcome.probability),
      oddsType: 'decimal',
      side: role === 'away' ? 'no' : 'yes',
      currency: 'RUB',
      commissionRate: 0,
      priceSide: 'ask',
      marketStatus: 'open',
      eventUrl: PAGE_URL,
      metadata: {
        sport,
        league: competitionName || null,
        startTime,
        outcomes: declared,
        competitorName: role === 'draw' ? null : role === 'home' ? teams[0] : teams[1],
        olimpEventId: event.id,
        scraped: true,
      },
    });
  }
  return quotes;
}

export class OlimpbetAdapter implements SourceAdapter {
  readonly id = 'olimpbet' as const;
  readonly displayName = 'Olimpbet';
  readonly kind = 'bookmaker' as const;
  readonly officiallySupported = true;
  readonly accessNote =
    'Public Olimpbet line JSON (/api/v4/0/line/...); the same request the page makes, no cookie, token or browser required.';
  readonly docsUrl = null;
  readonly baseUrl = PAGE_URL;
  /** Olimpbet quotes in roubles; the engine compares prices, not currencies. */
  readonly currency = 'RUB';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    const response = await fetchWithProxy(LINE_URL, {
      headers: HEADERS,
      signal: AbortSignal.timeout(90_000),
    }, 'olimpbet');
    if (!response.ok) throw new Error(`Olimpbet: HTTP ${response.status}`);
    const payload = (await response.json()) as OlimpSportItem[];
    if (!Array.isArray(payload) || payload.length === 0) {
      throw new Error('Olimpbet: the line payload was empty.');
    }

    const quotes: RawQuote[] = [];
    for (const item of payload) {
      const sport = item.payload?.sport;
      if (!sport) continue;
      const sportName = sport.names?.['2'] ?? sport.name ?? '';
      for (const competition of item.payload?.competitionsWithEvents ?? []) {
        const name = competition.competition?.names?.['2'] ?? competition.competition?.name ?? '';
        for (const event of competition.events ?? []) {
          quotes.push(...eventToQuotes(event, sportName, name, now));
        }
      }
    }
    if (quotes.length === 0) throw new Error('Olimpbet: no prematch 1X2 quotes in the payload.');
    return quotes;
  }

  async checkConnection(): Promise<SourceHealth> {
    const started = Date.now();
    const response = await fetchWithProxy(LINE_URL, {
      headers: HEADERS,
      signal: AbortSignal.timeout(60_000),
    }, 'olimpbet');
    return {
      sourceId: this.id,
      displayName: this.displayName,
      kind: this.kind,
      status: response.ok ? 'connected' : 'degraded',
      statusReason: response.ok ? 'Olimpbet line API answered.' : `Olimpbet HTTP ${response.status}`,
      officiallyConnected: response.ok,
      lastFetchAt: new Date().toISOString(),
      lastSuccessAt: response.ok ? new Date().toISOString() : null,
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
