/**
 * Reads the BetBy engine payloads that the sportsbook PAGE loads itself.
 *
 * We attach to the page, let the engine hydrate, and keep the JSON responses
 * for the descriptions, prematch and live endpoints. Prematch and live books are
 * captured into separate lists and never merged. No URL is guessed and no API is
 * called by us: we parse exactly what the page received, inside the browser
 * session (so cookies, geo and headers are the visitor's own).
 */
import type { Page, Response } from 'playwright';
import type { RawQuote, SourceId } from '../domain/types.js';
import { eventsToQuotes, parseDescriptions, parsePrematch, type BetbyEvent } from './betby.js';

const DESCRIPTIONS_RE = /\/api\/v3\/descriptions\/brand\/(\d+)\/markets\/([^/?#]+)/;
const PREMATCH_RE = /\/api\/v4\/prematch\/brand\/(\d+)\/([^/?#]+)\/([^/?#]+)/;
const LIVE_RE = /\/api\/v4\/live\/brand\/(\d+)\/([^/?#]+)\/([^/?#]+)/;

export interface BetbyCapture {
  brandId: string | null;
  lang: string | null;
  /** Parsed body of the markets descriptions endpoint. */
  descriptions: unknown | null;
  prematchChunks: unknown[];
  /** In-play book chunks, kept strictly apart from the prematch chunks. */
  liveChunks: unknown[];
  /**
   * Live event id -> BetBy `generated` (epoch ms) of the chunk that last
   * carried it. Optional: when it is absent, `captureToQuotes()` derives the
   * map from `liveChunks`. The stateful cursor sets it explicitly because its
   * synthetic chunk has one `version`/`generated` for the whole merged book.
   */
  generatedByEvent?: Record<string, number>;
  /** sportId -> slug, harvested from every chunk's `sports` map. */
  sportSlugs: Record<string, string>;
  chunkCount: number;
  bytes: number;
}

export function emptyCapture(): BetbyCapture {
  return {
    brandId: null,
    lang: null,
    descriptions: null,
    prematchChunks: [],
    liveChunks: [],
    sportSlugs: {},
    chunkCount: 0,
    bytes: 0,
  };
}

export class BetbyCollector {
  readonly capture: BetbyCapture = emptyCapture();
  private readonly seen = new Set<string>();
  private pending: Array<Promise<void>> = [];

  // Several sport routes can load separate versions of the same book.
  constructor(private readonly page: Page, private readonly maxBytes = 64_000_000) {}

  attach(): void {
    this.page.on('response', this.onResponse);
  }

  detach(): void {
    this.page.off('response', this.onResponse);
  }

  private readonly onResponse = (res: Response): void => {
    const url = res.url();
    if (!DESCRIPTIONS_RE.test(url) && !PREMATCH_RE.test(url) && !LIVE_RE.test(url)) return;
    if (res.status() !== 200 || this.seen.has(url)) return;
    this.seen.add(url);
    this.pending.push(this.read(res, url));
  };

  private async read(res: Response, url: string): Promise<void> {
    try {
      const body = await res.text();
      if (!body || this.capture.bytes + body.length > this.maxBytes) {
        this.seen.delete(url);
        return;
      }
      const json: unknown = JSON.parse(body);
      this.capture.bytes += body.length;
      this.capture.chunkCount += 1;

      const match = DESCRIPTIONS_RE.exec(url) ?? PREMATCH_RE.exec(url) ?? LIVE_RE.exec(url);
      if (match) {
        this.capture.brandId ??= match[1] ?? null;
        this.capture.lang ??= match[2] ?? null;
      }

      if (DESCRIPTIONS_RE.test(url)) {
        this.capture.descriptions = json;
        return;
      }
      this.absorbSports(json);
      // Live responses are never mixed into the prematch list: the same engine
      // event id can legitimately appear in both, so they stay separate.
      if (LIVE_RE.test(url)) {
        this.capture.liveChunks.push(json);
        this.capture.generatedByEvent ??= {};
        absorbGeneratedByEvent(json, this.capture.generatedByEvent);
      } else {
        this.capture.prematchChunks.push(json);
      }
    } catch {
      this.seen.delete(url);
      // Body unreadable or not JSON: ignore, another chunk may still parse.
    }
  }

  private absorbSports(json: unknown): void {
    absorbSports(json, this.capture);
  }

  /** Resolve once every in-flight body read has settled. */
  async drain(): Promise<void> {
    const pending = this.pending;
    this.pending = [];
    await Promise.allSettled(pending);
  }
}

/** sportId -> slug from any chunk that carries a `sports` map. */
export function absorbSports(json: unknown, capture: BetbyCapture): void {
  if (!json || typeof json !== 'object') return;
  const sports = (json as Record<string, unknown>).sports;
  if (!sports || typeof sports !== 'object') return;
  for (const [id, value] of Object.entries(sports as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const s = value as Record<string, unknown>;
    const slug = typeof s.slug === 'string' ? s.slug : typeof s.name === 'string' ? s.name : null;
    if (slug) capture.sportSlugs[id] = slug;
  }
}

/**
 * Record the BetBy `generated` of every live event carried by one chunk.
 * `generated` is the venue's own chunk timestamp (epoch ms); when it is not a
 * number the event is left without a source timestamp rather than inventing
 * one from our clock.
 */
export function absorbGeneratedByEvent(
  json: unknown,
  target: Record<string, number>,
): void {
  if (!json || typeof json !== 'object') return;
  const root = json as Record<string, unknown>;
  const generated = root.generated;
  if (typeof generated !== 'number' || !Number.isFinite(generated) || generated <= 0) return;
  const events = root.events;
  if (!events || typeof events !== 'object' || Array.isArray(events)) return;
  for (const [id, event] of Object.entries(events as Record<string, unknown>)) {
    if (event === null) continue;
    target[id] = Math.max(target[id] ?? 0, generated);
  }
}

/** Derive event -> chunk `generated` for a live capture that did not track it. */
function deriveGeneratedByEvent(chunks: readonly unknown[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== 'object') continue;
    const root = chunk as Record<string, unknown>;
    const generated = root.generated;
    if (typeof generated !== 'number' || !Number.isFinite(generated) || generated <= 0) continue;
    const events = root.events;
    if (!events || typeof events !== 'object' || Array.isArray(events)) continue;
    for (const [id, event] of Object.entries(events as Record<string, unknown>)) {
      if (event === null) continue;
      out.set(id, Math.max(out.get(id) ?? 0, generated));
    }
  }
  return out;
}

export interface BetbyQuoteContext {
  sourceId: SourceId;
  currency: string;
  commissionRate: number;
}

/** Turn a capture into quotes. Returns [] when nothing usable was captured. */
export function captureToQuotes(capture: BetbyCapture, ctx: BetbyQuoteContext): RawQuote[] {
  if (!capture.descriptions) return [];
  if (capture.prematchChunks.length === 0 && capture.liveChunks.length === 0) return [];

  const descriptions = parseDescriptions(capture.descriptions);

  const resolveSlugs = (events: BetbyEvent[]): void => {
    for (const event of events) {
      if (event.sportSlug === null) {
        const slug = capture.sportSlugs[event.sportId];
        if (slug) event.sportSlug = slug;
      }
    }
  };

  // Prematch and live are parsed as two independent books. `parsePrematch`
  // merges by engine event id, so a live event that shares an id with a
  // prematch event would otherwise absorb prematch markets (or vice versa).
  const prematchEvents = parsePrematch(capture.prematchChunks);
  const liveEvents = parsePrematch(capture.liveChunks);
  resolveSlugs(prematchEvents);
  resolveSlugs(liveEvents);

  /*
   * A stateful cursor capture sets `generatedByEvent` explicitly: its single
   * synthetic chunk only carries the newest `generated`, which must not be
   * stamped onto events that the venue last mentioned minutes ago. The plain
   * full read has no map and derives it from its real snapshot chunks.
   */
  const liveGeneratedByEvent = capture.generatedByEvent !== undefined
    ? new Map(Object.entries(capture.generatedByEvent))
    : deriveGeneratedByEvent(capture.liveChunks);

  return [
    ...eventsToQuotes(prematchEvents, descriptions, {
      sourceId: ctx.sourceId,
      currency: ctx.currency,
      commissionRate: ctx.commissionRate,
      sportSlugs: capture.sportSlugs,
    }),
    ...eventsToQuotes(liveEvents, descriptions, {
      sourceId: ctx.sourceId,
      currency: ctx.currency,
      commissionRate: ctx.commissionRate,
      sportSlugs: capture.sportSlugs,
      isLive: true,
      generatedByEvent: liveGeneratedByEvent,
    }),
  ];
}
