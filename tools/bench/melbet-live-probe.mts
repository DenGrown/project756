/**
 * Read-only Melbet live latency probe.
 *
 * Calls the production adapter directly (no DB writes, no worker restart) and
 * reports wall time, quote count, distinct events and per-discipline counts.
 *
 * Run:
 *   npx tsx tools/bench/melbet-live-probe.mts [cycles]
 *
 * Env:
 *   MELBET_PROBE_CYCLES=3      default number of cycles
 *   MELBET_PROBE_COLD=1        reset discovery cache before every cycle
 *   MELBET_PROBE_NO_PROXY=1    ignore SOURCE_PROXY_MELBET (direct-only probe)
 *
 * The local proxy is loaded from .env.local.cmd but its URL is never printed.
 */
import { performance } from 'node:perf_hooks';
import { loadLocalProxies, nowIso, printResult, round, summary } from './lib.mts';

loadLocalProxies();
if (process.env.MELBET_PROBE_NO_PROXY === '1') delete process.env.SOURCE_PROXY_MELBET;

const cycles = Math.max(
  1,
  Math.min(20, Number(process.argv[2] ?? process.env.MELBET_PROBE_CYCLES ?? 3) || 3),
);
const coldEveryCycle = process.env.MELBET_PROBE_COLD === '1';

const { fetchMelbetLiveQuotes, resetMelbetCaches } = await import(
  '../../packages/backend/src/sources/melbet.ts'
);

function setting(name: string): string {
  const raw = process.env[name];
  return raw === undefined || raw.trim() === '' ? 'default' : raw.trim();
}

const settings = {
  proxyConfigured: Boolean((process.env.SOURCE_PROXY_MELBET ?? '').trim()),
  MELBET_LIVE_TIMEOUT_MS: setting('MELBET_LIVE_TIMEOUT_MS'),
  MELBET_LIVE_PROXY_TIMEOUT_MS: setting('MELBET_LIVE_PROXY_TIMEOUT_MS'),
  MELBET_LIVE_DISCOVERY_BUDGET_MS: setting('MELBET_LIVE_DISCOVERY_BUDGET_MS'),
  MELBET_LIVE_CYCLE_BUDGET_MS: setting('MELBET_LIVE_CYCLE_BUDGET_MS'),
  MELBET_LIVE_SUBSPORTS: setting('MELBET_LIVE_SUBSPORTS'),
  MELBET_PROXY_COOLDOWN_MS: setting('MELBET_PROXY_COOLDOWN_MS'),
};

interface RunResult {
  cycle: number;
  elapsedMs: number;
  quotes: number;
  events: number;
  books: string[];
  byGame: Record<string, number>;
  error: string | null;
}

const runs: RunResult[] = [];

for (let cycle = 1; cycle <= cycles; cycle += 1) {
  if (coldEveryCycle) resetMelbetCaches();
  const started = performance.now();
  let error: string | null = null;
  let quotes: Awaited<ReturnType<typeof fetchMelbetLiveQuotes>> = [];
  try {
    quotes = await fetchMelbetLiveQuotes(new Date());
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }
  const elapsedMs = round(performance.now() - started);
  const events = new Set(quotes.map((quote) => quote.externalEventId));
  const books = [...new Set(quotes.map((quote) => String(quote.metadata?.melbetSubSport ?? '?')))];
  const byGame: Record<string, number> = {};
  for (const quote of quotes) {
    const game = String(quote.metadata?.esportsGame ?? 'unknown');
    byGame[game] = (byGame[game] ?? 0) + 1;
  }
  runs.push({
    cycle,
    elapsedMs,
    quotes: quotes.length,
    events: events.size,
    books,
    byGame,
    error,
  });
  console.log(
    `cycle ${cycle}: ${elapsedMs} ms, quotes=${quotes.length}, events=${events.size}` +
      `${books.length > 0 ? `, books=${books.join('|')}` : ''}` +
      `${error ? `, error=${error}` : ''}`,
  );
}

const elapsed = runs.map((run) => run.elapsedMs);
printResult('melbet-live-probe', {
  testedAt: nowIso(),
  readOnly: true,
  cycles,
  coldEveryCycle,
  settings,
  runs,
  summary: {
    elapsedMs: summary(elapsed),
    quotes: summary(runs.map((run) => run.quotes)),
    events: summary(runs.map((run) => run.events)),
    failedCycles: runs.filter((run) => run.error !== null).length,
  },
});
