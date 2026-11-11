import type { RawQuote, SourceHealth } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { canonicalSport } from '../normalization/sports.js';
import { fetchWithProxy } from './http.js';

/**
 * Shuffle — own GraphQL sportsbook at shuffle.com/main-api/graphql/sports.
 *
 * All three calls answer plain HTTP with no cookie or token (verified
 * 24.10.2026), so no browser is used at poll time:
 *
 *   POST GetCompetitionFixtures { slug }             -> fixtures of a league
 *   GET  /sports/<leaguePath>/<fixtureSlug>          -> HTML with the fixture UUID
 *   POST GetSportsMarketInfo { fixtureId, group }    -> 1x2 selections + odds
 *
 * The fixture UUID is not part of the fixtures response; it is embedded in the
 * event page as JSON-LD (`#sports-fixture-<uuid>`), so one HTML read per event
 * is required.
 *
 * Odds are fractional: decimal = 1 + oddsNumerator / oddsDenominator
 * (62/100 -> 1.620). The role comes from the provider id suffix:
 * /1/1 home, /1/2 draw, /1/3 away.
 */

const GRAPHQL = 'https://shuffle.com/main-api/graphql/sports/graphql-sports';
const PAGE = 'https://shuffle.com/en/sports';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const HEADERS: Record<string, string> = {
  'content-type': 'application/json',
  accept: 'application/json',
  origin: 'https://shuffle.com',
  referer: 'https://shuffle.com/en/sports',
  'user-agent': UA,
};

const FIXTURES_QUERY =
  'query GetCompetitionFixtures($slug: String, $id: String, $language: Language) {\n  competitionFixtures(slug: $slug, id: $id, language: $language)\n}';
const MARKET_QUERY =
  'query GetSportsMarketInfo($fixtureId: String!, $language: Language!, $group: SportsMarketGroup!) {\n  sportsMarketInfo(fixtureId: $fixtureId, group: $group, language: $language)\n}';

export interface ShuffleLeague {
  /** Route segment, e.g. "soccer/1-england/17-premier-league". */
  path: string;
  /** Competition slug used by GetCompetitionFixtures. */
  slug: string;
}

/**
 * Shuffle serves fixtures per competition and the UUID via the event page, so a
 * full sweep is expensive. These are the liquid leagues by default; override
 * with SHUFFLE_LEAGUES="soccer/1-england/17-premier-league=17-premier-league,...".
 */
const DEFAULT_LEAGUES: ShuffleLeague[] = [
  { path: 'soccer/1-england/17-premier-league', slug: '17-premier-league' },
  { path: 'baseball/16-usa/109-mlb', slug: '109-mlb' },
];

function configuredLeagues(): ShuffleLeague[] {
  const raw = process.env.SHUFFLE_LEAGUES;
  if (!raw) return DEFAULT_LEAGUES;
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [path, slug] = entry.split('=');
      return { path: (path ?? '').trim(), slug: (slug ?? path ?? '').trim() };
    })
    .filter((league) => league.path && league.slug);
}

export interface ShuffleFixture {
  slug: string;
  name: string;
  competitors?: Array<{ displayName: string; isHome?: boolean }>;
  startTime?: string;
}

export interface ShuffleSelection {
  id: string;
  name: string;
  providerId?: string;
  marketId?: string;
}

export interface ShuffleMarket {
  groupName?: string;
  layout?: { marketDisplayType?: string };
  selectionGroups?: Array<{ selections?: ShuffleSelection[] }>;
}

export interface ShuffleOddsMarket {
  id: string;
  status?: string;
  inPlay?: boolean;
  selections?: Array<{
    id: string;
    oddsNumerator?: string;
    oddsDenominator?: string;
    status?: string;
  }>;
}

/** Role from the Sportradar provider id: /1/1 home, /1/2 draw, /1/3 away. */
export function shuffleRole(selection: ShuffleSelection): 'home' | 'draw' | 'away' | null {
  const match = /\/(?:1)\/([123])$/.exec(selection.providerId ?? '');
  if (match) return match[1] === '1' ? 'home' : match[1] === '2' ? 'draw' : 'away';
  const name = selection.name.trim().toLowerCase();
  if (name === 'draw') return 'draw';
  return null;
}

