import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { canonicalSport, isVirtualSport } from '../normalization/sports.js';
import { fetchWithProxy } from './http.js';

/**
 * Gamdom — OneBitTech sportsbook.
 *
 * The sportsbook is a separate Nuxt app at sb.gamdom.onebittech.com inside the
 * casino page, but its data API is plain JSON and needs no cookie, token or
 * browser: the same requests the page makes are enough (verified 23.10.2026).
 *
 *   GET /api/vaix/sports?modo=T&sportType=C      - sports catalogue
 *   GET /api/vaix/sport-leagues?...&sportId=124  - leagues for one sport
 *   GET /api/vaix/upcoming-matches?leagueId=...  - matches WITH markets
 *
 * The line is served per league, so one cycle cannot fetch all ~300 football
 * leagues without hammering them. The adapter keeps a rotating cursor and reads
 * a bounded slice per cycle; over a few cycles the whole book is covered.
 */

const API = 'https://api.gamdom.onebittech.com';
const PROVIDER = 20;
const PAGE = 'https://sb.gamdom.onebittech.com';
const SPORTSBOOK_URL = 'https://gamdom.com/sports';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const HEADERS: Record<string, string> = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  origin: PAGE,
  referer: `${PAGE}/`,
  'user-agent': UA,
};

/** Leagues read per cycle; the cursor rotates through the rest. */
const LEAGUES_PER_CYCLE = Number(process.env.GAMDOM_LEAGUES_PER_CYCLE ?? 60);
/** How far ahead the line is read. */
const START_HOURS = Number(process.env.GAMDOM_START_HOURS ?? 48);
const CONCURRENCY = Number(process.env.GAMDOM_CONCURRENCY ?? 5);
const REQUEST_TIMEOUT_MS = 25_000;
const GAP_MS = Number(process.env.GAMDOM_GAP_MS ?? 120);

export interface GamdomLeague {
  IdTorneo: number;
  Torneo: string;
  Pais?: string;
  CountryCode?: string;
  CantPartidos?: number;
}

export interface GamdomOffer {
  OfertaEvento: string;
  /** 1 = home, 2 = away, null = draw. */
  Localia: number | null;
  Estado: string;
  CotizacionWeb: string | number;
}

export interface GamdomMarket {
  IdModalidad: number;
  Modalidad: string;
  Estado: string;
  Ofertas: GamdomOffer[];
}

