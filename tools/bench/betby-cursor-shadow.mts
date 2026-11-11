/**
 * BetBy cursor shadow smoke runner.
 *
 * Starts the shadow from packages/backend against one real BetBy white-label,
 * writes its audit only to the OS temp directory, and prints a compact report.
 * It never starts/stops production, never opens the production DB and never
 * calls a publish/engine route.
 *
 * Run:
 *   npx tsx tools/bench/betby-cursor-shadow.mts duel 75 30
 *   npx tsx tools/bench/betby-cursor-shadow.mts riobet 75 30
 *
 * Arguments: <venue> <duration-seconds> <compare-interval-seconds>
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadLocalProxies, printResult } from './lib.mts';

const venue = (process.argv[2] ?? 'duel').toLowerCase();
const durationSec = Math.max(10, Number(process.argv[3] ?? 75));
const compareSec = Math.max(5, Number(process.argv[4] ?? 30));
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = join(
  process.env.TEMP ?? 'C:/Users/Den/AppData/Local/Temp',
  'opencode',
  'betby-cursor-shadow',
  `${venue}-${stamp}`,
);
mkdirSync(outDir, { recursive: true });

const outFile = join(outDir, 'shadow.jsonl');
const dbFile = join(outDir, 'shadow.db');
const reportFile = join(outDir, 'report.json');

loadLocalProxies();
process.env.ENABLED_SPORTS ??= 'esports';
process.env.BETBY_CURSOR_SHADOW = 'true';
process.env.BETBY_CURSOR_SHADOW_VENUES = venue;
process.env.BETBY_CURSOR_SHADOW_KIND = 'prematch';
process.env.BETBY_CURSOR_SHADOW_COMPARE_MS = String(compareSec * 1_000);
process.env.BETBY_CURSOR_SHADOW_DURATION_MS = String(durationSec * 1_000);
process.env.BETBY_CURSOR_SHADOW_POLL_MS = '100';
process.env.BETBY_CURSOR_SHADOW_SPORTS = 'esports';
process.env.BETBY_CURSOR_SHADOW_OUT = outFile;
process.env.BETBY_CURSOR_SHADOW_DB = dbFile;

const startedAt = Date.now();
const { runBetbyCursorShadow, readBetbyCursorShadowConfig } = await import(
  '../../packages/backend/src/session/betby-cursor-shadow.ts'
);

const config = readBetbyCursorShadowConfig();
const summary = await runBetbyCursorShadow({ config });

const { DatabaseSync } = await import('node:sqlite');
const db = new DatabaseSync(dbFile, { readOnly: true });
const eventRows = db.prepare(
  'SELECT event, COUNT(*) AS n FROM betby_cursor_shadow_events GROUP BY event ORDER BY event',
).all();
const totalRows = db.prepare('SELECT COUNT(*) AS n FROM betby_cursor_shadow_events').get();
const runRows = db.prepare(
  'SELECT status, COUNT(*) AS n FROM betby_cursor_shadow_runs GROUP BY status',
).all();
db.close();

const venueSummary = summary.venues[0] ?? null;
const comparisons = venueSummary?.comparisons ?? [];
const fullComparisons = comparisons.filter((entry) => entry.mode === 'full-read');
const fidelity = comparisons.find((entry) => entry.mode === 'baseline-fidelity') ?? null;
const last = fullComparisons.at(-1) ?? null;
const worst = venueSummary?.worstComparison ?? null;

const compact = {
  testedAt: new Date().toISOString(),
  wallMs: Date.now() - startedAt,
  venue,
  config: {
    compareMs: config.compareMs,
    durationMs: config.durationMs,
    mergeMode: config.mergeMode,
    sports: config.sports,
    fullDeltaHops: config.fullDeltaHops,
  },
  files: { outFile, dbFile, reportFile },
  sqlite: {
    totalRows: totalRows?.n ?? null,
    events: eventRows,
    runs: runRows,
  },
  summary: venueSummary
    ? {
        status: venueSummary.status,
        baselines: venueSummary.baselines,
        resyncs: venueSummary.resyncs,
        baseline: venueSummary.baseline,
        deltas: venueSummary.deltas,
        fullReads: venueSummary.fullReads,
        comparisonCount: venueSummary.comparisonCount,
        final: venueSummary.final,
        errors: venueSummary.errors,
      }
    : null,
  fidelity: fidelity
    ? {
        mode: fidelity.mode,
        quotes: fidelity.quotes,
        events: fidelity.events,
        prices: fidelity.prices,
        coverage: fidelity.coverage,
        divergence: fidelity.divergence,
      }
    : null,
  comparisons: fullComparisons.map((entry) => ({
    at: entry.at,
    mode: entry.mode,
    cursor: entry.cursor,
    deltasApplied: entry.deltasApplied,
    full: entry.full,
    cursorState: entry.cursorState,
    events: entry.events,
    quotes: entry.quotes,
    markets: entry.markets,
    prices: entry.prices,
    coverage: entry.coverage,
    freshness: entry.freshness,
    divergence: entry.divergence,
  })),
  last,
  worst,
};

writeFileSync(reportFile, JSON.stringify({ compact, summary }, null, 2), 'utf8');
console.log(JSON.stringify(compact, null, 2));
console.log(`\n[audit]   ${outFile}`);
console.log(`[sqlite]  ${dbFile}`);
console.log(`[report]  ${reportFile}`);
printResult('betby-cursor-shadow-summary', {
  testedAt: compact.testedAt,
  venue,
  files: compact.files,
  baseline: compact.summary?.baseline,
  deltas: compact.summary?.deltas,
  fidelity: compact.fidelity,
  last: compact.last,
  worst: compact.worst,
});
