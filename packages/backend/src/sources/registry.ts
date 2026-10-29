import type { SourceHealth, SourceId } from '../domain/types.js';
import type { SourceAdapter } from './types.js';
import { PolymarketAdapter } from './polymarket.js';
import { KalshiAdapter } from './kalshi.js';
import { GamdomAdapter } from './gamdom.js';
import { OlimpbetAdapter } from './olimpbet.js';
import { CloudbetAdapter } from './cloudbet.js';
import { OneWinAdapter } from './onewin.js';
import { StakeAdapter } from './stake.js';
import { PariAdapter } from './pari.js';
import { ShuffleAdapter } from './shuffle.js';
import { FonbetAdapter } from './fonbet.js';
import { WinlineAdapter } from './winline.js';
import { CsgoPositiveAdapter } from './csgopositive.js';
import { BROWSER_SOURCES, BrowserSessionAdapter } from './browserSession.js';
import { DISCONNECTED_SOURCES, DisconnectedSourceAdapter } from './unsupported.js';
import { config } from '../config.js';

/**
 * Every venue the system knows about, connected or not.
 *
 * The registry is the single source of truth for what exists. Adapters that
 * cannot reach an official endpoint are still listed here with an explicit
 * reason, so the UI never silently omits a requested source.
 */
function buildAdapters(): SourceAdapter[] {
  const list: SourceAdapter[] = [
    new PolymarketAdapter(),
    new KalshiAdapter(),
    new GamdomAdapter(),
    new CloudbetAdapter(),
    new OneWinAdapter(),
    new StakeAdapter(),
    new OlimpbetAdapter(),
    new PariAdapter(),
    new ShuffleAdapter(),
    new FonbetAdapter(),
    new WinlineAdapter(),
    new CsgoPositiveAdapter(),
  ];

  // Books we read from their own website via a browser session.
  for (const spec of BROWSER_SOURCES) {
    list.push(new BrowserSessionAdapter(spec.id, spec.venue, spec.name));
  }

  for (const spec of DISCONNECTED_SOURCES) {
    // Gamdom now has a dedicated adapter above; never register a second one.
    if (list.some((adapter) => adapter.id === spec.id)) continue;
    list.push(new DisconnectedSourceAdapter(spec));
  }

  return list;
}

export class SourceRegistry {
  private readonly adapters: SourceAdapter[];
  private readonly health = new Map<SourceId, SourceHealth>();
  private readonly lastPolledAt = new Map<SourceId, number>();

  constructor() {
    this.adapters = buildAdapters();
    for (const adapter of this.adapters) {
      this.health.set(adapter.id, {
        sourceId: adapter.id,
        displayName: adapter.displayName,
        kind: adapter.kind,
        status: adapter.officiallySupported ? 'degraded' : 'disconnected',
        statusReason:
          adapter.kind === 'browser_session'
            ? config.enabledSources.includes(adapter.id)
              ? 'Browser session is enabled; waiting for its first scrape.'
              : 'Not enabled in ENABLED_SOURCES; browser scraper is available.'
            : adapter.officiallySupported
              ? 'Not polled yet.'
              : 'No official odds API available.',
        officiallyConnected: false,
        lastFetchAt: null,
        lastSuccessAt: null,
        latencyMs: null,
        quotesLastRun: 0,
        errorCount: 0,
        lastError: null,
        isDemo: false,
        baseUrl: adapter.baseUrl,
        docsUrl: adapter.docsUrl,
      });
    }
  }

  all(): SourceAdapter[] {
    return [...this.adapters];
  }

  get(id: SourceId): SourceAdapter | undefined {
    return this.adapters.find((a) => a.id === id);
  }

  /** Human-readable name for a source id. */
  displayName(id: SourceId): string {
    return this.get(id)?.displayName ?? id;
  }

  isEnabled(id: SourceId): boolean {
    return (config.enabledSources as readonly string[]).includes(id);
  }

  /**
   * Only adapters that are enabled AND can legitimately reach a venue.
   * `force` ignores the per-source minimum interval (used for manual runs).
   */
  pollable(force = false): SourceAdapter[] {
    return this.adapters.filter((a) => {
      if (!this.isEnabled(a.id)) return false;
      // Browser-session scrapers are pollable even though they are not
      // official APIs; they carry their own reachability via fetchQuotes.
      const usable = a.officiallySupported || a.kind === 'browser_session';
      return usable && (force || !this.isRateLimited(a.id));
    });
  }

  isRateLimited(id: SourceId): boolean {
    const last = this.lastPolledAt.get(id);
    return last !== undefined && Date.now() - last < config.scheduler.minSourceIntervalMs;
  }

  markPolled(id: SourceId): void {
    this.lastPolledAt.set(id, Date.now());
  }

  updateHealth(id: SourceId, patch: Partial<SourceHealth>): void {
    const current = this.health.get(id);
    if (!current) return;
    this.health.set(id, { ...current, ...patch, sourceId: id });
  }

  getHealth(id: SourceId): SourceHealth | undefined {
    return this.health.get(id);
  }

  /** All sources, live ones first, then unavailable. */
  allHealth(): SourceHealth[] {
    const rank: Record<string, number> = {
      connected: 0,
      degraded: 1,
      disconnected: 2,
    };
    return [...this.health.values()].sort(
      (a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || a.sourceId.localeCompare(b.sourceId),
    );
  }
}
