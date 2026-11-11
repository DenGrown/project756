import { randomBytes } from 'node:crypto';
import type { RawQuote, SourceHealth, SourceId } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { inferEsportsGame } from '../normalization/sports.js';
import { fetchWithProxy } from './http.js';

/**
 * Zenitbet — same-origin JSON line, no browser required.
 *
 * Verified live on 08.11.2026 against https://zenitbet.com:
 *
 *   GET /ajax/line/printer/react?sport=7&lang_id=1&timezone=1&tournaments_mode=1
 *       158 cyber events (sport 7), 79 future head-to-head fixtures, 158 winner
 *       quotes at the first capture (156/78/156 a few minutes later). The
 *       `f_l[].oddKey` carries "<eventId>|4" (home) and "<eventId>|6" (away);
 *       the draw, when present, is "|5".
 *
 *   GET /ajax/line/left_menu/get?lang_id=1&sort_mode=2&tournaments_mode=1
 *       ~2.1 MB sport/league catalogue. It names sport 7 "Киберспорт" and is
 *       cached here because it changes slowly.
 *
 *   GET /ajax/line/ross/data?gid=<eventId>&lang_id=1
 *       per-event market tree (the site's own event page request). Not needed
 *       for the main winner; the printer packet already contains it.
 *
 * Access quirk: the site accepts an arbitrary 32-hex visitor id, but it must be
 * sent BOTH as the `imprintHash` request header and as `imprint` cookie. A
 * header alone returns HTTP 500/400. No login, token or PHPSESSID is needed.
 *
 * Live is also REST, despite the site owning a WSS endpoint:
 *
 *   GET /ajax/live/printer/react/<epoch-seconds>?sport=556&all=1&...
 *       9 live cyber events / 18 main-winner quotes at the first capture,
 *       6 events / 12 quotes at the re-check. Live cyber sport id is 556
 *       (prematch is 7); the packet uses the same f_l "|4"/"|6" oddKeys and
 *       `st: 0` for open prices.
 *
 * The WSS transport is therefore not needed for a polling collector. The REST
 * snapshot is authoritative and much simpler to maintain.
 */

const BASE = 'https://zenitbet.com';
const LINE_URL = `${BASE}/line`;
const LIVE_URL = `${BASE}/live`;
const PAGE_URL = `${BASE}/line`;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/** The domain model does not know Zenit yet; registry wiring is a shared-file change. */
const SOURCE_ID = 'zenit' as unknown as SourceId;
const LINE_SPORT_FALLBACK = 7;
const LIVE_SPORT_FALLBACK = 556;

const DEFAULT_DISCOVERY_TTL_MS = 6 * 60 * 60_000;
const FAILED_DISCOVERY_TTL_MS = 5 * 60_000;

/** `imprintHash`/`imprint` pair. Both values must match; the server only checks that. */
const IMPRINT =
  (process.env.ZENIT_IMPRINT_HASH ?? '').trim() || randomBytes(16).toString('hex');

