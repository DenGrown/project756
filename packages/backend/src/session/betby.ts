/**
 * BetBy sports engine parsing.
 *
 * All five sportsbook brands (Riobet, Duel, Roobet, Gamdom, BC.Game) are
 * white-labels of the same engine. The engine delivers its whole prematch book
 * as plain JSON that the PAGE loads itself; we read that payload rather than
 * guessing at rendered DOM.
 *
 * Two payloads matter:
 *
 *   descriptions  GET /api/v3/descriptions/brand/<brand>/markets/<lang>
 *     { "<marketId>": { id, name, market_type, specifiers?,
 *                       variants: { "": [ { outcomes: [ {id, name} ] } ] } } }
 *
 *   prematch      GET /api/v4/prematch/brand/<brand>/<lang>/<version>
 *     { events: { "<eventId>": {
 *         desc: { scheduled, sport, category, tournament,
 *                 competitors: [ {id, name}, {id, name} ] },
 *         markets: { "<marketId>": { "<specifier>": { "<outcomeId>": { k } } } },
 *         state } } }
 *
 * Outcome names are templates: "{$competitor1}", "{$competitor2}", and the
 * remaining outcome of a three-way Result market is the draw. That lets us map
 * outcomes to home/draw/away for any sport without hard-coding outcome ids.
 *
 * Everything here is pure so it is covered by unit tests without a browser.
 */
import type { MarketType, RawQuote, SourceId } from '../domain/types.js';
import { canonicalSport, isVirtualSport } from '../normalization/sports.js';

export interface BetbyOutcomeDesc {
  id: string;
  name: string;
}

export interface BetbyMarketDesc {
  id: string;
  name: string;
  marketType: string;
  specifiers: string[];
  outcomes: BetbyOutcomeDesc[];
}

export interface BetbyEvent {
  id: string;
  sportId: string;
  sportSlug: string | null;
  /** Venue slug from the event description, used for deep links. */
  slug: string | null;
  competitors: string[];
  /** Unix seconds as reported by the engine. */
  scheduled: number | null;
  categoryId: string | null;
  /**
   * Route segments for the deep link. The sportsbook addresses an event as
   * `/<sport>/<category>/<tournament>/<event-slug>-<event-id>`; the category is
   * the country for national leagues and the game for esports.
   */
  categorySlug: string | null;
  tournamentId: string | null;
  tournamentSlug: string | null;
  /**
   * Tournament name from the payload's `tournaments` map. It carries the
   * wording that tells a single game from a series: BetBy puts a whole series
   * into its own tournament called "... Series Results (Best of 7 games)".
   */
  tournamentName: string | null;
  /** marketId -> specifier -> outcomeId -> decimal odds. */
  markets: Record<string, Record<string, Record<string, number>>>;
}

export type BetbyRole = 'home' | 'draw' | 'away';

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

/** Market ids the engine uses for the match-winner ("Result") market. */
const RESULT_MARKET_IDS = ['1', '219', '186'];

export function parseDescriptions(raw: unknown): Map<string, BetbyMarketDesc> {
  const out = new Map<string, BetbyMarketDesc>();
  const root = asRecord(raw);
  if (!root) return out;

  for (const [key, value] of Object.entries(root)) {
    const m = asRecord(value);
    if (!m) continue;

    const variants = asRecord(m.variants);
    const emptyVariant = variants?.[''];
    const firstVariant = Array.isArray(emptyVariant) ? asRecord(emptyVariant[0]) : null;
    const outcomesRaw = firstVariant?.outcomes;
    const outcomes: BetbyOutcomeDesc[] = [];
    if (Array.isArray(outcomesRaw)) {
      for (const o of outcomesRaw) {
        const oc = asRecord(o);
        if (!oc) continue;
        const id = str(oc.id);
        if (id === null) continue;
        outcomes.push({ id, name: typeof oc.name === 'string' ? oc.name : '' });
      }
    }

    out.set(key, {
      id: str(m.id) ?? key,
      name: typeof m.name === 'string' ? m.name : '',
      marketType: typeof m.market_type === 'string' ? m.market_type : '',
      specifiers: Array.isArray(m.specifiers)
        ? m.specifiers.filter((s): s is string => typeof s === 'string')
        : [],
      outcomes,
    });
  }

  return out;
}

