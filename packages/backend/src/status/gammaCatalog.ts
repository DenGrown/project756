import type { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { fetchJson } from '../sources/http.js';
import { broadSport } from '../sources/polymarket.js';
import {
  findCanonicalEventByRef,
  upsertCanonicalEvent,
  upsertCanonicalEventRef,
} from './canonicalRegistry.js';
import type { CanonicalEventInput, CanonicalEventKind } from './eventStatus.js';
import { pandascoreMatchIdFromGammaMetadata } from './polymarketRefs.js';

/**
 * Gamma is the canonical catalogue for Polymarket fixtures. The sports
 * WebSocket only carries `gameId`, so Gamma's `gameId` is the join key.
 *
 * Gamma also lists outrights/futures without match fields; those are recorded
 * as non-match events and are never treated as a live match. A schedule is
 * never used as proof of live state.
 */

const GAMMA_BASE = 'https://gamma-api.polymarket.com';
const ESPORTS_TAG_ID = 64;

export interface GammaCatalogTeam {
  name?: string;
  alias?: string;
  ordering?: string;
}

export interface GammaCatalogMarket {
  id?: string;
  slug?: string;
  question?: string;
  sportsMarketType?: string;
  groupItemTitle?: string;
  gameStartTime?: string;
  startDate?: string;
  eventMetadata?: unknown;
}

export interface GammaCatalogEvent {
  id: string;
  slug?: string;
  title?: string;
  startDate?: string;
  gameStartTime?: string;
  gameId?: string | number;
  sport?: {
    sport?: string;
    name?: string;
    ordering?: string;
    tags?: string;
  };
  teams?: GammaCatalogTeam[];
  markets?: GammaCatalogMarket[];
  eventMetadata?: unknown;
}

export interface GammaMappedEvent {
  event: CanonicalEventInput;
  kind: CanonicalEventKind;
  /** Primary Polymarket identity: gameId for fixtures, event id otherwise. */
  externalEventId: string;
  fixture: boolean;
  pandascoreMatchId: string | null;
  /** Gamma market ids for a fixture (market-level refs). */
  marketIds: string[];
}

export interface GammaCatalogSyncResult {
  events: number;
  matches: number;
  outrights: number;
  futures: number;
  refs: number;
  pandascoreRefs: number;
}

function asText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export function normalizeGammaGameId(value: unknown): string | null {
  if (typeof value === 'string') return asText(value);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function teamName(team: GammaCatalogTeam | undefined): string | null {
  return asText(team?.name) ?? asText(team?.alias);
}

function fixtureTeams(event: GammaCatalogEvent): { home: string; away: string } | null {
  const teams = event.teams ?? [];
  if (teams.length !== 2) return null;
  const home = teamName(teams.find((team) => team.ordering === 'home') ?? teams[0]);
  const away = teamName(teams.find((team) => team.ordering === 'away') ?? teams[1]);
  return home && away ? { home, away } : null;
}

const FUTURE_TITLE_PATTERN =
  /\b(?:champion|championship|season|futures?|league winner|tournament winner|to win|winner of|mvp|award|qualif(?:y|ication)|playoffs?|top \d+|relegation|grand final)\b/i;

/**
 * `gameId` + exactly two named teams is the only fixture signal we trust.
 * Everything else is an outright, with season/winner wording recorded as a
 * future. This is descriptive only; neither kind can become live.
 */
export function classifyGammaEventKind(event: GammaCatalogEvent): CanonicalEventKind {
  const gameId = normalizeGammaGameId(event.gameId);
  const teams = fixtureTeams(event);
  if (gameId && teams) return 'match';
  const haystack = `${event.title ?? ''} ${event.slug ?? ''}`;
  return FUTURE_TITLE_PATTERN.test(haystack) ? 'future' : 'outright';
}

/**
 * Convert one Gamma event to a canonical shell + refs. No status is supplied:
 * a fixture remains `scheduled` until a provider says otherwise.
 */
export function mapGammaEvent(event: GammaCatalogEvent): GammaMappedEvent | null {
  const id = asText(event.id);
  if (!id) return null;

  const kind = classifyGammaEventKind(event);
  const fixture = kind === 'match';
  const gameId = normalizeGammaGameId(event.gameId);
  const teams = fixtureTeams(event);
  const externalEventId = fixture && gameId ? gameId : id;
  const title = fixture && teams
    ? `${teams.home} vs ${teams.away}`
    : (asText(event.title) ?? id);
  const sportCode = asText(event.sport?.sport);
  const sport = broadSport(event.sport, event.title ?? '', event.slug ?? '') ??
    (sportCode ? sportCode.toLowerCase() : 'unknown');
  const pandascoreMatchId = pandascoreMatchIdFromGammaMetadata(event.eventMetadata);
  const marketIds = fixture
    ? (event.markets ?? [])
        .map((market) => asText(market.id))
        .filter((marketId): marketId is string => marketId !== null)
    : [];

  return {
    event: {
      id: `polymarket:${externalEventId}`,
      sport,
      kind,
      title,
      league: asText(event.sport?.name),
      scheduledStartAt: asText(event.startDate) ?? asText(event.gameStartTime),
      createdAt: undefined,
      updatedAt: undefined,
    },
    kind,
    externalEventId,
    fixture,
    pandascoreMatchId,
    marketIds,
  };
}

/**
 * Upsert the Gamma catalogue. An existing matcher-created row is reused when
 * Gamma's event id already has a ref, so the sports feed does not create a
 * second canonical fixture for the same book.
 */
export function syncGammaCatalog(
  events: readonly GammaCatalogEvent[],
  db: DatabaseSync = getDb(),
  now: Date = new Date(),
): GammaCatalogSyncResult {
  const result: GammaCatalogSyncResult = {
    events: 0,
    matches: 0,
    outrights: 0,
    futures: 0,
    refs: 0,
    pandascoreRefs: 0,
  };

  for (const gammaEvent of events) {
    const mapped = mapGammaEvent(gammaEvent);
    if (!mapped) continue;

    const byGameId = findCanonicalEventByRef('polymarket', mapped.externalEventId, null, db);
    const byEventId = byGameId
      ? null
      : (mapped.externalEventId !== gammaEvent.id
          ? findCanonicalEventByRef('polymarket', gammaEvent.id, null, db)
          : null);
    const existing = byGameId ?? byEventId;
    const canonicalEventId = existing?.id ?? mapped.event.id;

    upsertCanonicalEvent({ ...mapped.event, id: canonicalEventId }, db, now);
    result.events += 1;
    if (mapped.kind === 'match') result.matches += 1;
    else if (mapped.kind === 'future') result.futures += 1;
    else result.outrights += 1;

    upsertCanonicalEventRef({
      canonicalEventId,
      provider: 'polymarket',
      externalEventId: mapped.externalEventId,
      externalMarketId: null,
    }, db, now);
    result.refs += 1;

    /*
     * A matcher-created row already carries its own market-level refs, keyed by
     * the Gamma event id. Do not duplicate them under the gameId as well.
     */
    for (const marketId of byEventId ? [] : mapped.marketIds) {
      upsertCanonicalEventRef({
        canonicalEventId,
        provider: 'polymarket',
        externalEventId: mapped.externalEventId,
        externalMarketId: marketId,
      }, db, now);
      result.refs += 1;
    }

    if (mapped.pandascoreMatchId) {
      upsertCanonicalEventRef({
        canonicalEventId,
        provider: 'pandascore',
        externalEventId: mapped.pandascoreMatchId,
        externalMarketId: null,
      }, db, now);
      result.refs += 1;
      result.pandascoreRefs += 1;
    }
  }

  return result;
}

export type GammaFetcher = (url: string) => Promise<GammaCatalogEvent[]>;

const defaultFetcher: GammaFetcher = async (url) =>
  fetchJson<GammaCatalogEvent[]>(url, {
    source: 'polymarket',
    // Gamma serves pages above the default limit gzip-only and returns 406
    // without it. Undici decompresses the body before JSON parsing.
    headers: { 'accept-encoding': 'gzip, deflate' },
  });

/** Fetch the open esports catalogue (tag 64) with bounded pagination. */
export async function fetchGammaEsportsCatalog(
  fetcher: GammaFetcher = defaultFetcher,
  maxPages: number = config.eventStatus.gammaCatalog.maxPages,
): Promise<GammaCatalogEvent[]> {
  const byId = new Map<string, GammaCatalogEvent>();
  for (let page = 0; page < Math.max(1, maxPages); page += 1) {
    const batch = await fetcher(
      `${GAMMA_BASE}/events?closed=false&tag_id=${ESPORTS_TAG_ID}` +
        `&order=startDate&ascending=false&limit=100&offset=${page * 100}`,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    let added = 0;
    for (const event of batch) {
      const id = asText(event?.id);
      if (!id || byId.has(id)) continue;
      byId.set(id, event);
      added += 1;
    }
    if (batch.length < 100 || added === 0) break;
    await new Promise((resolve) => setTimeout(resolve, config.http.politenessDelayMs));
  }
  return [...byId.values()];
}

/** Network + mapping entry point used by the pipeline's bounded background sync. */
export async function syncPolymarketGammaCatalog(
  db: DatabaseSync = getDb(),
  now: Date = new Date(),
  fetcher: GammaFetcher = defaultFetcher,
): Promise<GammaCatalogSyncResult & { fetched: number }> {
  const events = await fetchGammaEsportsCatalog(fetcher);
  return { fetched: events.length, ...syncGammaCatalog(events, db, now) };
}
