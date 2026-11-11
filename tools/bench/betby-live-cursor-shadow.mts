/**
 * Read-only shadow for the prototype BetBy live cursor.
 *
 * It runs the production-shaped `BetbyLiveCursorReader` (feature flag forced
 * on only in this process) against one real white-label and periodically
 * compares its state with the current full live read (`deltaHops: 3` by
 * default, override with `BETBY_LIVE_CURSOR_SHADOW_FULL_HOPS`). It
 * writes only temp JSONL/JSON artifacts, never opens the production DB, never
 * starts/stops production and never publishes a snapshot.
 *
 * Run:
 *   npx tsx tools/bench/betby-live-cursor-shadow.mts duel 180 30
 *   npx tsx tools/bench/betby-live-cursor-shadow.mts bcgame 180 30
 *
 * Arguments: <venue> <duration-seconds> <compare-interval-seconds>
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RawQuote, SourceId } from '../../packages/backend/src/domain/types.js';
import type { BetbyLiveCursorRead } from '../../packages/backend/src/session/betby-live-cursor.js';
import { loadLocalProxies } from './lib.mts';

const venue = (process.argv[2] ?? 'duel').toLowerCase();
const durationSec = Math.max(30, Number(process.argv[3] ?? 180));
const compareSec = Math.max(10, Number(process.argv[4] ?? 30));
const fullDeltaHops = Math.max(
  0,
  Math.min(100, Number(process.env.BETBY_LIVE_CURSOR_SHADOW_FULL_HOPS ?? 3) || 0),
);
const warmupSec = Math.max(
  0,
  Number(process.env.BETBY_LIVE_CURSOR_SHADOW_WARMUP_SEC ?? 15) || 0,
);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = join(
  process.env.TEMP ?? 'C:/Users/Den/AppData/Local/Temp',
  'opencode',
  'betby-live-cursor-shadow',
  `${venue}-${stamp}`,
);
mkdirSync(outDir, { recursive: true });
const jsonlFile = join(outDir, 'shadow.jsonl');
const reportFile = join(outDir, 'report.json');
const writeJsonl = (event: string, data: Record<string, unknown>): void => {
  appendFileSync(
    jsonlFile,
    `${JSON.stringify({ ts: new Date().toISOString(), venue, event, ...data })}\n`,
    'utf8',
  );
};

loadLocalProxies();
process.env.ENABLED_SPORTS ??= 'esports';

const { BETBY_ENDPOINTS, fetchBetbyDescriptions, fetchBetbyLiveHttp } = await import(
  '../../packages/backend/src/session/betby-http.ts'
);
const { BetbyLiveCursorReader, readBetbyLiveCursorConfig } = await import(
  '../../packages/backend/src/session/betby-live-cursor.ts'
);
const { captureToQuotes } = await import('../../packages/backend/src/session/betby-collect.ts');
const { parsePrematch } = await import('../../packages/backend/src/session/betby.ts');
const { compareSnapshots, snapshotFromQuotes } = await import(
  '../../packages/backend/src/session/betby-cursor-shadow.ts'
);
const { fetchWithProxy } = await import('../../packages/backend/src/sources/http.ts');

const endpoint = BETBY_ENDPOINTS[venue as keyof typeof BETBY_ENDPOINTS];
if (!endpoint) {
  console.error(`No BetBy endpoint for venue ${venue}`);
  process.exit(1);
}

const proxyFetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string'
    ? input
    : input instanceof URL ? input.href : input.url;
  return fetchWithProxy(url, init, endpoint.venue);
}) as typeof fetch;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const descriptions = await fetchBetbyDescriptions(endpoint, { fetchImpl: proxyFetch })
  .catch(() => null);
if (!descriptions) {
  console.error('market descriptions did not answer; cannot compare quote output');
  process.exit(1);
}

const config = readBetbyLiveCursorConfig({
  BETBY_LIVE_CURSOR: 'true',
  BETBY_LIVE_CURSOR_VENUES: venue,
  // The shadow is short; keep the full-read comparison as the only extra
  // full snapshot, so rebase cost is not mixed into the comparison.
  BETBY_LIVE_CURSOR_RESYNC_MS: String(Math.max(600_000, (durationSec + 120) * 1_000)),
  BETBY_LIVE_CURSOR_STALE_MS: '0',
  // The shadow wants to reach the head before comparing; the production
  // default (20 hops, 1.5 s) deliberately bounds one worker cycle so live
  // snapshots are published on a short cadence.
  BETBY_LIVE_CURSOR_MAX_DELTAS: '100',
  BETBY_LIVE_CURSOR_CYCLE_MS: '5000',
  BETBY_LIVE_CURSOR_TIMEOUT_MS: '5000',
  BETBY_LIVE_CURSOR_FULL_BUDGET_MS: '30000',
  BETBY_LIVE_CURSOR_FULL_TIMEOUT_MS: '20000',
});
const reader = new BetbyLiveCursorReader(endpoint, config, descriptions, {
  fetchImpl: proxyFetch,
  sleep,
});

function generatedMap(chunks: readonly unknown[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const chunk of chunks) {
    const root = chunk && typeof chunk === 'object' ? chunk as Record<string, unknown> : null;
    const generated = typeof root?.generated === 'number' ? root.generated : Date.now();
    const events = root?.events && typeof root.events === 'object'
      ? root.events as Record<string, unknown>
      : null;
    if (!events) continue;
    for (const id of Object.keys(events)) out.set(id, Math.max(out.get(id) ?? 0, generated));
  }
  return out;
}

function percentile(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

function eventIdFromExternal(externalEventId: string): string {
  const separator = externalEventId.lastIndexOf('_');
  return separator >= 0 ? externalEventId.slice(separator + 1) : externalEventId;
}

/**
 * Net event/market/specifier tombstones across the full read's chunk sequence.
 * `parsePrematch` ignores every `null`, so a delta hop can add an event, then a
 * later hop can remove it (or its market/specifier), and the production-shaped
 * full quotes still contain it. The cursor correctly never returns it;
 * excluding these keys from the comparison stops the full-read artifact from
 * looking like a cursor miss.
 *
 * Keys: `e|<event>`, `m|<event>|<market>`, `s|<event>|<market>|<specifier>`.
 */
