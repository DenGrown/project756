#!/usr/bin/env node
/**
 * Read-only benchmark for the 1win prematch Socket.IO "quiet timer".
 *
 * The production adapter (packages/backend/src/sources/onewin.ts) closes the
 * socket after 2500 ms of silence. This script copies that transport into a
 * benchmark harness and adds instrumentation/timing; production code is not
 * imported for the socket loop and is not changed.
 *
 * It fetches the same catalogue as the adapter, subscribes to the same match
 * ids, and runs the quiet timer at 2500 ms and 500 ms on the same match set.
 *
 * Usage:
 *   npx tsx tools/bench/onewin-quiet.ts [pairs] [quietCandidateMs]
 */
import { WebSocket } from 'undici';
import { oneWinQuotes, type OneWinMatch, type OneWinWsData } from '../../packages/backend/src/sources/onewin.ts';
import { config } from '../../packages/backend/src/config.ts';
import { sportEnabled } from '../../packages/backend/src/normalization/sports.ts';

const API = 'https://api-gateway.top-parser.com';
const WS_URL = 'wss://api-gateway.top-parser.com/push-server-v2/';
const PARTNER = '44ba10e5-7df2-47ab-a44d-dc93803c7a6e';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const HEADERS: Record<string, string> = {
  accept: 'application/json',
  'content-type': 'application/json',
  'x-lang': 'en-001',
  'x-external-partner-id': PARTNER,
  'x-user-location': 'RU',
  referer: 'https://1win.com/',
  'user-agent': UA,
};
const SPORTS: Record<number, string> = {
  18: 'soccer',
  23: 'basketball',
  33: 'tennis',
  35: 'ice-hockey',
  142: 'esports',
  47: 'esports',
  37: 'esports',
  99: 'esports',
};
const PER_SPORT = 25;
const HARD_WAIT_MS = 15_000;
const pairs = Math.max(1, Number(process.argv[2] ?? 3));
const CANDIDATE_QUIET_MS = Math.max(100, Number(process.argv[3] ?? 500));

interface Frame {
  atMs: number;
  matchId: number;
  groups: number;
  odds: number;
  bytes: number;
}

interface RunResult {
  quietMs: number;
  connectMs: number;
  openMs: number | null;
  subscribeMs: number | null;
  firstOddsMs: number | null;
  lastOddsMs: number | null;
  returnMs: number;
  quietTailMs: number | null;
  messages: number;
  frames: number;
  bytes: number;
  matches: number;
  quotes: number;
  quotesAtCandidateFromTimeline: number | null;
  candidateLostFrames: number | null;
  candidateLostMatches: number | null;
  error: string | null;
  timeline: Frame[];
}

