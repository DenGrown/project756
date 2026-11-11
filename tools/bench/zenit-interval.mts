/**
 * Zenitbet live cadence probe: 3 s vs 1.5 s interval, same endpoint.
 *
 * Three GETs at t=0, t=+1.5 s, t=+3.0 s. Compares latency and a SHA-256 of the
 * payload to show whether the shorter interval would actually deliver new data.
 *
 * Run:
 *   npx tsx tools/bench/zenit-interval.mts
 */
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadLocalProxies, nowIso, OUT_DIR, printResult, round, timedFetch } from './lib.mts';

loadLocalProxies();

const BASE = 'https://zenitbet.com';
const IMPRINT = (process.env.ZENIT_IMPRINT_HASH ?? '').trim() || randomBytes(16).toString('hex');
const HEADERS = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
  frontVersion: (process.env.ZENIT_FRONT_VERSION ?? '3.80.0').trim() || '3.80.0',
  imprintHash: IMPRINT,
  cookie: `imprint=${IMPRINT}; lang=1`,
  referer: `${BASE}/`,
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
};

function liveUrl(now: Date, sportId = 556): string {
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
  params.set('sport', String(sportId));
  const epoch = Math.floor(now.getTime() / 1000);
  return `${BASE}/ajax/live/printer/react/${epoch}?${params.toString()}`;
}

function hashOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function shape(text: string) {
  try {
    const json = JSON.parse(text) as {
      sport?: unknown[];
      games?: Record<string, unknown>;
      league?: Record<string, unknown>;
      dict?: Record<string, unknown>;
      [key: string]: unknown;
    };
    const rootWithoutVolatile = Object.fromEntries(
      Object.entries(json).filter(([key]) => !/^(time|ts|timestamp|date|updated|generated|server|now)$/i.test(key)),
    );
    return {
      sportGroups: Array.isArray(json.sport) ? json.sport.length : null,
      games: json.games && typeof json.games === 'object' ? Object.keys(json.games).length : null,
      hash: createHash('sha256').update(text).digest('hex'),
      canonicalHash: hashOf(rootWithoutVolatile),
      sectionHashes: {
        sport: json.sport === undefined ? null : hashOf(json.sport),
        games: json.games === undefined ? null : hashOf(json.games),
        league: json.league === undefined ? null : hashOf(json.league),
        dict: json.dict === undefined ? null : hashOf(json.dict),
      },
      rootScalars: Object.fromEntries(
        Object.entries(json)
          .filter(([, value]) => value === null || ['string', 'number', 'boolean'].includes(typeof value))
          .slice(0, 20),
      ),
    };
  } catch {
    return {
      sportGroups: null,
      games: null,
      hash: createHash('sha256').update(text).digest('hex'),
      canonicalHash: null,
      sectionHashes: null,
      rootScalars: null,
    };
  }
}

const results: Record<string, unknown> = {
  testedAt: nowIso(),
  method: 'three live GETs at 0 / 1.5 / 3.0 s; compare latency and payload hash',
  imprintLength: IMPRINT.length,
  samples: [],
};

try {
  const startedAt = Date.now();
  const scheduled = [0, 1_500, 3_000];
  const samples: unknown[] = [];
  for (const offset of scheduled) {
    const wait = offset - (Date.now() - startedAt);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const url = liveUrl(new Date());
    const response = await timedFetch(
      url,
      { headers: HEADERS, signal: AbortSignal.timeout(20_000) },
      'zenit',
    );
    mkdirSync(OUT_DIR, { recursive: true });
    const payloadPath = join(OUT_DIR, `zenit-interval-payload-${offset}.json`);
    writeFileSync(payloadPath, response.text, 'utf8');
    samples.push({
      offsetMs: offset,
      at: nowIso(),
      status: response.status,
      ttfbMs: response.ttfbMs,
      totalMs: response.totalMs,
      bytes: response.bytes,
      contentEncoding: response.contentEncoding,
      payloadPath,
      ...shape(response.text),
    });
  }
  results.samples = samples;
  const payloads = samples.map((sample) => sample as {
    hash: string;
    canonicalHash: string | null;
    sectionHashes: Record<string, string | null> | null;
    totalMs: number;
    bytes: number;
  });
  const uniqueHashes = [...new Set(payloads.map((sample) => sample.hash))];
  const uniqueCanonical = [...new Set(payloads.map((sample) => sample.canonicalHash))];
  const uniqueGames = [...new Set(payloads.map((sample) => sample.sectionHashes?.games ?? null))];
  results.summary = {
    requests: samples.length,
    latency: payloads.map((sample) => sample.totalMs),
    bytes: payloads.map((sample) => sample.bytes),
    uniquePayloads: uniqueHashes.length,
    uniqueCanonicalPayloads: uniqueCanonical.length,
    uniqueGamesSections: uniqueGames.length,
    dataChangedBetween0and1_5s: payloads[0]!.hash !== payloads[1]!.hash,
    dataChangedBetween0and3s: payloads[0]!.hash !== payloads[2]!.hash,
    gamesChangedBetween0and1_5s: payloads[0]!.sectionHashes?.games !== payloads[1]!.sectionHashes?.games,
    gamesChangedBetween0and3s: payloads[0]!.sectionHashes?.games !== payloads[2]!.sectionHashes?.games,
    note:
      uniqueGames.length === 1
        ? 'The games section (prices) is identical at all timestamps; the raw byte hash differs elsewhere, so halving the interval cannot improve price freshness in this sample.'
        : 'The games section changed; inspect which offset introduced the change before lowering the interval.',
  };
} catch (error) {
  results.error = error instanceof Error ? error.stack ?? error.message : String(error);
}

printResult('zenit-interval', results);
