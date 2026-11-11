#!/usr/bin/env node
/**
 * One-off smoke for the BetBoom live contour:
 *
 *  - real Sporthub WebSocket (no fixture socket);
 *  - cold catalogue discovered in a TEMP profile, never the production
 *    `packages/backend/data/profiles/betboom-live-en`;
 *  - `BETBOOM_CATALOG_BACKGROUND=true` and `BETBOOM_LIVE_IDLE_MS=500`, so live
 *    quotes must appear before the catalogue browser finishes;
 *  - a direct `readBetBoomTree` run with idle 500 ms after the catalogue is
 *    known, for one-off counts.
 *
 * No production service, DB or profile is touched. `DATABASE_FILE` is pointed
 * at a temp path even though this script never imports the DB layer.
 *
 * Usage:
 *   npx.cmd tsx tools/bench/betboom-live-background-smoke.ts [profileDir]
 */
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempRoot = join(tmpdir(), 'opencode', 'betboom-live-smoke');
const profileDir = process.argv[2] ??
  process.env.BETBOOM_SMOKE_PROFILE ??
  join(tmpdir(), 'opencode', 'bench-profiles', 'betboom-live-en');
const normalizedProfile = profileDir.replace(/\\/g, '/').toLowerCase();
if (normalizedProfile.includes('/packages/backend/data/profiles/')) {
  throw new Error(
    `Refusing the production profile ${profileDir}; pass a temp profile directory instead.`,
  );
}
mkdirSync(tempRoot, { recursive: true });
mkdirSync(profileDir, { recursive: true });

process.env.DATABASE_FILE = join(tempRoot, 'smoke.db');
process.env.BETBOOM_PROFILE_DIR = profileDir;
process.env.BETBOOM_LIVE_PROFILE_DIR = profileDir;
process.env.BETBOOM_CATALOG_BACKGROUND = 'true';
process.env.BETBOOM_LIVE_IDLE_MS = '500';

const {
  BetBoomLiveFeed,
  betBoomCatalogBackground,
  buildBetBoomCatalog,
  discoverBetBoomCatalog,
  readBetBoomTree,
  resolveBetBoomLiveIdleMs,
  validBetBoomLiveQuotes,
} = await import('../../packages/backend/src/sources/betboom.ts');

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface FeedSample {
  atMs: number;
  quotes: number;
  matches: number;
  liveMatches: number;
  frames: number;
  subscribedTournaments: number;
  connected: boolean;
  pollError?: string;
}

const idleMs = resolveBetBoomLiveIdleMs();
const catalogBackground = betBoomCatalogBackground();
console.log(JSON.stringify({
  event: 'start',
  at: new Date().toISOString(),
  profileDir,
  databaseFile: process.env.DATABASE_FILE,
  idleMs,
  catalogBackground,
}));

let catalog = buildBetBoomCatalog([
  { sportId: 3, sportSlug: 'counter-strike-2', tournamentIds: [] },
  { sportId: 2, sportSlug: 'dota-2', tournamentIds: [] },
], 'injected');
let catalogMs: number | null = null;
let catalogError: string | null = null;
const catalogStarted = Date.now();
const catalogPromise = discoverBetBoomCatalog({
  profileDir,
  headed: true,
  timeoutMs: 45_000,
  perSportSettleMs: 3_000,
}).then((discovered) => {
  catalog = discovered;
  catalogMs = Date.now() - catalogStarted;
  return discovered;
}).catch((error: unknown) => {
  catalogError = errorMessage(error);
  throw error;
});

const feed = new BetBoomLiveFeed({
  catalogBackground,
  catalogProvider: () => catalogPromise,
  idleMs,
  refreshMs: idleMs,
  maxStaleMs: 20_000,
  firstFrameTimeoutMs: 8_000,
});

const samples: FeedSample[] = [];
const firstStarted = Date.now();
let firstQuotes = 0;
let firstError: string | null = null;
try {
  firstQuotes = (await feed.quotes(new Date())).length;
} catch (error) {
  firstError = errorMessage(error);
}
const firstQuotesMs = Date.now() - firstStarted;
samples.push({
  atMs: firstQuotesMs,
  quotes: firstQuotes,
  ...feed.stats(),
});

/*
 * Keep polling while the catalogue browser runs. The important signal is a
 * non-zero quote count (or at least frames/matches) before `catalogMs`.
 */
for (let index = 0; index < 16; index += 1) {
  await sleep(500);
  let quotes = 0;
  let pollError: string | null = null;
  try {
    quotes = (await feed.quotes(new Date())).length;
  } catch (error) {
    pollError = errorMessage(error);
  }
  samples.push({
    atMs: Date.now() - firstStarted,
    quotes,
    ...feed.stats(),
  });
  if (pollError) samples[samples.length - 1]!.pollError = pollError;
  if (catalogMs !== null || catalogError !== null) break;
}

let catalogWaitError: string | null = null;
try {
  await catalogPromise;
} catch (error) {
  catalogWaitError = errorMessage(error);
}
await sleep(250);
let afterCatalogQuotes = 0;
try {
  afterCatalogQuotes = (await feed.quotes(new Date())).length;
} catch {
  // Feed stats below still show whether the socket survived.
}
const feedFinal = feed.stats();
await feed.dispose();

const tournaments = [...catalog.tournaments.entries()].map(([sportId, ids]) => ({
  sportId,
  count: ids.length,
}));

let oneOff: Record<string, unknown> | null = null;
let oneOffError: string | null = null;
if (catalogError === null) {
  const oneOffStarted = Date.now();
  try {
    const result = await readBetBoomTree(catalog, {
      idleMs,
      waitMs: 15_000,
      subscribeGapMs: 90,
    });
    const quotes = validBetBoomLiveQuotes(result.state.quotes(new Date(), {
      live: true,
      tournamentSports: catalog.sportByTournament,
    }));
    oneOff = {
      elapsedMs: Date.now() - oneOffStarted,
      frames: result.frames,
      bytes: result.bytes,
      matches: result.matches,
      tournaments: result.tournaments,
      quotes: quotes.length,
      errors: result.errors.slice(0, 3),
    };
  } catch (error) {
    oneOffError = errorMessage(error);
  }
}

const quotesBeforeCatalogue = catalogMs !== null
  ? samples.some((sample) => sample.atMs < catalogMs! && sample.quotes > 0)
  : samples.some((sample) => sample.quotes > 0);

console.log(JSON.stringify({
  event: 'summary',
  at: new Date().toISOString(),
  profileDir,
  databaseFile: process.env.DATABASE_FILE,
  configured: { idleMs, catalogBackground },
  firstQuotesMs,
  firstQuotes,
  firstError,
  catalogMs,
  catalogError,
  catalogWaitError,
  tournaments,
  quotesBeforeCatalogue,
  afterCatalogQuotes,
  feedFinal,
  samples,
  oneOff: {
    idleMs,
    result: oneOff,
    error: oneOffError,
  },
}, null, 2));