function netDeletedKeys(chunks: readonly unknown[]): Set<string> {
  const deleted = new Set<string>();
  const eventKey = (id: string): string => `e|${id}`;
  const marketKey = (id: string, marketId: string): string => `m|${id}|${marketId}`;
  const specifierKey = (id: string, marketId: string, specifier: string): string =>
    `s|${id}|${marketId}|${specifier}`;

  for (const chunk of chunks) {
    const root = chunk && typeof chunk === 'object' ? chunk as Record<string, unknown> : null;
    const events = root?.events && typeof root.events === 'object'
      ? root.events as Record<string, unknown>
      : null;
    if (!events) continue;
    for (const [id, event] of Object.entries(events)) {
      if (event === null) {
        deleted.add(eventKey(id));
        continue;
      }
      const eventObject = event && typeof event === 'object'
        ? event as Record<string, unknown>
        : null;
      if (!eventObject) continue;
      deleted.delete(eventKey(id));
      const markets = eventObject.markets && typeof eventObject.markets === 'object'
        ? eventObject.markets as Record<string, unknown>
        : null;
      if (!markets) continue;
      for (const [marketId, specs] of Object.entries(markets)) {
        if (specs === null) {
          deleted.add(marketKey(id, marketId));
          continue;
        }
        const specMap = specs && typeof specs === 'object'
          ? specs as Record<string, unknown>
          : null;
        if (!specMap) continue;
        deleted.delete(marketKey(id, marketId));
        for (const [specifier, outcomes] of Object.entries(specMap)) {
          if (outcomes === null) deleted.add(specifierKey(id, marketId, specifier));
          else deleted.delete(specifierKey(id, marketId, specifier));
        }
      }
    }
  }
  return deleted;
}

