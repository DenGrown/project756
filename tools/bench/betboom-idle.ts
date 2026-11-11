#!/usr/bin/env node
/**
 * Read-only benchmark for BetBoom prematch idle (3000 -> 500 ms), catalogue
 * cost and the persistent live feed.
 *
 * Production files are imported, but no production profile is opened and no
 * production process/DB is touched. The catalogue browser uses a temp copy of
 * a profile; the WebSocket is the same public Sporthub endpoint.
 *
 * Usage:
 *   npx tsx tools/bench/betboom-idle.ts [trials] [profileDir]
 */
import { BetBoomLiveFeed, buildBetBoomCatalog, discoverBetBoomCatalog, readBetBoomTree, type BetBoomCatalog } from '../../packages/backend/src/sources/betboom.ts';
import { BetBoomWebSocket, type BetBoomWebSocketOptions } from '../../packages/backend/src/sources/betboom-ws.ts';
import { canonicalSport } from '../../packages/backend/src/normalization/sports.ts';

const OLD_IDLE_MS = 3000;
const NEW_IDLE_MS = 500;
const WAIT_MS = 15_000;
const trials = Math.max(1, Number(process.argv[2] ?? 3));
const profileDir = process.argv[3] ?? 'C:/Users/Den/AppData/Local/Temp/opencode/bench-profiles/betboom-live-en';