/** decimal odds from the fractional pair. */
export function shuffleDecimal(numerator: string | number | undefined, denominator: string | number | undefined): number | null {
  const n = Number(numerator);
  const d = Number(denominator);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0 || n < 0) return null;
  const odds = 1 + n / d;
  return Number.isFinite(odds) && odds > 1 ? odds : null;
}

/**
 * Turn one market payload into role-tagged quotes for the full-time 1x2.
 * Pure, so the wire shape is pinned by tests.
 */
export function shuffleMarketToQuotes(
  fixture: ShuffleFixture,
  payload: { display?: ShuffleMarket[]; odds?: ShuffleOddsMarket[] },
  sportName: string,
  leagueName: string,
  now: Date,
  leaguePath = '',
): RawQuote[] {
  if (!fixture.startTime) return [];
  const start = Date.parse(fixture.startTime);
  if (!Number.isFinite(start) || start <= now.getTime()) return [];

  const market = (payload.display ?? []).find(
    (group) => group.groupName?.trim().toLowerCase() === '1x2'
      || group.layout?.marketDisplayType === 'WIN_DRAW_WIN',
  );
  if (!market) return [];
  const selections = market.selectionGroups?.[0]?.selections ?? [];
  const marketId = selections[0]?.marketId;
  if (!marketId) return [];
  const oddsMarket = (payload.odds ?? []).find((entry) => entry.id === marketId);
  if (!oddsMarket || oddsMarket.inPlay === true) return [];
  if (oddsMarket.status && oddsMarket.status !== 'OPEN') return [];

  const priceById = new Map<string, number>();
  for (const selection of oddsMarket.selections ?? []) {
    if (selection.status && selection.status !== 'TRADING') continue;
    const odds = shuffleDecimal(selection.oddsNumerator, selection.oddsDenominator);
    if (odds !== null) priceById.set(selection.id, odds);
  }

  const roles = new Map<'home' | 'draw' | 'away', { selection: ShuffleSelection; odds: number }>();
  for (const selection of selections) {
    const role = shuffleRole(selection);
    if (!role) continue;
    const odds = priceById.get(selection.id);
    if (odds === undefined) continue;
    roles.set(role, { selection, odds });
  }
  if (!roles.has('home') || !roles.has('away')) return [];

  const sport = canonicalSport(sportName);
  if (!sport) return [];

  const declared: Array<'home' | 'draw' | 'away'> = roles.has('draw')
    ? ['home', 'draw', 'away']
    : ['home', 'away'];
  const externalEventId = `shuffle_${fixture.slug}`;
  const externalMarketId = `${externalEventId}:1x2`;
  const title = fixture.name.replace(/\s+vs\s+/i, ' - ');
  const homeName = fixture.competitors?.find((c) => c.isHome)?.displayName ?? null;
  const awayName = fixture.competitors?.find((c) => c.isHome === false)?.displayName ?? null;

  return declared.map((role) => {
    const entry = roles.get(role)!;
    return {
      sourceId: 'shuffle' as const,
      externalEventId,
      externalMarketId,
      externalOutcomeId: `${externalMarketId}:${role}`,
      rawEventTitle: title,
      rawMarketTitle: 'Match Winner (1X2)',
      rawOutcomeLabel: role === 'home' ? 'Home' : role === 'away' ? 'Away' : 'Draw',
      rawValue: entry.odds,
      oddsType: 'decimal' as const,
      side: role === 'away' ? 'no' as const : 'yes' as const,
      currency: 'USD',
      commissionRate: 0,
      priceSide: 'ask' as const,
      marketStatus: 'open' as const,
      eventUrl: leaguePath
        ? `https://shuffle.com/sports/${leaguePath}/${fixture.slug}`
        : PAGE,
      metadata: {
        sport,
        league: leagueName || null,
        startTime: new Date(start).toISOString(),
        outcomes: declared,
        competitorName:
          role === 'draw' ? null : role === 'home' ? homeName : awayName,
        shuffleFixtureId: fixture.slug,
        linkParts: {
          leaguePath,
          fixtureSlug: fixture.slug,
        },
        scraped: true,
      },
    };
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function post<T>(body: unknown): Promise<T> {
  const response = await fetchWithProxy(GRAPHQL, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  }, 'shuffle');
  if (!response.ok) throw new Error(`Shuffle GraphQL HTTP ${response.status}`);
  return (await response.json()) as T;
}

/** Resolve the event's UUID from its JSON-LD block. */
export async function shuffleFixtureId(leaguePath: string, fixtureSlug: string): Promise<string | null> {
  const response = await fetchWithProxy(`${PAGE}/${leaguePath}/${fixtureSlug}`, {
    headers: { 'user-agent': UA, accept: 'text/html' },
    signal: AbortSignal.timeout(30_000),
  }, 'shuffle');
  if (!response.ok) return null;
  const html = await response.text();
  return /sports-fixture-([0-9a-f-]{36})/i.exec(html)?.[1] ?? null;
}

async function mapLimit<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index];
      index += 1;
      if (item !== undefined) await worker(item);
      await sleep(80);
    }
  });
  await Promise.all(runners);
}