function envMs(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function zenitHeaders(): Record<string, string> {
  const frontVersion = (process.env.ZENIT_FRONT_VERSION ?? '3.80.0').trim() || '3.80.0';
  return {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
    frontVersion,
    imprintHash: IMPRINT,
    // The server requires the same value in the cookie, not just the header.
    cookie: `imprint=${IMPRINT}; lang=1`,
    referer: `${BASE}/`,
    'user-agent': UA,
  };
}

async function fetchZenitJson<T>(url: string, timeoutMs: number): Promise<T> {
  const response = await fetchWithProxy(
    url,
    {
      headers: zenitHeaders(),
      signal: AbortSignal.timeout(timeoutMs),
    },
    'zenit',
  );
  if (!response.ok) {
    throw new Error(`Zenit HTTP ${response.status} for ${new URL(url).pathname}`);
  }
  return (await response.json()) as T;
}

export interface ZenitFactor {
  oddKey?: string;
  h?: number | string;
  st?: number | string;
  id?: string | number;
  o?: string | number;
  t?: string;
}

export interface ZenitGame {
  id: number | string;
  sid?: number | string;
  lid: number | string;
  rid?: number | string;
  tid?: number | string;
  time: number | string;
  date?: string;
  c1_id?: number | string;
  c2_id?: number | string;
  score?: string;
  f_l?: ZenitFactor[];
}

export interface ZenitLeague {
  id?: number | string;
  sid?: number | string;
  rid?: number | string;
  tid?: number | string;
}

export interface ZenitDictionary {
  sport?: Record<string, string>;
  league?: Record<string, string>;
  cmd?: Record<string, string>;
  eng?: {
    sport?: Record<string, string>;
    league?: Record<string, string>;
    cmd?: Record<string, string>;
  };
}

export interface ZenitPayload {
  sport?: Array<{ id: number | string; count?: number; league?: Array<number | string> }>;
  league?: Record<string, ZenitLeague>;
  games?: Record<string, ZenitGame>;
  dict?: ZenitDictionary;
}

export interface ZenitMenuPayload {
  code?: string;
  result?: {
    sport?: Array<{ id: number | string; count?: number }>;
    dict?: ZenitDictionary;
  };
  dict?: ZenitDictionary;
}

export interface ZenitParseOptions {
  /** Restrict to one sport id (7 prematch, 556 live). */
  sportId?: number;
  /** League names cached from left_menu; payload names win when both exist. */
  leagueNames?: Record<string, string>;
}

/** Numeric id helper; 0/empty ids are not real venue ids. */
function numericId(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Lowercase ASCII route slug, matching the site's own URLs ("Nothin'Here" -> nothinhere). */
export function zenitSlug(value: string): string {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function dictOf(payload: ZenitPayload | ZenitMenuPayload): ZenitDictionary {
  return (payload as ZenitMenuPayload).result?.dict ?? (payload as ZenitPayload).dict ?? {};
}

/** Sport id whose name is exactly the real esports product (not cyber-football/hockey/etc.). */
export function parseZenitEsportsSportId(payload: ZenitPayload | ZenitMenuPayload): number | null {
  const dict = dictOf(payload);
  const names: Record<string, string> = {
    ...(dict.sport ?? {}),
    ...(dict.eng?.sport ?? {}),
  };
  for (const [id, name] of Object.entries(names)) {
    if (typeof name !== 'string') continue;
    if (!/^(?:киберспорт|esports?|e-sports)$/i.test(name.trim())) continue;
    const parsed = numericId(id);
    if (parsed !== null) return parsed;
  }
  return null;
}

/** League id -> name, English names preferred when the packet carries them. */
export function parseZenitLeagueNames(
  payload: ZenitPayload | ZenitMenuPayload,
): Record<string, string> {
  const dict = dictOf(payload);
  const merged: Record<string, string> = {
    ...(dict.league ?? {}),
    ...(dict.eng?.league ?? {}),
  };
  const out: Record<string, string> = {};
  for (const [id, name] of Object.entries(merged)) {
    if (typeof name === 'string' && name.trim() !== '') out[id] = name.trim();
  }
  return out;
}

/**
 * Groups that are not competitive, head-to-head esports:
 * outright/winner lists and simulated cyber-football/hockey/basketball products.
 */
const BLOCKED_GROUP =
  /^(?:итоги|outrights?|киберфутбол|киберхоккей|кибербаскетбол|кибертеннис|киберволейбол|кибербои|cyber|fifa|nba\s*2k|ea\s*sports|efootball|virtual)(?:[.\s]|$)/i;
/** "Dota 2. BLAST Slam. Winner" is an outright even when it carries a second id. */
const OUTRIGHT_MARKET = /(?:^|\.)\s*(?:winner|победитель|outrights?)(?:\.|\s*$)/i;

function leagueGroup(name: string): string {
  return (name.split('.')[0] ?? '').trim();
}

function isBlockedLeague(name: string): boolean {
  if (!name) return false;
  return BLOCKED_GROUP.test(leagueGroup(name)) || OUTRIGHT_MARKET.test(name);
}

function factorFor(game: ZenitGame, suffix: '4' | '6'): ZenitFactor | undefined {
  const key = `${game.id}|${suffix}`;
  return (game.f_l ?? []).find((factor) => factor.oddKey === key);
}

/**
 * A main-winner price is usable only when the venue reports a number > 1 and
 * the factor is not suspended (`st` is 0 for open; 1 was observed on locked
 * in-play markets).
 */
function factorValue(game: ZenitGame, suffix: '4' | '6'): number | null {
  const factor = factorFor(game, suffix);
  if (!factor) return null;
  const value = Number(factor.h);
  if (!Number.isFinite(value) || value <= 1) return null;
  const status = Number(factor.st ?? 0);
  if (Number.isFinite(status) && status !== 0) return null;
  return value;
}

function teamName(id: number | string | undefined, names: Record<string, string>): string | null {
  if (id === undefined || id === null) return null;
  const name = names[String(id)];
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : null;
}

/** Canonical prematch URL, e.g. .../line/esports/r_3432_cs2/t_46779_blast-rivals-best-of-3/l_415248_cs2-blast-rivals-best-of-3/g_27429620_legacy-furia. */
export function zenitPrematchEventUrl(
  game: ZenitGame,
  leagueName: string,
  home: string,
  away: string,
): string {
  const fallback = `${LINE_URL}/game_${game.id}`;
  const id = numericId(game.id);
  const lid = numericId(game.lid);
  const rid = numericId(game.rid);
  const tid = numericId(game.tid);
  if (id === null || lid === null || rid === null || tid === null) return fallback;

  const dot = leagueName.indexOf('.');
  if (dot < 0) return fallback;
  const group = leagueName.slice(0, dot).trim();
  const tournament = leagueName.slice(dot + 1).trim();
  const regionSlug = zenitSlug(group);
  const tournamentSlug = zenitSlug(tournament);
  const leagueSlug = zenitSlug(leagueName);
  const homeSlug = zenitSlug(home);
  const awaySlug = zenitSlug(away);
  if (!regionSlug || !tournamentSlug || !leagueSlug || !homeSlug || !awaySlug) return fallback;

  return (
    `${LINE_URL}/esports/r_${rid}_${regionSlug}/t_${tid}_${tournamentSlug}` +
    `/l_${lid}_${leagueSlug}/g_${id}_${homeSlug}-${awaySlug}`
  );
}

/** Live route used by the site: /live/<sportId>/<leagueId>/<eventId>. */
export function zenitLiveEventUrl(game: ZenitGame): string {
  const id = numericId(game.id);
  const lid = numericId(game.lid);
  const sid = numericId(game.sid);
  if (id !== null && lid !== null && sid !== null) {
    return `${LIVE_URL}/${sid}/${lid}/${id}`;
  }
  return LIVE_URL;
}

function parseZenitQuotes(
  payload: ZenitPayload,
  now: Date,
  options: ZenitParseOptions,
  live: boolean,
): RawQuote[] {
  const dict = payload.dict ?? {};
  const teamNames: Record<string, string> = {
    ...(dict.cmd ?? {}),
    ...(dict.eng?.cmd ?? {}),
  };
  const leagueNames: Record<string, string> = {
    ...(options.leagueNames ?? {}),
    ...(dict.league ?? {}),
    ...(dict.eng?.league ?? {}),
  };

  const quotes: RawQuote[] = [];
  const seen = new Set<string>();
  const nowMs = now.getTime();

  for (const game of Object.values(payload.games ?? {})) {
    if (options.sportId !== undefined && Number(game.sid) !== options.sportId) continue;
    const id = numericId(game.id);
    const lid = numericId(game.lid);
    const startSeconds = Number(game.time);
    if (id === null || lid === null || !Number.isFinite(startSeconds) || startSeconds <= 0) continue;
    const startTime = new Date(startSeconds * 1000).toISOString();
    if (!live && Date.parse(startTime) <= nowMs) continue;

    // Outrights carry one participant or no c2_id at all; they are not a match.
    const homeId = numericId(game.c1_id);
    const awayId = numericId(game.c2_id);
    if (homeId === null || awayId === null || homeId === awayId) continue;

    const league = leagueNames[String(lid)] ?? '';
    if (isBlockedLeague(league)) continue;

    const home = teamName(game.c1_id, teamNames);
    const away = teamName(game.c2_id, teamNames);
    if (!home || !away || home.toLowerCase() === away.toLowerCase()) continue;

    const homeOdd = factorValue(game, '4');
    const awayOdd = factorValue(game, '6');
    if (homeOdd === null || awayOdd === null) continue;

    const externalEventId = `zenit_${id}`;
    const externalMarketId = `${externalEventId}:1x2`;
    const eventUrl = live
      ? zenitLiveEventUrl(game)
      : zenitPrematchEventUrl(game, league, home, away);
    const startTimeIso = startTime;
    const group = inferEsportsGame(league, home, away);

    const outcomes: Array<{ role: 'home' | 'away'; team: string; value: number }> = [
      { role: 'home', team: home, value: homeOdd },
      { role: 'away', team: away, value: awayOdd },
    ];

    for (const outcome of outcomes) {
      const externalOutcomeId = `${externalMarketId}:${outcome.role}`;
      if (seen.has(externalOutcomeId)) continue;
      seen.add(externalOutcomeId);

      quotes.push({
        sourceId: SOURCE_ID,
        externalEventId,
        externalMarketId,
        externalOutcomeId,
        rawEventTitle: `${home} - ${away}`,
        rawMarketTitle: 'Match Winner (12)',
        rawOutcomeLabel: outcome.role === 'home' ? 'Home' : 'Away',
        rawValue: outcome.value,
        oddsType: 'decimal',
        side: outcome.role === 'away' ? 'no' : 'yes',
        currency: 'RUB',
        commissionRate: 0,
        priceSide: 'ask',
        marketStatus: 'open',
        eventUrl,
        metadata: {
          sport: 'esports',
          league: league || null,
          esportsGame: group,
          startTime: startTimeIso,
          outcomes: ['home', 'away'],
          competitorName: outcome.team,
          zenitEventId: id,
          zenitLeagueId: lid,
          ...(numericId(game.rid) !== null ? { zenitRegionId: numericId(game.rid) } : {}),
          ...(numericId(game.tid) !== null ? { zenitTournamentId: numericId(game.tid) } : {}),
          ...(live
            ? {
                isLive: true,
                observedAt: now.toISOString(),
                ...(typeof game.score === 'string' && game.score.trim() !== ''
                  ? { score: game.score.trim() }
                  : {}),
              }
            : {}),
          scraped: true,
        },
      });
    }
  }

  return quotes;
}

/** Pure prematch parser, pinned by tests from a captured printer/react packet. */
export function parseZenitPrematch(
  payload: ZenitPayload,
  now: Date,
  options: ZenitParseOptions = {},
): RawQuote[] {
  return parseZenitQuotes(
    payload,
    now,
    { sportId: LINE_SPORT_FALLBACK, ...options },
    false,
  );
}

/** Pure live parser, pinned by tests from a captured live printer packet. */
export function parseZenitLive(
  payload: ZenitPayload,
  now: Date,
  options: ZenitParseOptions = {},
): RawQuote[] {
  return parseZenitQuotes(
    payload,
    now,
    { sportId: LIVE_SPORT_FALLBACK, ...options },
    true,
  );
}

function prematchUrl(sportId: number): string {
  const params = new URLSearchParams({
    sport: String(sportId),
    lang_id: '1',
    timezone: '1',
    tournaments_mode: '1',
    sort_mode: '2',
    length: '1000',
  });
  return `${BASE}/ajax/line/printer/react?${params.toString()}`;
}

function liveUrl(now: Date, sportId: number | null): string {
  const params = new URLSearchParams({
    lang_id: '1',
    timezone: '1',
    sort_mode: '2',
    onlyview: '0',
    all: '1',
    print_mode: 'react',
    client_v: '',
    show_from_main: '0',
  });
  if (sportId !== null) params.set('sport', String(sportId));
  const epoch = Math.floor(now.getTime() / 1000);
  return `${BASE}/ajax/live/printer/react/${epoch}?${params.toString()}`;
}

interface ZenitDiscovery {
  sportId: number;
  leagues: Record<string, string>;
  fetchedAt: number;
  ok: boolean;
}

export class ZenitAdapter implements SourceAdapter {
  readonly id = SOURCE_ID;
  readonly displayName = 'Zenitbet';
  readonly kind = 'bookmaker' as const;
  readonly officiallySupported = true;
  readonly accessNote =
    'Same-origin Zenitbet JSON (/ajax/line/printer/react); the site requires an arbitrary imprint id in both the imprintHash header and the imprint cookie. No account, token or browser is needed.';
  readonly docsUrl = null;
  readonly baseUrl = PAGE_URL;
  readonly currency = 'RUB';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;

  private readonly discoveryTtlMs = envMs(
    'ZENIT_DISCOVERY_TTL_MS',
    DEFAULT_DISCOVERY_TTL_MS,
  );
  private discovery: ZenitDiscovery | null = null;
  private discoveryInFlight: Promise<ZenitDiscovery> | null = null;

  /**
   * The sport id and league names are discovered from left_menu and cached.
   * The printer packet is still authoritative per poll, so a stale cache only
   * affects the route slugs, never whether a price exists.
   */
  private async getDiscovery(): Promise<ZenitDiscovery> {
    const ttl = this.discovery?.ok ? this.discoveryTtlMs : FAILED_DISCOVERY_TTL_MS;
    if (this.discovery && Date.now() - this.discovery.fetchedAt < ttl) {
      return this.discovery;
    }
    if (this.discoveryInFlight) return this.discoveryInFlight;

    this.discoveryInFlight = (async (): Promise<ZenitDiscovery> => {
      try {
        const payload = await fetchZenitJson<ZenitMenuPayload>(
          `${BASE}/ajax/line/left_menu/get?lang_id=1&sort_mode=2&tournaments_mode=1`,
          20_000,
        );
        const discovery: ZenitDiscovery = {
          sportId: parseZenitEsportsSportId(payload) ?? LINE_SPORT_FALLBACK,
          leagues: parseZenitLeagueNames(payload),
          fetchedAt: Date.now(),
          ok: true,
        };
        this.discovery = discovery;
        return discovery;
      } catch {
        const fallback: ZenitDiscovery = {
          sportId: LINE_SPORT_FALLBACK,
          leagues: {},
          fetchedAt: Date.now(),
          ok: false,
        };
        this.discovery = fallback;
        return fallback;
      } finally {
        this.discoveryInFlight = null;
      }
    })();

    return this.discoveryInFlight;
  }

  private async fetchPrematchPayload(
    sportId: number,
    timeoutMs = 45_000,
  ): Promise<ZenitPayload> {
    return fetchZenitJson<ZenitPayload>(prematchUrl(sportId), timeoutMs);
  }

  async fetchQuotes(now: Date): Promise<RawQuote[]> {
    const discovery = await this.getDiscovery();
    const payload = await this.fetchPrematchPayload(discovery.sportId);
    const quotes = parseZenitPrematch(payload, now, {
      sportId: discovery.sportId,
      leagueNames: discovery.leagues,
    });
    if (quotes.length === 0) {
      throw new Error('Zenitbet: no future esports head-to-head main-winner quotes.');
    }
    return quotes;
  }

  async checkConnection(): Promise<SourceHealth> {
    const started = Date.now();
    const sportId = this.discovery?.sportId ?? LINE_SPORT_FALLBACK;
    try {
      const payload = await this.fetchPrematchPayload(sportId, 30_000);
      const ok = Array.isArray(payload.sport) && payload.sport.length > 0;
      return {
        sourceId: this.id,
        displayName: this.displayName,
        kind: this.kind,
        status: ok ? 'connected' : 'degraded',
        statusReason: ok
          ? 'Zenitbet line JSON answered.'
          : 'Zenitbet line JSON answered without an esports sport group.',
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
      return {
        sourceId: this.id,
        displayName: this.displayName,
        kind: this.kind,
        status: 'degraded',
        statusReason: 'Zenitbet line JSON did not answer.',
        officiallyConnected: false,
        lastFetchAt: new Date().toISOString(),
        lastSuccessAt: null,
        latencyMs: Date.now() - started,
        quotesLastRun: 0,
        errorCount: 1,
        lastError: error instanceof Error ? error.message : String(error),
        isDemo: false,
        baseUrl: this.baseUrl,
        docsUrl: this.docsUrl,
      };
    }
  }
}

/**
 * Live snapshot for the fast worker.
 *
 * REST, not WSS: /ajax/live/printer/react/<epoch>?sport=556 returns the same
 * packet shape as prematch. If the hard-coded live cyber id ever moves, the
 * code retries without `sport` and finds the real esports group by name.
 * All returned quotes are isLive=true, keep the venue's epoch start time,
 * observedAt, deep link, canonical esports sport and only positive odds.
 */
export async function fetchZenitLiveQuotes(now: Date): Promise<RawQuote[]> {
  let payload = await fetchZenitJson<ZenitPayload | null>(
    liveUrl(now, LIVE_SPORT_FALLBACK),
    20_000,
  );
  let sportId = LIVE_SPORT_FALLBACK;

  if (!payload || !Array.isArray(payload.sport) || payload.sport.length === 0) {
    payload = await fetchZenitJson<ZenitPayload | null>(liveUrl(now, null), 25_000);
    if (!payload) throw new Error('Zenitbet live: empty payload.');
    sportId = parseZenitEsportsSportId(payload) ?? LIVE_SPORT_FALLBACK;
  }

  const quotes = parseZenitLive(payload, now, { sportId });
  if (quotes.length === 0) {
    throw new Error('Zenitbet live: no live esports head-to-head main-winner quotes.');
  }
  return quotes;
}
