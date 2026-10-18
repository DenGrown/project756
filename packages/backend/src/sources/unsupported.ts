import type { RawQuote, SourceHealth, SourceId } from '../domain/types.js';
import type { SourceAdapter } from './types.js';

/**
 * Adapter shell for venues that expose no official, permitted odds API.
 *
 * These are NOT dummy endpoints. `fetchQuotes` always throws, so the pipeline
 * can never mistake this adapter for a working integration. The source is
 * still registered and still reported by /api/sources, so the operator can see
 * exactly why it contributes nothing and what would be required to enable it.
 *
 * Deliberately absent: scraping. Bypassing a venue's login, bot protection or
 * rate limits violates their terms and would put the operator's account and
 * the integrity of the screener at risk.
 */
export interface DisconnectedSourceSpec {
  id: SourceId;
  displayName: string;
  kind: 'bookmaker' | 'exchange' | 'casino' | 'browser_session';
  /** Public site, for reference. */
  site: string;
  /** Exact, honest statement of why there is no integration. */
  reason: string;
  /** What would actually be required to connect this source legitimately. */
  requirements: string;
}

export class DisconnectedSourceAdapter implements SourceAdapter {
  readonly officiallySupported = false;
  readonly docsUrl = null;
  readonly baseUrl = null;
  readonly currency = 'USD';
  readonly commissionRate = 0;
  readonly priceSide = 'ask' as const;

  constructor(readonly spec: DisconnectedSourceSpec) {}

  get id(): SourceId {
    return this.spec.id;
  }
  get displayName(): string {
    return this.spec.displayName;
  }
  get kind(): 'bookmaker' | 'exchange' | 'casino' | 'browser_session' {
    return this.spec.kind;
  }
  get accessNote(): string {
    return `${this.spec.reason} Required to enable: ${this.spec.requirements}`;
  }

  async fetchQuotes(): Promise<RawQuote[]> {
    throw new Error(
      `${this.displayName}: no official odds API available. ${this.spec.reason}`,
    );
  }

  async checkConnection(now: Date): Promise<SourceHealth> {
    return {
      sourceId: this.id,
      displayName: this.displayName,
      kind: this.kind,
      status: 'disconnected',
      statusReason: this.spec.reason,
      officiallyConnected: false,
      lastFetchAt: null,
      lastSuccessAt: null,
      latencyMs: null,
      quotesLastRun: 0,
      errorCount: 0,
      lastError: null,
      isDemo: false,
      baseUrl: this.spec.site,
      docsUrl: null,
    };
  }
}

/**
 * Access reality for the requested venues, as verified while building this.
 * Each entry states the actual blocker rather than a vague "not integrated".
 */
export const DISCONNECTED_SOURCES: DisconnectedSourceSpec[] = [
  {
    id: 'pinnacle',
    displayName: 'Pinnacle',
    kind: 'bookmaker',
    site: 'https://www.pinnacle.com',
    reason:
      'Pinnacle operates an API but it is restricted to approved partners/affiliates. There is no public signup and no unauthenticated odds endpoint.',
    requirements:
      'A signed partner agreement plus issued API credentials, or a licensed third-party odds feed.',
  },
  {
    id: 'bcgame',
    displayName: 'BC.Game',
    kind: 'casino',
    site: 'https://bc.game',
    reason:
      'Crypto casino/sportsbook with no public, documented odds API for third parties. Verified: no developer portal is published.',
    requirements: 'Commercial data agreement with BC.Game, or an official feed provider.',
  },
  {
    id: 'gamdom',
    displayName: 'Gamdom',
    kind: 'casino',
    site: 'https://gamdom.com',
    reason:
      'No public or documented odds API. Any programmatic access would require reverse-engineering the private client API, which violates their terms.',
    requirements: 'Written permission and official API documentation from Gamdom.',
  },
  {
    id: 'riobet',
    displayName: 'Riobet',
    kind: 'casino',
    site: 'https://riobet.com',
    reason:
      'No public odds API for third-party use. The only discoverable endpoints are internal to their own front-end.',
    requirements: 'Official partner API access granted by Riobet.',
  },
  {
    id: 'duel',
    displayName: 'Duel.com',
    kind: 'casino',
    site: 'https://duel.com',
    reason:
      'No public odds API published. Undocumented internal endpoints are not a permitted integration path.',
    requirements: 'Partner agreement and documented API access.',
  },
  {
    id: 'roobet',
    displayName: 'Roobet',
    kind: 'casino',
    site: 'https://roobet.com',
    reason:
      'No public odds API for third-party consumption. Internal websocket traffic is not an authorised interface.',
    requirements: 'Commercial licence and an official feed from Roobet.',
  },
  {
    id: 'vbet',
    displayName: 'VBet',
    kind: 'casino',
    site: 'https://vbet.com',
    reason:
      'No publicly documented odds API available to third parties.',
    requirements: 'Formal API agreement with VBet.',
  },
];