export interface GamdomMatch {
  IdPartido: number;
  IdDeporte: number;
  Deporte: string;
  Estado: string;
  /** "2026-10-23 15:45:00", UTC. */
  FechaPlanInicioPartido: string;
  Info?: { Competidores?: Array<{ Nombre?: string }> };
  Modalidades?: GamdomMarket[];
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One JSON request with a timeout and one retry on a transient failure. */
async function getJson<T>(url: string): Promise<T> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetchWithProxy(url, {
        headers: HEADERS,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }, 'gamdom');
      if (response.status === 429 || response.status >= 500) {
        lastError = new Error(`HTTP ${response.status}`);
        await sleep(400);
        continue;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
      return (await response.json()) as T;
    } catch (error) {
      lastError = error;
      if (attempt === 0) await sleep(300);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Gamdom sends the kickoff in its own wall clock, which is UTC-3: Arsenal -
 * Everton reads "2026-10-24 11:00:00" where the books (and the real 15:00 UK
 * slot) are 14:00Z. Verified on three Premier League fixtures (11:00 -> 14:00Z,
 * 13:30 -> 16:30Z, 08:30 -> 11:30Z); the offset is fixed, not a DST artefact.
 */
const UTC_OFFSET_HOURS = Number(process.env.GAMDOM_UTC_OFFSET_HOURS ?? 3);

/** Parse the venue's wall clock into UTC, applying its fixed offset. */
export function gamdomStartTime(value: string): string | null {
  if (!value) return null;
  const normalized = value.includes('T') ? value : value.replace(' ', 'T');
  const withZone = /Z$|[+-]\d\d:?\d\d$/.test(normalized) ? normalized : `${normalized}Z`;
  const naive = Date.parse(withZone);
  if (!Number.isFinite(naive)) return null;
  const explicitZone = /Z$|[+-]\d\d:?\d\d$/.test(normalized);
  const utc = explicitZone ? naive : naive + UTC_OFFSET_HOURS * 3_600_000;
  return new Date(utc).toISOString();
}

/**
 * Which market of a match is the full-match winner, and how its outcomes map
 * to home/draw/away. Handicaps, totals and "both teams to score" are different
 * bets and must never be treated as a moneyline.
 */
export function matchWinnerMarket(match: GamdomMatch): {
  kind: '1x2' | '12';
  market: GamdomMarket;
} | null {
  for (const market of match.Modalidades ?? []) {
    if (market.Estado !== 'A') continue;
    const name = (market.Modalidad ?? '').trim().toLowerCase();
    if (/^1\s*x\s*2$/.test(name) || name === '1x2') return { kind: '1x2', market };
    if (/^(12|winner|match winner|moneyline|to win)$/.test(name)) return { kind: '12', market };
  }
  return null;
}

/** Turn one match into role-tagged quotes for its full-match winner. */
export function matchToQuotes(
  match: GamdomMatch,
  leagueName: string,
  now: Date,
): RawQuote[] {
  const selected = matchWinnerMarket(match);
  if (!selected) return [];
  const sport = canonicalSport(match.Deporte);
  if (!sport || isVirtualSport(match.Deporte)) return [];

  const startTime = gamdomStartTime(match.FechaPlanInicioPartido);
  if (!startTime) return [];
  // Prematch only: a started match is in play and belongs to the live contour.
  if (Date.parse(startTime) <= now.getTime()) return [];

  const roles = new Map<'home' | 'draw' | 'away', GamdomOffer>();
  for (const offer of selected.market.Ofertas ?? []) {
    if (offer.Estado !== 'A') continue;
    const odds = Number(offer.CotizacionWeb);
    if (!Number.isFinite(odds) || odds <= 1) continue;
    const role: 'home' | 'draw' | 'away' | null =
      offer.Localia === 1 ? 'home' : offer.Localia === 2 ? 'away' : /draw/i.test(offer.OfertaEvento) ? 'draw' : null;
    if (!role) continue;
    roles.set(role, offer);
  }
  const hasDraw = selected.kind === '1x2';
  if (!roles.has('home') || !roles.has('away')) return [];
  if (hasDraw && !roles.has('draw')) return [];

  const externalEventId = `gamdom_${match.IdPartido}`;
  const externalMarketId = `${externalEventId}:${selected.kind}`;
  const title = `${roles.get('home')!.OfertaEvento} - ${roles.get('away')!.OfertaEvento}`;
  const declared = hasDraw ? ['home', 'draw', 'away'] : ['home', 'away'];

  const quotes: RawQuote[] = [];
  for (const role of declared as Array<'home' | 'draw' | 'away'>) {
    const offer = roles.get(role);
    if (!offer) continue;
    const odds = Number(offer.CotizacionWeb);
    quotes.push({
      sourceId: 'gamdom',
      externalEventId,
      externalMarketId,
      externalOutcomeId: `${externalMarketId}:${role}`,
      rawEventTitle: title,
      rawMarketTitle: hasDraw ? 'Match Winner (1X2)' : 'Match Winner (12)',
      rawOutcomeLabel: role === 'home' ? 'Home' : role === 'away' ? 'Away' : 'Draw',
      rawValue: odds,
      oddsType: 'decimal',
      side: role === 'away' ? 'no' : 'yes',
      currency: 'USD',
      commissionRate: 0,
      priceSide: 'ask',
      marketStatus: 'open',
      eventUrl: SPORTSBOOK_URL,
      metadata: {
        sport,
        league: leagueName || null,
        startTime,
        outcomes: declared,
        competitorName: role === 'draw' ? null : offer.OfertaEvento,
        gamdomMarketId: selected.market.IdModalidad,
        gamdomMarketTitle: selected.market.Modalidad,
        scraped: true,
      },
    });
  }
  return quotes;
}

/** Run `worker` over `items` with a bounded number of parallel requests. */
async function mapLimit<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index];
      index += 1;
      if (item !== undefined) await worker(item);
      await sleep(GAP_MS);
    }
  });
  await Promise.all(runners);
}