function parseMarketBook(raw: unknown): Record<string, Record<string, Record<string, number>>> {
  const book: Record<string, Record<string, Record<string, number>>> = {};
  const markets = asRecord(raw);
  if (!markets) return book;

  for (const [marketId, specMapRaw] of Object.entries(markets)) {
    const specMap = asRecord(specMapRaw);
    if (!specMap) continue;
    const parsedSpecs: Record<string, Record<string, number>> = {};
    for (const [spec, outcomesRaw] of Object.entries(specMap)) {
      const outcomes = asRecord(outcomesRaw);
      if (!outcomes) continue;
      const parsedOutcomes: Record<string, number> = {};
      for (const [outcomeId, cellRaw] of Object.entries(outcomes)) {
        const cell = asRecord(cellRaw);
        const k = cell ? str(cell.k) : null;
        if (k === null) continue;
        const price = Number(k);
        if (Number.isFinite(price) && price > 1 && price < 10_000) parsedOutcomes[outcomeId] = price;
      }
      if (Object.keys(parsedOutcomes).length > 0) parsedSpecs[spec] = parsedOutcomes;
    }
    if (Object.keys(parsedSpecs).length > 0) book[marketId] = parsedSpecs;
  }
  return book;
}

export function parsePrematchChunk(raw: unknown): BetbyEvent[] {
  const root = asRecord(raw);
  const events = root ? asRecord(root.events) : null;
  if (!events) return [];

  // tournament id -> name; the only place a series market says so.
  const tournamentNames = new Map<string, string>();
  // tournament/category id -> route slug, for the deep link to the event page.
  const tournamentSlugs = new Map<string, string>();
  const categorySlugs = new Map<string, string>();
  const tournaments = root ? asRecord(root.tournaments) : null;
  if (tournaments) {
    for (const [id, value] of Object.entries(tournaments)) {
      const t = asRecord(value);
      if (t && typeof t.name === 'string' && t.name.trim() !== '') tournamentNames.set(id, t.name);
      if (t && typeof t.slug === 'string' && t.slug.trim() !== '') tournamentSlugs.set(id, t.slug);
    }
  }
  const categories = root ? asRecord(root.categories) : null;
  if (categories) {
    for (const [id, value] of Object.entries(categories)) {
      const c = asRecord(value);
      if (c && typeof c.slug === 'string' && c.slug.trim() !== '') categorySlugs.set(id, c.slug);
    }
  }

  const out: BetbyEvent[] = [];
  for (const [id, eventRaw] of Object.entries(events)) {
    const e = asRecord(eventRaw);
    if (!e) continue;
    const desc = asRecord(e.desc) ?? {};

    const competitors: string[] = [];
    if (Array.isArray(desc.competitors)) {
      for (const c of desc.competitors) {
        const comp = asRecord(c);
        const name = comp && typeof comp.name === 'string' ? comp.name : null;
        if (name) competitors.push(name);
      }
    }

    const scheduled = typeof desc.scheduled === 'number' ? desc.scheduled : null;
    const tournamentId = str(desc.tournament);
    out.push({
      id,
      sportId: str(desc.sport) ?? '',
      sportSlug: null,
      slug: typeof desc.slug === 'string' ? desc.slug : null,
      competitors,
      scheduled,
      categoryId: str(desc.category),
      categorySlug: desc.category !== undefined ? categorySlugs.get(String(desc.category)) ?? null : null,
      tournamentId,
      tournamentName: tournamentId ? tournamentNames.get(tournamentId) ?? null : null,
      tournamentSlug: tournamentId ? tournamentSlugs.get(tournamentId) ?? null : null,
      markets: parseMarketBook(e.markets),
    });
  }
  return out;
}

/** Merge several version chunks, combining markets published across them. */
export function parsePrematch(chunks: unknown[]): BetbyEvent[] {
  const merged = new Map<string, BetbyEvent>();
  for (const chunk of chunks) {
    for (const event of parsePrematchChunk(chunk)) {
      const existing = merged.get(event.id);
      if (!existing) {
        merged.set(event.id, event);
        continue;
      }
      if (existing.competitors.length === 0 && event.competitors.length > 0) {
        existing.competitors = event.competitors;
      }
      if (!existing.slug && event.slug) existing.slug = event.slug;
      if (!existing.tournamentName && event.tournamentName) existing.tournamentName = event.tournamentName;
      if (!existing.tournamentSlug && event.tournamentSlug) existing.tournamentSlug = event.tournamentSlug;
      if (!existing.categorySlug && event.categorySlug) existing.categorySlug = event.categorySlug;
      for (const [marketId, specs] of Object.entries(event.markets)) {
        existing.markets[marketId] = { ...existing.markets[marketId], ...specs };
      }
    }
  }
  return [...merged.values()];
}