function quoteTombstoneKeys(quote: RawQuote): string[] {
  const eventId = eventIdFromExternal(quote.externalEventId);
  const marketId = typeof quote.metadata?.betbyMarketId === 'string'
    ? quote.metadata.betbyMarketId
    : null;
  const keys = [`e|${eventId}`];
  if (!marketId) return keys;
  keys.push(`m|${eventId}|${marketId}`);
  const specifier = quote.metadata?.mapMarket === true
    ? `mapnr=${String(quote.metadata?.mapNumber ?? '')}`
    : '';
  keys.push(`s|${eventId}|${marketId}|${specifier}`);
  return keys;
}

function isNetDeleted(deleted: ReadonlySet<string>, quote: RawQuote): boolean {
  return quoteTombstoneKeys(quote).some((key) => deleted.has(key));
}

/**
 * True when the cursor holds a *newer* version of the quote's market and that
 * market explicitly suspends one outcome (`b: 1`, `k <= 1` or an empty outcome
 * map). The production parser correctly drops such a price; the stale full
 * read can still contain it. Only called with a full quote that has a real
 * `sourceUpdatedAt`, so the cursor generation comparison is honest.
 */
function cursorSuppressesQuote(
  cursorState: { generatedByEvent: Record<string, number> },
  reader: { debugEvent(id: string): Record<string, unknown> | null },
  quote: RawQuote,
): boolean {
  const eventId = eventIdFromExternal(quote.externalEventId);
  const marketId = typeof quote.metadata?.betbyMarketId === 'string'
    ? quote.metadata.betbyMarketId
    : null;
  if (!marketId) return false;
  const cursorGenerated = cursorState.generatedByEvent[eventId];
  const fullGenerated = quote.sourceUpdatedAt ? Date.parse(quote.sourceUpdatedAt) : Number.NaN;
  if (
    cursorGenerated === undefined
    || !Number.isFinite(fullGenerated)
    || cursorGenerated < fullGenerated
  ) {
    return false;
  }

  const event = reader.debugEvent(eventId);
  const markets = event?.markets && typeof event.markets === 'object'
    ? event.markets as Record<string, unknown>
    : null;
  if (!markets || !(marketId in markets)) return false;
  const market = markets[marketId];
  const specs = market && typeof market === 'object'
    ? market as Record<string, unknown>
    : null;
  if (!specs) return false;
  const specifier = quote.metadata?.mapMarket === true
    ? `mapnr=${String(quote.metadata?.mapNumber ?? '')}`
    : '';
  const outcomes = specs[specifier];
  if (outcomes === null) return true;
  if (!outcomes || typeof outcomes !== 'object') return false;
  const cells = Object.values(outcomes as Record<string, unknown>);
  if (cells.length === 0) return true;
  return cells.some((cell) => {
    const outcome = cell && typeof cell === 'object'
      ? cell as Record<string, unknown>
      : null;
    if (!outcome) return true;
    if (outcome.b === 1) return true;
    const k = Number(outcome.k);
    return !Number.isFinite(k) || k <= 1;
  });
}

function maxGenerated(chunks: readonly unknown[]): number | null {
  let max: number | null = null;
  for (const chunk of chunks) {
    const root = chunk && typeof chunk === 'object' ? chunk as Record<string, unknown> : null;
    if (typeof root?.generated === 'number') max = Math.max(max ?? 0, root.generated);
  }
  return max;
}