export class GamdomAdapter implements SourceAdapter {
  readonly id = 'gamdom' as const;
  readonly displayName = 'Gamdom';
  readonly kind = 'bookmaker' as const;
  readonly officiallySupported = true;
  readonly accessNote =
    'OneBitTech JSON API used by sb.gamdom.onebittech.com itself; no cookie or token required. The line is served per league, so each cycle reads a rotating slice.';
  readonly docsUrl = null;
  readonly baseUrl = SPORTSBOOK_URL;
  readonly currency = 'USD';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;

  /** rotating start offset into the list of leagues */
  private cursor = 0;

  private async sports(): Promise<number[]> {
    const ids = new Set<number>();
    for (const type of ['C', 'E']) {
      try {
        const list = await getJson<Array<{ IdDeporte?: number }>>(
          `${API}/api/vaix/sports?modo=T&sportType=${type}`,
        );
        for (const sport of list) {
          if (typeof sport.IdDeporte === 'number') ids.add(sport.IdDeporte);
        }
      } catch {
        // Esports may be absent on some deployments; football is enough to proceed.
      }
    }
    return [...ids];
  }

  private async leagues(sportId: number): Promise<GamdomLeague[]> {
    try {
      const list = await getJson<GamdomLeague[]>(
        `${API}/api/vaix/sport-leagues?idProveedor=${PROVIDER}&sportId=${sportId}` +
          `&startInHours=${START_HOURS}&modo=K`,
      );
      return Array.isArray(list) ? list.filter((league) => typeof league.IdTorneo === 'number') : [];
    } catch {
      return [];
    }
  }

  private async matches(leagueId: number): Promise<GamdomMatch[]> {
    const list = await getJson<GamdomMatch[]>(
      `${API}/api/vaix/upcoming-matches?leagueId=${leagueId}&startInHours=${START_HOURS}` +
        `&idProveedor=${PROVIDER}&modo=K`,
    );
    return Array.isArray(list) ? list : [];
  }

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    const sports = await this.sports();
    if (sports.length === 0) throw new Error('Gamdom: the sports catalogue did not answer.');

    const leagues: GamdomLeague[] = [];
    for (const sportId of sports) leagues.push(...(await this.leagues(sportId)));
    if (leagues.length === 0) throw new Error('Gamdom: no leagues were returned.');

    /*
     * Rotate through the book: a fixed 60-league slice would always show the
     * same competitions, so the next cycle starts where this one stopped.
     */
    const total = leagues.length;
    const start = this.cursor % total;
    const ordered = [...leagues.slice(start), ...leagues.slice(0, start)];
    const slice = ordered.slice(0, Math.max(1, LEAGUES_PER_CYCLE));
    this.cursor = (start + slice.length) % total;

    const quotes: RawQuote[] = [];
    await mapLimit(slice, CONCURRENCY, async (league) => {
      let matches: GamdomMatch[];
      try {
        matches = await this.matches(league.IdTorneo);
      } catch {
        return;
      }
      for (const match of matches) {
        quotes.push(...matchToQuotes(match, league.Torneo, now));
      }
    });

    if (quotes.length === 0) throw new Error('Gamdom: no prematch match-winner quotes in this slice.');
    return quotes;
  }

  async checkConnection(): Promise<SourceHealth> {
    const started = Date.now();
    try {
      const sports = await getJson<unknown[]>(`${API}/api/vaix/sports?modo=T&sportType=C`);
      const ok = Array.isArray(sports) && sports.length > 0;
      return {
        sourceId: this.id,
        displayName: this.displayName,
        kind: this.kind,
        status: ok ? 'connected' : 'degraded',
        statusReason: ok ? 'OneBitTech sports API answered.' : 'Sports API returned no sports.',
        officiallyConnected: ok,
        lastFetchAt: new Date().toISOString(),
        lastSuccessAt: ok ? new Date().toISOString() : null,
        latencyMs: Date.now() - started,
        quotesLastRun: 0,
        errorCount: 0,
        lastError: null,
        isDemo: false,
        baseUrl: this.baseUrl,
        docsUrl: this.docsUrl,
      };
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
  }
}