/** Home = competitor1, away = competitor2, draw = the third Result outcome. */
function classifyOutcomes(desc: BetbyMarketDesc): {
  home: BetbyOutcomeDesc | null;
  away: BetbyOutcomeDesc | null;
  draw: BetbyOutcomeDesc | null;
} {
  const home = desc.outcomes.find((o) => /\{\$competitor1\}/i.test(o.name)) ?? null;
  const away = desc.outcomes.find((o) => /\{\$competitor2\}/i.test(o.name)) ?? null;
  const others = desc.outcomes.filter((o) => o !== home && o !== away);
  return { home, away, draw: others.length === 1 ? others[0]! : null };
}

export interface BetbyLeg {
  outcomeId: string;
  label: string;
  odds: number;
}

export interface MatchWinnerSelection {
  marketId: string;
  marketType: MarketType;
  declaredOutcomes: BetbyRole[];
  legs: Partial<Record<BetbyRole, BetbyLeg>>;
  title: string;
}

/**
 * Pick the match-winner market for an event and map its outcomes to roles.
 * Only the base specifier ("") is used: handicaps and totals are different
 * markets and must never be compared as a moneyline.
 */
export function selectMatchWinner(
  event: BetbyEvent,
  descriptions: Map<string, BetbyMarketDesc>,
): MatchWinnerSelection | null {
  if (event.competitors.length < 2) return null;

  const candidates = [
    ...RESULT_MARKET_IDS.filter((id) => descriptions.has(id)),
    ...[...descriptions.keys()].filter(
      (id) => !RESULT_MARKET_IDS.includes(id) && descriptions.get(id)?.marketType === 'Result',
    ),
  ];

  for (const marketId of candidates) {
    const desc = descriptions.get(marketId);
    if (!desc) continue;
    const book = event.markets[marketId];
    const outcomes = book?.[''];
    if (!outcomes) continue;

    const { home, away, draw } = classifyOutcomes(desc);
    if (!home || !away) continue;

    const legs: Partial<Record<BetbyRole, BetbyLeg>> = {};
    const homeOdds = outcomes[home.id];
    const awayOdds = outcomes[away.id];
    if (homeOdds !== undefined) legs.home = { outcomeId: home.id, label: 'Home', odds: homeOdds };
    if (awayOdds !== undefined) legs.away = { outcomeId: away.id, label: 'Away', odds: awayOdds };
    if (draw) {
      const drawOdds = outcomes[draw.id];
      if (drawOdds !== undefined) legs.draw = { outcomeId: draw.id, label: 'Draw', odds: drawOdds };
    }
    if (legs.home === undefined || legs.away === undefined) continue;

    const declaredOutcomes: BetbyRole[] = draw ? ['home', 'draw', 'away'] : ['home', 'away'];
    return {
      marketId,
      marketType: draw ? 'match_winner' : 'match_winner_no_draw',
      declaredOutcomes,
      legs,
      title: desc.name,
    };
  }

  return null;
}

export interface MapWinnerSelection {
  marketId: string;
  mapNumber: number;
  declaredOutcomes: BetbyRole[];
  legs: Partial<Record<BetbyRole, BetbyLeg>>;
  title: string;
}

/**
 * Per-map winners: BetBy market "{!mapnr} map - winner" with a `mapnr=N`
 * specifier for every map in the series. Each map is its own market, so each
 * selection carries its map number and can only meet the same map number on
 * another venue.
 *
 * The market is found by its definition ("map - winner" with a mapnr
 * specifier), not by a hard-coded id: the id is the same across the brands
 * today, but the definition is what makes it the right market.
 */