/** Age of `RawQuote.sourceUpdatedAt`, i.e. the venue's own event/chunk time. */
function sourceAgeStats(
  quotes: readonly RawQuote[],
  now: number,
): { n: number; p50: number | null; p95: number | null; max: number | null } {
  const values: number[] = [];
  for (const quote of quotes) {
    if (!quote.sourceUpdatedAt) continue;
    const parsed = Date.parse(quote.sourceUpdatedAt);
    if (!Number.isFinite(parsed)) continue;
    values.push(Math.max(0, now - parsed));
  }
  return {
    n: values.length,
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    max: values.length ? Math.max(...values) : null,
  };
}

const startedAt = Date.now();
const deadline = startedAt + durationSec * 1_000;
// Let the cursor state catch up after the baseline before treating the full
// read as ground truth; the first comparison is otherwise dominated by the
// snapshot's own age.
let nextCompareAt = startedAt + warmupSec * 1_000;
let cycles = 0;
let pollsWithError = 0;
let behindCycles = 0;
let publishedCycles = 0;
let baselineAt: string | null = null;
let lastRead: BetbyLiveCursorRead | null = null;
let deltasApplied = 0;
let cursorBytes = 0;
const statuses: Record<string, number> = {};
const comparisons: Array<Record<string, unknown>> = [];
const cursorLatencies: number[] = [];
let fullReads = 0;
let fullBytes = 0;
let fullSkippedPartial = 0;
let comparisonsSkipped = 0;

writeJsonl('start', {
  durationSec,
  compareSec,
  fullDeltaHops,
  warmupSec,
  config: {
    resyncMs: config.resyncMs,
    staleMs: config.staleMs,
    eventTtlMs: config.eventTtlMs,
    snapshotSyncMs: config.snapshotSyncMs,
    cursorTimeoutMs: config.cursorTimeoutMs,
    cycleBudgetMs: config.cycleBudgetMs,
    maxDeltasPerCycle: config.maxDeltasPerCycle,
    mergeMode: config.mergeMode,
  },
});