export class ShuffleAdapter implements SourceAdapter {
  readonly id = 'shuffle' as const;
  readonly displayName = 'Shuffle';
  readonly kind = 'bookmaker' as const;
  readonly officiallySupported = true;
  readonly accessNote =
    'Public Shuffle GraphQL (/main-api/graphql/sports) plus the event page JSON-LD for the fixture id; no cookie, token or browser at poll time.';
  readonly docsUrl = null;
  readonly baseUrl = 'https://shuffle.com/sports';
  readonly currency = 'USD';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    const leagues = configuredLeagues();
    const quotes: RawQuote[] = [];

    for (const league of leagues) {
      let fixtures: ShuffleFixture[] = [];
      try {
        const data = await post<{ data?: { competitionFixtures?: unknown } }>({
          operationName: 'GetCompetitionFixtures',
          variables: { slug: league.slug, language: 'en' },
          query: FIXTURES_QUERY,
        });
        const raw = data.data?.competitionFixtures;
        fixtures = typeof raw === 'string'
          ? (JSON.parse(raw) as ShuffleFixture[])
          : Array.isArray(raw) ? (raw as ShuffleFixture[]) : [];
      } catch {
        continue; // one league failing must not kill the others
      }

      const upcoming = fixtures.filter((fixture) => {
        const start = fixture.startTime ? Date.parse(fixture.startTime) : Number.NaN;
        return Number.isFinite(start) && start > now.getTime();
      });

      await mapLimit(upcoming, 4, async (fixture) => {
        try {
          const fixtureId = await shuffleFixtureId(league.path, fixture.slug);
          if (!fixtureId) return;
          const data = await post<{ data?: { sportsMarketInfo?: { display?: ShuffleMarket[]; odds?: ShuffleOddsMarket[] } } }>({
            operationName: 'GetSportsMarketInfo',
            variables: { fixtureId, group: 'TOP_MARKETS', language: 'en' },
            query: MARKET_QUERY,
          });
          const info = data.data?.sportsMarketInfo;
          if (!info) return;
          const leagueName = league.slug.replace(/^\d+-/, '').replace(/-/g, ' ');
          // The first path segment is the sport ("soccer", "baseball", "mma", ...).
          const sportSegment = league.path.split('/')[0] ?? '';
          quotes.push(
            ...shuffleMarketToQuotes(fixture, info, sportSegment, leagueName, now, league.path),
          );
        } catch {
          // skip a single fixture
        }
      });
    }

    if (quotes.length === 0) throw new Error('Shuffle: no prematch 1x2 quotes from the configured leagues.');
    return quotes;
  }

  async checkConnection(): Promise<SourceHealth> {
    const started = Date.now();
    try {
      const data = await post<{ data?: { competitionFixtures?: unknown } }>({
        operationName: 'GetCompetitionFixtures',
        variables: { slug: configuredLeagues()[0]?.slug ?? '17-premier-league', language: 'en' },
        query: FIXTURES_QUERY,
      });
      const ok = data.data?.competitionFixtures !== undefined;
      return {
        sourceId: this.id,
        displayName: this.displayName,
        kind: this.kind,
        status: ok ? 'connected' : 'degraded',
        statusReason: ok ? 'Shuffle GraphQL answered.' : 'Shuffle returned no fixtures.',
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