export function selectMapWinners(
  event: BetbyEvent,
  descriptions: Map<string, BetbyMarketDesc>,
): MapWinnerSelection[] {
  if (event.competitors.length < 2) return [];
  const out: MapWinnerSelection[] = [];
  for (const [marketId, desc] of descriptions) {
    if (desc.marketType !== 'Result') continue;
    if (!/\{!mapnr\}/i.test(desc.name) || !/\bwinner\b/i.test(desc.name)) continue;
    const specMap = event.markets[marketId];
    if (!specMap) continue;
    const { home, away, draw } = classifyOutcomes(desc);
    if (!home || !away || draw) continue;
    for (const [specifier, outcomes] of Object.entries(specMap)) {
      const mapNumber = Number(/(?:^|\|)mapnr=(\d+)/i.exec(specifier)?.[1] ?? Number.NaN);
      if (!Number.isFinite(mapNumber) || mapNumber < 1) continue;
      const legs: Partial<Record<BetbyRole, BetbyLeg>> = {};
      const homeOdds = outcomes[home.id];
      const awayOdds = outcomes[away.id];
      if (homeOdds !== undefined) legs.home = { outcomeId: home.id, label: 'Home', odds: homeOdds };
      if (awayOdds !== undefined) legs.away = { outcomeId: away.id, label: 'Away', odds: awayOdds };
      if (legs.home === undefined || legs.away === undefined) continue;
      out.push({
        marketId,
        mapNumber,
        declaredOutcomes: ['home', 'away'],
        legs,
        title: `Map ${mapNumber} Winner`,
      });
    }
  }
  return out;
}

export interface BetbyQuoteContext {
  sourceId: SourceId;
  currency: string;
  commissionRate: number;
  /** sportId -> slug, so weights can bucket esports vs football. */
  sportSlugs?: Record<string, string>;
  /** Live (in-play) capture: distinct event ids and metadata. */
  isLive?: boolean;
}

/** BetBy sportsbook roots for the white-label brands we collect. */
const BETBY_SPORTSBOOK_URLS: Partial<Record<SourceId, string>> = {
  bcgame: 'https://bc.game/sports',
  roobet: 'https://roobet.com/en/sports',
  duel: 'https://duel.com/sports',
  riobet: 'https://riobet.com/en/sport',
  gamdom: 'https://gamdom.com/sports',
  '500casino': 'https://500.casino/sports',
};

/**
 * How each brand's router takes a deep link, verified per brand on the live
 * site - they are NOT interchangeable:
 *
 *   path    - the route is the path itself: bc.game/sports/ice-hockey/...
 *   bt-path - the route travels in `?bt-path=` with LITERAL slashes:
 *             duel.com/sports?bt-path=/counter-strike/counter-strike-2/...
 *
 * Reported from the live links: on Duel the plain path does not open the event
 * and the percent-encoded `bt-path` does not either; on Riobet only the
 * `bt-path` form reaches the event; on BC.Game the plain path does. Encoding is
 * the trap: `%2F` breaks the router, so the query form is built with raw
 * slashes.
 *
 * Roobet could not be verified either way - its sportsbook does not answer from
 * the test machine (IP/timeout, not the URL shape) - so it keeps the form its
 * own known section routes use.
 */
const BETBY_LINK_STYLE: Partial<Record<SourceId, 'path' | 'bt-path'>> = {
  bcgame: 'path',
  roobet: 'path',
  riobet: 'bt-path',
  duel: 'bt-path',
  gamdom: 'path',
  '500casino': 'path',
};

/**
 * Build a clickable deep link to the event's sportsbook page.
 *
 * The route is `/<sport>/<category>/<tournament>/<event-slug>-<event-id>`, e.g.
 * https://bc.game/sports/ice-hockey/switzerland/national-league/zsc-lions-zurich-hc-davos-2723332156599439385
 * Some brands read it from the path, others only from the `?bt-path=` query
 * parameter with literal slashes - see BETBY_LINK_STYLE. A capture that lost a
 * route segment returns the sportsbook root rather than a half-guessed URL:
 * a link that opens the wrong page is worse than a link that opens the book.
 */
export function buildBetbyEventUrl(
  sourceId: SourceId,
  sportSlug: string,
  event: BetbyEvent,
): string {
  const base = BETBY_SPORTSBOOK_URLS[sourceId] ?? 'https://bc.game/sports';
  const slug = event.slug?.trim();
  const sport = sportSlug.trim();
  if (!slug || !sport) return base;
  const category = event.categorySlug?.trim();
  const tournament = event.tournamentSlug?.trim();
  if (!category || !tournament) return base;
  const route = `/${sport}/${category}/${tournament}/${slug}-${event.id}`;
  return (BETBY_LINK_STYLE[sourceId] ?? 'path') === 'bt-path'
    ? `${base}?bt-path=${route}`
    : `${base}${route}`;
}