try {
  while (Date.now() < deadline) {
    const cycleStarted = Date.now();
    const read = await reader.poll();
    lastRead = read;
    cycles += 1;
    statuses[read.status] = (statuses[read.status] ?? 0) + 1;
    deltasApplied += read.appliedThisCycle;
    cursorBytes += read.bytes;
    if (read.latencyMs > 0) cursorLatencies.push(read.latencyMs);
    if (read.status === 'error') pollsWithError += 1;
    if (read.behind) behindCycles += 1;
    if (read.publish) publishedCycles += 1;
    if (read.status === 'baseline' && baselineAt === null) baselineAt = new Date().toISOString();

    writeJsonl('cycle', {
      status: read.status,
      cursor: read.cursor,
      events: read.eventCount,
      quotes: read.quotes.length,
      published: read.publish,
      behind: read.behind,
      stale: read.stale,
      applied: read.appliedThisCycle,
      deletedEventsTotal: read.deletedEventsTotal,
      deletedMarketsTotal: read.deletedMarketsTotal,
      expiredEventsTotal: read.expiredEventsTotal,
      expiredThisCycle: read.expiredThisCycle,
      snapshotSyncs: read.snapshotSyncs,
      snapshotEventsAdded: read.snapshotEventsAdded,
      snapshotBytes: read.snapshotBytes,
      stateAgeMs: read.stateAgeMs,
      bytes: read.bytes,
      latencyMs: read.latencyMs,
      reason: read.reason,
      notes: read.notes,
    });

    const now = Date.now();
    if (now >= nextCompareAt && read.status !== 'error') {
      nextCompareAt = now + compareSec * 1_000;
      const compareStarted = Date.now();
      try {
        const full = await fetchBetbyLiveHttp(endpoint, {
          descriptions,
          deltaHops: fullDeltaHops,
          budgetMs: 30_000,
          maxChunks: 40,
          timeoutMs: 20_000,
          fetchImpl: proxyFetch,
          sleep,
        });
        const fullPayloadBytes = full.capture.liveChunks.reduce<number>(
          (sum, chunk) => sum + Buffer.byteLength(JSON.stringify(chunk), 'utf8'),
          0,
        );
        fullReads += 1;
        fullBytes += fullPayloadBytes;
        if (full.networkFailure || full.partial || full.capture.liveChunks.length === 0) {
          fullSkippedPartial += 1;
          writeJsonl('full-read-skipped', {
            networkFailure: full.networkFailure,
            partial: full.partial,
            chunks: full.capture.liveChunks.length,
            versionsAvailable: full.versionsAvailable,
            versionsRead: full.versionsRead,
            payloadBytes: fullPayloadBytes,
            notes: full.notes,
          });
        } else {
          const fullNetDeleted = netDeletedKeys(full.capture.liveChunks);
          const parsedFullEvents = parsePrematch(full.capture.liveChunks);
          const fullEvents = parsedFullEvents
            .filter((event) => !fullNetDeleted.has(`e|${event.id}`));
          const fullGeneratedAt = maxGenerated(full.capture.liveChunks);

          /*
           * The comparison full read blocks the cursor for its whole duration.
           * Catch the cursor up to at least the full read's newest `generated`
           * before snapshotting it: otherwise every event added in those
           * seconds looks "missing in cursor" although it is only sequential
           * shadow lag, not a merge bug.
           */
          let catchupPolls = 0;
          let catchupApplied = 0;
          const catchupStarted = Date.now();
          if (fullGeneratedAt !== null) {
            for (let attempt = 0; attempt < 4; attempt += 1) {
              const head = reader.snapshot().stateGeneratedAt;
              if (head !== null && head >= fullGeneratedAt) break;
              if (Date.now() - catchupStarted >= 15_000) break;
              const catchup = await reader.poll();
              catchupPolls += 1;
              catchupApplied += catchup.appliedThisCycle;
              deltasApplied += catchup.appliedThisCycle;
              lastRead = catchup;
              if (catchup.status === 'idle' && catchup.appliedThisCycle === 0) break;
            }
          }
          if (catchupPolls > 0) {
            writeJsonl('catchup', {
              polls: catchupPolls,
              applied: catchupApplied,
              ms: Date.now() - catchupStarted,
              fullGeneratedAt,
              cursorGeneratedAt: reader.snapshot().stateGeneratedAt,
            });
          }

          const cursorState = reader.snapshot();
          const allFullQuotes = captureToQuotes(full.capture, {
            sourceId: endpoint.venue as SourceId,
            currency: 'USD',
            commissionRate: 0,
          }).filter(
            (quote) => quote.metadata?.isLive === true && !isNetDeleted(fullNetDeleted, quote),
          );
          /*
           * A newer cursor event can explicitly suspend an outcome (`b: 1` /
           * `k <= 1`). The production parser then correctly emits no quote,
           * while the stale full read still carries the old price. Exclude
           * such full quotes only when the cursor event is genuinely newer;
           * a cursor that lost a valid market still shows up as missing.
           */
          const suppressedQuotes: string[] = [];
          const fullQuotes = allFullQuotes.filter((quote) => {
            if (!cursorSuppressesQuote(cursorState, reader, quote)) return true;
            suppressedQuotes.push(quote.externalOutcomeId);
            return false;
          });
          const fullSnapshot = snapshotFromQuotes(
            fullQuotes,
            new Set(fullEvents.map((event) => event.id)),
            generatedMap(full.capture.liveChunks),
            Date.now(),
            {
              rawMarketCount: fullEvents.reduce(
                (sum, event) => sum + Object.keys(event.markets).length,
                0,
              ),
              generatedAt: fullGeneratedAt,
            },
          );
          const cursorSnapshot = snapshotFromQuotes(
            cursorState.quotes,
            new Set(cursorState.eventIds),
            new Map(Object.entries(cursorState.generatedByEvent)),
            Date.now(),
            {
              rawMarketCount: cursorState.rawMarketCount,
              deletedEvents: new Set(cursorState.deletedEvents),
              deletedMarkets: new Set(cursorState.deletedMarkets),
              deletedSpecifiers: new Set(cursorState.deletedSpecifiers),
              expiredEvents: new Set(cursorState.expiredEvents),
              generatedAt: cursorState.stateGeneratedAt,
            },
          );
          const comparison = compareSnapshots(fullSnapshot, cursorSnapshot, {
            divergencePct: 0.5,
            venue: endpoint.venue,
            kind: 'live',
            mode: 'full-read',
            now: Date.now(),
            cursorVersion: reader.cursor(),
            deltasApplied,
          });
          const missingEventSources = comparison.events.sampleMissing.map((id) => ({
            id,
            cursorExpired: cursorState.expiredEvents.includes(id),
            cursorDeleted: cursorState.deletedEvents.includes(id),
            chunks: full.capture.liveChunks.flatMap((chunk, index) => {
              const root = chunk && typeof chunk === 'object'
                ? chunk as Record<string, unknown>
                : null;
              const events = root?.events && typeof root.events === 'object'
                ? root.events as Record<string, unknown>
                : null;
              if (!events || !(id in events)) return [];
              const event = events[id] as Record<string, unknown> | null;
              return [{
                index,
                snapshot: index < full.versionsRead,
                version: typeof root?.version === 'number' ? root.version : null,
                generated: typeof root?.generated === 'number' ? root.generated : null,
                markets: event && typeof event === 'object'
                  ? Object.keys((event.markets ?? {}) as Record<string, unknown>).length
                  : null,
              }];
            }),
          }));
          const missingQuoteSources = comparison.quotes.sampleMissing.map((key) => {
            const entry = fullSnapshot.quotes.get(key);
            const eventId = entry?.eventId ?? '';
            const rawMarketId = entry?.rawMarketId ?? null;
            const specifier = entry?.specifier ?? '';
            return {
              key,
              eventId,
              rawMarketId,
              specifier,
              cursorHasEvent: cursorState.eventIds.includes(eventId),
              cursorExpired: cursorState.expiredEvents.includes(eventId),
              cursorDeletedEvent: cursorState.deletedEvents.includes(eventId),
              cursorDeletedMarket: rawMarketId !== null
                && cursorState.deletedMarkets.includes(`${eventId}:${rawMarketId}`),
              cursorDeletedSpecifier: rawMarketId !== null
                && cursorState.deletedSpecifiers.includes(
                  `${eventId}:${rawMarketId}:${specifier}`,
                ),
              cursorGenerated: cursorState.generatedByEvent[eventId] ?? null,
              cursorMarket: (() => {
                const event = reader.debugEvent(eventId);
                const markets = event?.markets && typeof event.markets === 'object'
                  ? event.markets as Record<string, unknown>
                  : null;
                if (!markets || rawMarketId === null || !(rawMarketId in markets)) return null;
                return markets[rawMarketId];
              })(),
              chunks: full.capture.liveChunks.flatMap((chunk, index) => {
                const root = chunk && typeof chunk === 'object'
                  ? chunk as Record<string, unknown>
                  : null;
                const events = root?.events && typeof root.events === 'object'
                  ? root.events as Record<string, unknown>
                  : null;
                if (!events || !(eventId in events)) return [];
                const event = events[eventId] as Record<string, unknown> | null;
                const markets = event && typeof event === 'object'
                  ? (event.markets ?? null) as Record<string, unknown> | null
                  : null;
                return [{
                  index,
                  snapshot: index < full.versionsRead,
                  version: typeof root?.version === 'number' ? root.version : null,
                  generated: typeof root?.generated === 'number' ? root.generated : null,
                  eventNull: event === null,
                  markets: markets ? Object.keys(markets) : null,
                  marketSpecs: markets && rawMarketId !== null && rawMarketId in markets
                    ? markets[rawMarketId]
                    : null,
                }];
              }),
            };
          });
          const row = {
            at: new Date().toISOString(),
            fullDeltaHops,
            fullReadMs: Date.now() - compareStarted,
            fullPayloadBytes,
            fullChunks: full.capture.liveChunks.length,
            fullVersionsAvailable: full.versionsAvailable,
            fullVersionsRead: full.versionsRead,
            fullNotes: full.notes,
            fullQuotes: fullQuotes.length,
            fullEvents: fullEvents.length,
            fullNetDeletedEvents: parsedFullEvents.length - fullEvents.length,
            fullNetDeletedMarkets: [...fullNetDeleted]
              .filter((key) => key.startsWith('m|')).length,
            fullNetDeletedSpecifiers: [...fullNetDeleted]
              .filter((key) => key.startsWith('s|')).length,
            suppressedQuotes,
            cursorQuotes: cursorState.quotes.length,
            cursorEvents: cursorState.eventCount,
            cursorVersion: reader.cursor(),
            deltasApplied,
            catchupPolls,
            catchupApplied,
            fullGeneratedAt,
            cursorGeneratedAt: cursorState.stateGeneratedAt,
            fullSourceAge: sourceAgeStats(fullQuotes, Date.now()),
            cursorSourceAge: sourceAgeStats(cursorState.quotes, Date.now()),
            events: comparison.events,
            missingEventSources,
            quotes: comparison.quotes,
            missingQuoteSources,
            prices: {
              common: comparison.prices.common,
              changed: comparison.prices.changed,
              changedPct: comparison.prices.changedPct,
              p50AbsDiff: comparison.prices.p50AbsDiff,
              p95AbsDiff: comparison.prices.p95AbsDiff,
              maxAbsDiff: comparison.prices.maxAbsDiff,
            },
            coverage: comparison.coverage,
            freshness: comparison.freshness,
            divergence: comparison.divergence,
          };
          comparisons.push(row);
          writeJsonl('comparison', row);
        }
      } catch (error) {
        comparisonsSkipped += 1;
        writeJsonl('comparison-error', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    await sleep(Math.max(250, 1_000 - (Date.now() - cycleStarted)));
  }
} finally {
  const last = lastRead;
  const lastComparison = comparisons.at(-1) as Record<string, unknown> | undefined;
  const report = {
    testedAt: new Date().toISOString(),
    venue,
    wallMs: Date.now() - startedAt,
    durationSec,
    compareSec,
    fullDeltaHops,
    warmupSec,
    baselineAt,
    cycles,
    statuses,
    pollsWithError,
    behindCycles,
    publishedCycles,
    deltasApplied,
    cursorBytes,
    cursorLatencyMs: {
      n: cursorLatencies.length,
      p50: percentile(cursorLatencies, 0.5),
      p95: percentile(cursorLatencies, 0.95),
      max: cursorLatencies.length ? Math.max(...cursorLatencies) : null,
    },
    fullReads,
    fullBytes,
    fullSkippedPartial,
    comparisons: comparisons.length,
    comparisonsSkipped,
    lastCursor: {
      cursor: last?.cursor ?? null,
      events: last?.eventCount ?? null,
      quotes: last?.quotes.length ?? null,
      stateGeneratedAt: last?.stateGeneratedAt ?? null,
      stateAgeMs: last?.stateAgeMs ?? null,
      appliedDeltas: last?.appliedDeltas ?? null,
      deletedEventsTotal: last?.deletedEventsTotal ?? null,
      deletedMarketsTotal: last?.deletedMarketsTotal ?? null,
      expiredEventsTotal: last?.expiredEventsTotal ?? null,
      snapshotSyncs: last?.snapshotSyncs ?? null,
      snapshotEventsAdded: last?.snapshotEventsAdded ?? null,
      snapshotBytes: last?.snapshotBytes ?? null,
    },
    lastComparison,
    files: { jsonlFile, reportFile },
  };
  writeFileSync(reportFile, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
  console.log(`\n[saved] ${reportFile}`);
}