function nowMs(): number {
  return Date.now();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function fetchCatalog(): Promise<{
  matches: Map<number, { match: OneWinMatch; sport: string }>;
  catalogueMs: number;
  perSport: Array<{ sportId: number; sport: string; httpMs: number; items: number; error: string | null }>;
}> {
  const started = nowMs();
  const matches = new Map<number, { match: OneWinMatch; sport: string }>();
  const perSport: Array<{ sportId: number; sport: string; httpMs: number; items: number; error: string | null }> = [];
  const now = Date.now();
  for (const [sportId, sport] of Object.entries(SPORTS)) {
    if (!sportEnabled(sport, config.sports.enabled)) continue;
    const reqStarted = nowMs();
    try {
      const res = await fetch(`${API}/matches/get-many`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({
          service: 'prematch',
          sportId: Number(sportId),
          excludeSportType: 'polybet',
          limit: PER_SPORT,
        }),
        signal: AbortSignal.timeout(25_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = (await res.json()) as { result?: { items?: OneWinMatch[] } };
      const items = payload.result?.items ?? [];
      let kept = 0;
      for (const match of items) {
        if (!match.id || !match.startAt || match.startAt * 1000 <= now) continue;
        if (match.service && match.service !== 'PREMATCH') continue;
        matches.set(match.id, { match, sport });
        kept += 1;
      }
      perSport.push({ sportId: Number(sportId), sport, httpMs: nowMs() - reqStarted, items: kept, error: null });
    } catch (error) {
      perSport.push({
        sportId: Number(sportId),
        sport,
        httpMs: nowMs() - reqStarted,
        items: 0,
        error: errorMessage(error),
      });
    }
  }
  return { matches, catalogueMs: nowMs() - started, perSport };
}

function countQuotes(
  entries: Map<number, { match: OneWinMatch; sport: string }>,
  pushed: Map<number, OneWinWsData>,
  now: Date,
): number {
  let quotes = 0;
  for (const [id, data] of pushed) {
    const entry = entries.get(id);
    if (!entry) continue;
    quotes += oneWinQuotes(entry.match, data, entry.sport, now).length;
  }
  return quotes;
}

/** Replay the ordered frame timeline up to the first quiet gap of `quietMs`. */
function replayUntilQuiet(
  entries: Map<number, { match: OneWinMatch; sport: string }>,
  timeline: Frame[],
  frames: Map<number, OneWinWsData>[],
  quietMs: number,
  now: Date,
): { quotes: number; frames: number; matches: number } {
  if (timeline.length === 0) return { quotes: 0, frames: 0, matches: 0 };
  const pushed = new Map<number, OneWinWsData>();
  let used = 0;
  for (let i = 0; i < timeline.length; i += 1) {
    if (i > 0 && timeline[i]!.atMs - timeline[i - 1]!.atMs >= quietMs) break;
    const frame = timeline[i]!;
    pushed.set(frame.matchId, frames[i]!);
    used += 1;
  }
  return { quotes: countQuotes(entries, pushed, now), frames: used, matches: pushed.size };
}

async function runQuiet(
  entries: Map<number, { match: OneWinMatch; sport: string }>,
  quietMs: number,
): Promise<RunResult> {
  const matchIds = [...entries.keys()];
  const started = nowMs();
  const timeline: Frame[] = [];
  const frameData: Map<number, OneWinWsData>[] = [];
  const received = new Map<number, OneWinWsData>();
  let messages = 0;
  let bytes = 0;
  let openMs: number | null = null;
  let subscribeMs: number | null = null;
  let firstOddsMs: number | null = null;
  let lastOddsMs: number | null = null;
  let error: string | null = null;

  if (matchIds.length === 0) {
    return {
      quietMs,
      connectMs: 0,
      openMs: null,
      subscribeMs: null,
      firstOddsMs: null,
      lastOddsMs: null,
      returnMs: 0,
      quietTailMs: null,
      messages: 0,
      frames: 0,
      bytes: 0,
      matches: 0,
      quotes: 0,
      quotesAtCandidateFromTimeline: null,
      candidateLostFrames: null,
      candidateLostMatches: null,
      error: 'empty catalogue',
      timeline,
    };
  }

  const url =
    `${WS_URL}?Language=en-001&externalPartnerId=${PARTNER}` +
    '&EIO=4&transport=websocket';
  const ws = new WebSocket(url);

  await new Promise<void>((resolve) => {
    let quietTimer: ReturnType<typeof setTimeout> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;
    let finished = false;
    const finish = (why: string) => {
      if (finished) return;
      finished = true;
      if (quietTimer) clearTimeout(quietTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (why !== 'quiet' && why !== 'done' && !error) error = why;
      try {
        ws.close();
      } catch {}
      resolve();
    };
    hardTimer = setTimeout(() => finish('hard-timeout'), HARD_WAIT_MS);
    const bump = () => {
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => finish('quiet'), quietMs);
    };

    ws.addEventListener('open', () => {
      openMs = nowMs() - started;
      ws.send('40');
    });
    ws.addEventListener('message', (event) => {
      messages += 1;
      const payload = String(event.data);
      if (payload.startsWith('40') && !payload.startsWith('42')) {
        subscribeMs = nowMs() - started;
        ws.send(
          '42' +
            JSON.stringify([
              'subscribe',
              {
                messageType: 'subscribe-match-odds',
                data: { matchIds, isBaseOddsGroups: true },
              },
            ]),
        );
        bump();
        return;
      }
      if (!payload.startsWith('42')) return;
      try {
        const parsed = JSON.parse(payload.slice(2)) as unknown[];
        const packet = parsed[1] as { data?: OneWinWsData } | undefined;
        const data = packet?.data;
        if (data?.matchId && Array.isArray(data.oddsGroups)) {
          const atMs = nowMs() - started;
          const groups = data.oddsGroups.length;
          const odds = data.oddsGroups.reduce((sum, group) => sum + (group.oddsList?.length ?? 0), 0);
          bytes += payload.length;
          received.set(data.matchId, data);
          timeline.push({ atMs, matchId: data.matchId, groups, odds, bytes: payload.length });
          frameData.push(data);
          if (firstOddsMs === null) firstOddsMs = atMs;
          lastOddsMs = atMs;
          bump();
        }
      } catch {
        // Socket.IO acks/pings are not odds frames.
      }
    });
    ws.addEventListener('error', (event) => {
      const message = (event as unknown as { message?: string }).message ?? 'websocket error';
      finish(message);
    });
    ws.addEventListener('close', () => finish('done'));
  });

  const returnMs = nowMs() - started;
  const now = new Date();
  const candidateTimeline = replayUntilQuiet(entries, timeline, frameData, CANDIDATE_QUIET_MS, now);
  const fullTimeline = replayUntilQuiet(entries, timeline, frameData, 60_000, now);
  return {
    quietMs,
    connectMs: returnMs,
    openMs,
    subscribeMs,
    firstOddsMs,
    lastOddsMs,
    returnMs,
    quietTailMs: lastOddsMs === null ? null : returnMs - lastOddsMs,
    messages,
    frames: timeline.length,
    bytes,
    matches: received.size,
    quotes: countQuotes(entries, received, now),
    quotesAtCandidateFromTimeline: candidateTimeline.quotes,
    candidateLostFrames: Math.max(0, fullTimeline.frames - candidateTimeline.frames),
    candidateLostMatches: Math.max(0, fullTimeline.matches - candidateTimeline.matches),
    error,
    timeline,
  };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function summary(label: string, runs: RunResult[]): Record<string, unknown> {
  return {
    label,
    runs: runs.length,
    durationMs: runs.map((run) => run.returnMs),
    medianDurationMs: median(runs.map((run) => run.returnMs)),
    medianQuietTailMs: median(runs.map((run) => run.quietTailMs ?? 0)),
    medianFirstOddsMs: median(runs.map((run) => run.firstOddsMs ?? run.returnMs)),
    frames: runs.map((run) => run.frames),
    bytes: runs.map((run) => run.bytes),
    medianBytes: median(runs.map((run) => run.bytes)),
    matches: runs.map((run) => run.matches),
    quotes: runs.map((run) => run.quotes),
    medianQuotes: median(runs.map((run) => run.quotes)),
    errors: runs.map((run) => run.error).filter(Boolean),
  };
}

const catalogue = await fetchCatalog();
const entries = catalogue.matches;
console.log(
  JSON.stringify({
    event: 'catalogue',
    catalogueMs: catalogue.catalogueMs,
    matches: entries.size,
    perSport: catalogue.perSport,
  }),
);

const runs2500: RunResult[] = [];
const runsCandidate: RunResult[] = [];
for (let pair = 0; pair < pairs; pair += 1) {
  for (const [quietMs, sink] of [
    [2500, runs2500],
    [CANDIDATE_QUIET_MS, runsCandidate],
  ] as const) {
    const run = await runQuiet(entries, quietMs);
    sink.push(run);
    console.log(
      JSON.stringify({
        event: 'run',
        pair: pair + 1,
        quietMs,
        durationMs: run.returnMs,
        firstOddsMs: run.firstOddsMs,
        lastOddsMs: run.lastOddsMs,
        quietTailMs: run.quietTailMs,
        messages: run.messages,
        frames: run.frames,
        bytes: run.bytes,
        matches: run.matches,
        quotes: run.quotes,
        quotesAtCandidateFromTimeline: run.quotesAtCandidateFromTimeline,
        candidateLostFrames: run.candidateLostFrames,
        candidateLostMatches: run.candidateLostMatches,
        error: run.error,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

const output = {
  event: 'summary',
  generatedAt: new Date().toISOString(),
  catalogueMs: catalogue.catalogueMs,
  matches: entries.size,
  baseline2500: summary('2500ms', runs2500),
  candidate: summary(`${CANDIDATE_QUIET_MS}ms`, runsCandidate),
  timelineControl: runs2500.map((run) => ({
    quietMs: run.quietMs,
    durationMs: run.returnMs,
    firstOddsMs: run.firstOddsMs,
    lastOddsMs: run.lastOddsMs,
    frames: run.frames,
    quotes: run.quotes,
    hypotheticalCandidate: {
      quotes: run.quotesAtCandidateFromTimeline,
      lostFrames: run.candidateLostFrames,
      lostMatches: run.candidateLostMatches,
    },
    gapsMs: run.timeline.slice(1).map((frame, index) => frame.atMs - run.timeline[index]!.atMs),
  })),
  runs: { baseline2500: runs2500, candidate: runsCandidate },
};
console.log(JSON.stringify(output));