/** Turn parsed events into raw quotes, one per available match-winner outcome. */
export function eventsToQuotes(
  events: BetbyEvent[],
  descriptions: Map<string, BetbyMarketDesc>,
  ctx: BetbyQuoteContext,
): RawQuote[] {
  const out: RawQuote[] = [];
  const isLive = ctx.isLive === true;

  for (const event of events) {
    if (event.competitors.length < 2) continue;

    // A live event with the same engine id as a prematch event must not collide:
    // the suffix keeps the two quote families entirely separate downstream.
    const eventId = isLive
      ? `betby_${ctx.sourceId}_live_${event.id}`
      : `betby_${ctx.sourceId}_${event.id}`;
    const title = `${event.competitors[0]} - ${event.competitors[1]}`;
    const startTime = event.scheduled !== null ? new Date(event.scheduled * 1000).toISOString() : null;
    const sportSlug = ctx.sportSlugs?.[event.sportId] ?? event.sportSlug;
    if (isVirtualSport(sportSlug)) continue;
    const sport = canonicalSport(sportSlug) ?? sportSlug ?? event.sportId ?? 'unknown';
    const eventUrl = buildBetbyEventUrl(ctx.sourceId, sportSlug ?? '', event);

    const metadataBase = {
      sport,
      /*
       * The tournament NAME, not just its numeric id. "MLB Series Results
       * (Best of 7 games)" is how BetBy marks a series market, and without
       * the name the engine could not tell it from a single game.
       */
      league: event.tournamentName ?? event.tournamentId,
      tournamentId: event.tournamentId,
      startTime,
      // Prematch metadata stays byte-identical: the live flag is only added
      // for in-play captures.
      ...(isLive ? { isLive: true } : {}),
      scraped: true,
    };

    const selection = selectMatchWinner(event, descriptions);
    if (selection) {
      const marketId = `${eventId}:mw`;
      for (const role of ['home', 'draw', 'away'] as BetbyRole[]) {
        const leg = selection.legs[role];
        if (!leg) continue;
        out.push({
          sourceId: ctx.sourceId,
          externalEventId: eventId,
          externalMarketId: marketId,
          externalOutcomeId: `${marketId}:${role}`,
          rawEventTitle: title,
          // Localized BetBy descriptions are retained separately in metadata;
          // the normalizer requires a stable market title across languages.
          rawMarketTitle: selection.marketType === 'match_winner' ? 'Match Winner (1X2)' : 'Match Winner (12)',
          rawOutcomeLabel: leg.label,
          rawValue: leg.odds,
          oddsType: 'decimal',
          side: role === 'away' ? 'no' : 'yes',
          currency: ctx.currency,
          commissionRate: ctx.commissionRate,
          priceSide: 'ask',
          marketStatus: 'open',
          eventUrl,
          metadata: {
            ...metadataBase,
            outcomes: selection.declaredOutcomes,
            betbyMarketId: selection.marketId,
            betbyMarketTitle: selection.title,
            // The real team behind this role; lets the engine catch venues that
            // order home/away differently.
            competitorName:
              role === 'home' ? event.competitors[0]
                : role === 'away' ? event.competitors[1]
                  : null,
          },
        });
      }
    }

    /*
     * Per-map winners ("Map 4 Winner") are separate markets on the same event
     * and are published even when the full-match moneyline is missing. The map
     * number travels with the quote so the engine can only pair map N with map
     * N, never with the match winner or another map.
     */
    for (const map of selectMapWinners(event, descriptions)) {
      const mapMarketId = `${eventId}:map:${map.mapNumber}`;
      for (const role of ['home', 'away'] as BetbyRole[]) {
        const leg = map.legs[role];
        if (!leg) continue;
        out.push({
          sourceId: ctx.sourceId,
          externalEventId: eventId,
          externalMarketId: mapMarketId,
          externalOutcomeId: `${mapMarketId}:${role}`,
          rawEventTitle: title,
          rawMarketTitle: map.title,
          rawOutcomeLabel: leg.label,
          rawValue: leg.odds,
          oddsType: 'decimal',
          side: role === 'away' ? 'no' : 'yes',
          currency: ctx.currency,
          commissionRate: ctx.commissionRate,
          priceSide: 'ask',
          marketStatus: 'open',
          eventUrl,
          metadata: {
            ...metadataBase,
            outcomes: map.declaredOutcomes,
            betbyMarketId: map.marketId,
            betbyMarketTitle: map.title,
            mapMarket: true,
            mapNumber: map.mapNumber,
            competitorName: role === 'home' ? event.competitors[0] : event.competitors[1],
          },
        });
      }
    }
  }

  return out;
}