interface ReadRun {
  idleMs: number;
  catalogue: 'full' | 'empty';
  durationMs: number;
  firstFrameMs: number | null;
  lastFrameMs: number | null;
  tailMs: number | null;
  frames: number;
  bytes: number;
  matches: number;
  tournaments: number;
  quotes: number;
  quotesAll: number;
  oldestQuoteMs: number | null;
  errors: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function quoteStats(result: Awaited<ReturnType<typeof readBetBoomTree>>, catalogue: BetBoomCatalog, at: Date): {
  quotes: number;
  quotesAll: number;
  oldestQuoteMs: number | null;
} {
  const all = result.state.quotes(at, { live: false, tournamentSports: catalogue.sportByTournament });
  const filtered = all.filter((quote) => {
    const sport = canonicalSport(quote.metadata?.sport);
    const value = Number(quote.rawValue);
    return sport === 'esports' && Number.isFinite(value) && value > 1;
  });
  let oldest: number | null = null;
  for (const quote of filtered) {
    const stamp = Date.parse(quote.sourceUpdatedAt ?? '');
    if (!Number.isFinite(stamp)) continue;
    const age = at.getTime() - stamp;
    if (age >= 0 && (oldest === null || age > oldest)) oldest = age;
  }
  return { quotes: filtered.length, quotesAll: all.length, oldestQuoteMs: oldest };
}

async function timedRead(
  catalogue: BetBoomCatalog,
  idleMs: number,
  catalogueKind: 'full' | 'empty',
): Promise<ReadRun> {
  const started = Date.now();
  const timeline: number[] = [];
  let bytes = 0;
  const result = await readBetBoomTree(catalogue, {
    idleMs,
    waitMs: WAIT_MS,
    subscribeGapMs: 90,
    socketFactory: (socketOptions: BetBoomWebSocketOptions) => new BetBoomWebSocket({
      ...socketOptions,
      onMessage: (payload, opcode) => {
        timeline.push(Date.now() - started);
        bytes += payload.length;
        socketOptions.onMessage(payload, opcode);
      },
    }),
  });
  const durationMs = Date.now() - started;
  const at = new Date();
  const stats = quoteStats(result, catalogue, at);
  return {
    idleMs,
    catalogue: catalogueKind,
    durationMs,
    firstFrameMs: timeline[0] ?? null,
    lastFrameMs: timeline.length ? timeline[timeline.length - 1]! : null,
    tailMs: timeline.length ? durationMs - timeline[timeline.length - 1]! : null,
    frames: result.frames,
    bytes: result.bytes || bytes,
    matches: result.matches,
    tournaments: result.tournaments,
    quotes: stats.quotes,
    quotesAll: stats.quotesAll,
    oldestQuoteMs: stats.oldestQuoteMs,
    errors: result.errors,
  };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function summarize(runs: ReadRun[]): Record<string, unknown> {
  return {
    runs: runs.length,
    durationMs: runs.map((run) => run.durationMs),
    medianDurationMs: median(runs.map((run) => run.durationMs)),
    firstFrameMs: runs.map((run) => run.firstFrameMs),
    medianFirstFrameMs: median(runs.map((run) => run.firstFrameMs ?? run.durationMs)),
    tailMs: runs.map((run) => run.tailMs),
    medianTailMs: median(runs.map((run) => run.tailMs ?? 0)),
    frames: runs.map((run) => run.frames),
    medianFrames: median(runs.map((run) => run.frames)),
    matches: runs.map((run) => run.matches),
    medianMatches: median(runs.map((run) => run.matches)),
    quotes: runs.map((run) => run.quotes),
    medianQuotes: median(runs.map((run) => run.quotes)),
    oldestQuoteMs: runs.map((run) => run.oldestQuoteMs),
    errors: runs.flatMap((run) => run.errors).slice(0, 6),
  };
}

async function feedBench(catalogue: BetBoomCatalog): Promise<Record<string, unknown>> {
  const feed = new BetBoomLiveFeed({
    catalog: catalogue,
    firstFrameTimeoutMs: 6_000,
    refreshMs: 3_000,
    maxStaleMs: 20_000,
  });
  const firstStarted = Date.now();
  let first: Awaited<ReturnType<BetBoomLiveFeed['quotes']>> = [];
  let firstError: string | null = null;
  try {
    first = await feed.quotes(new Date());
  } catch (error) {
    firstError = errorMessage(error);
  }
  const firstMs = Date.now() - firstStarted;
  const statsAfterFirst = feed.stats();
  await new Promise((resolve) => setTimeout(resolve, 3_200));
  const warmStarted = Date.now();
  let warm: Awaited<ReturnType<BetBoomLiveFeed['quotes']>> = [];
  let warmError: string | null = null;
  try {
    warm = await feed.quotes(new Date());
  } catch (error) {
    warmError = errorMessage(error);
  }
  const warmMs = Date.now() - warmStarted;
  const statsAfterWarm = feed.stats();
  const refreshStarted = Date.now();
  let third: Awaited<ReturnType<BetBoomLiveFeed['quotes']>> = [];
  try {
    third = await feed.quotes(new Date());
  } catch {}
  const thirdMs = Date.now() - refreshStarted;
  const finalStats = feed.stats();
  await feed.dispose();
  return {
    coldMs: firstMs,
    coldQuotes: first.length,
    coldError: firstError,
    statsAfterFirst,
    warmMs,
    warmQuotes: warm.length,
    warmError,
    statsAfterWarm,
    thirdMs,
    thirdQuotes: third.length,
    finalStats,
  };
}

const generatedAt = new Date().toISOString();
let catalogue: BetBoomCatalog;
let catalogueMs: number | null = null;
let catalogueError: string | null = null;
const catalogueStarted = Date.now();
try {
  catalogue = await discoverBetBoomCatalog({
    profileDir,
    headed: true,
    timeoutMs: 60_000,
    perSportSettleMs: 4_000,
  });
  catalogueMs = Date.now() - catalogueStarted;
} catch (error) {
  catalogueError = errorMessage(error);
  catalogue = buildBetBoomCatalog([
    { sportId: 3, sportSlug: 'counter-strike-2', tournamentIds: [] },
    { sportId: 2, sportSlug: 'dota-2', tournamentIds: [] },
  ], 'injected');
}
console.log(JSON.stringify({
  event: 'catalogue',
  profileDir,
  catalogueMs,
  catalogueError,
  tournaments: [...catalogue.tournaments.entries()].map(([sportId, ids]) => ({ sportId, count: ids.length })),
}));

const runsOld: ReadRun[] = [];
const runsNew: ReadRun[] = [];
const runsEmpty: ReadRun[] = [];
for (let trial = 0; trial < trials; trial += 1) {
  const oldRun = await timedRead(catalogue, OLD_IDLE_MS, 'full');
  runsOld.push(oldRun);
  console.log(JSON.stringify({ event: 'run', ...oldRun, trial: trial + 1 }));
  const newRun = await timedRead(catalogue, NEW_IDLE_MS, 'full');
  runsNew.push(newRun);
  console.log(JSON.stringify({ event: 'run', ...newRun, trial: trial + 1 }));
  if (trial === 0) {
    const empty = buildBetBoomCatalog([
      { sportId: 3, sportSlug: 'counter-strike-2', tournamentIds: [] },
      { sportId: 2, sportSlug: 'dota-2', tournamentIds: [] },
    ], 'injected');
    const emptyRun = await timedRead(empty, NEW_IDLE_MS, 'empty');
    runsEmpty.push(emptyRun);
    console.log(JSON.stringify({ event: 'run', ...emptyRun, trial: trial + 1 }));
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
}

let feed: Record<string, unknown> | null = null;
let feedError: string | null = null;
try {
  feed = await feedBench(catalogue);
} catch (error) {
  feedError = errorMessage(error);
}
console.log(JSON.stringify({
  event: 'summary',
  generatedAt,
  profileDir,
  catalogueMs,
  catalogueError,
  tournaments: [...catalogue.tournaments.entries()].map(([sportId, ids]) => ({ sportId, count: ids.length })),
  idle3000: summarize(runsOld),
  idle500: summarize(runsNew),
  emptyCatalogueIdle500: summarize(runsEmpty),
  liveFeed: feed,
  liveFeedError: feedError,
  runs: { idle3000: runsOld, idle500: runsNew, emptyCatalogueIdle500: runsEmpty },
}));
