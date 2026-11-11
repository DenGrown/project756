import { config } from '../config.js';
import { log } from '../monitoring/logger.js';
import { getDb } from '../db/index.js';
import {
  applyPolymarketSportsFrames,
  type PolymarketSportsApplyResult,
} from './polymarketSportsApply.js';
import type { PolymarketSportsFrame } from './polymarketSports.js';
import {
  PolymarketSportsWsClient,
  type PolymarketSportsWsHealth,
} from './polymarketSportsWs.js';
import { syncPolymarketGammaCatalog } from './gammaCatalog.js';

/**
 * Process-wide lifecycle for the read-only Polymarket status layer.
 *
 * Both the Gamma catalogue sync and the sports socket are gated by
 * EVENT_STATUS_ENABLED; the socket additionally needs
 * POLYMARKET_SPORTS_WS_ENABLED. Nothing here is imported by the matcher, the
 * engine, `eligibleSportQuote` or the existing `isLive` flag.
 */

let client: PolymarketSportsWsClient | null = null;
let gammaTimer: NodeJS.Timeout | null = null;
let gammaSyncInFlight = false;
let initialGammaSyncDone = false;
let pendingFrames: PolymarketSportsFrame[] = [];
let started = false;
let lastGammaSyncAt: string | null = null;
let lastGammaSyncError: string | null = null;
let lastApply: PolymarketSportsApplyResult | null = null;

export interface PolymarketStatusServiceStatus {
  /** EVENT_STATUS_ENABLED gate. */
  enabled: boolean;
  /** POLYMARKET_SPORTS_WS_ENABLED gate. */
  wsEnabled: boolean;
  started: boolean;
  health: PolymarketSportsWsHealth;
  lastGammaSyncAt: string | null;
  lastGammaSyncError: string | null;
  lastApply: PolymarketSportsApplyResult | null;
}

function disabledHealth(): PolymarketSportsWsHealth {
  return {
    enabled: false,
    url: config.eventStatus.polymarketSportsWs.url,
    state: 'disabled',
    connected: false,
    lastConnectedAt: null,
    lastMessageAt: null,
    lastPingAt: null,
    lastPongAt: null,
    lastError: null,
    reconnects: 0,
    framesReceived: 0,
  };
}

export function polymarketStatusServiceStatus(): PolymarketStatusServiceStatus {
  return {
    enabled: config.eventStatus.enabled,
    wsEnabled: config.eventStatus.polymarketSportsWs.enabled,
    started,
    health: client?.status() ?? disabledHealth(),
    lastGammaSyncAt,
    lastGammaSyncError,
    lastApply,
  };
}

async function runGammaSync(): Promise<void> {
  if (gammaSyncInFlight) return;
  gammaSyncInFlight = true;
  try {
    const result = await syncPolymarketGammaCatalog(getDb(), new Date());
    lastGammaSyncAt = new Date().toISOString();
    lastGammaSyncError = null;
    log.info('status', 'Gamma esports catalogue mapped', result);
  } catch (error) {
    lastGammaSyncError = error instanceof Error ? error.message : 'unknown Gamma error';
    log.warn('status', 'Gamma esports catalogue sync failed', { error: lastGammaSyncError });
  } finally {
    gammaSyncInFlight = false;
  }
}

function applyFrames(frames: readonly PolymarketSportsFrame[]): void {
  try {
    lastApply = applyPolymarketSportsFrames(frames, getDb(), new Date());
    log.debug('status', 'Polymarket sports frames applied', lastApply);
  } catch (error) {
    log.warn('status', 'Failed to apply Polymarket sports frames', error);
  }
}

export function startPolymarketStatusService(): void {
  if (started || !config.eventStatus.enabled) return;
  started = true;

  // The catalogue is useful even while the socket flag is off: it is the only
  // place a gameId gets a canonical fixture and a scheduled start time. The
  // first socket frames are buffered until it has been applied once.
  void runGammaSync().finally(() => {
    initialGammaSyncDone = true;
    if (pendingFrames.length > 0) {
      const frames = pendingFrames;
      pendingFrames = [];
      applyFrames(frames);
    }
  });
  const intervalMs = config.eventStatus.gammaCatalog.syncIntervalMs;
  if (intervalMs > 0) {
    gammaTimer = setInterval(() => void runGammaSync(), intervalMs);
    gammaTimer.unref?.();
  }

  if (!config.eventStatus.polymarketSportsWs.enabled) {
    log.info('status', 'Polymarket sports WebSocket disabled (POLYMARKET_SPORTS_WS_ENABLED=false)');
    return;
  }

  client = new PolymarketSportsWsClient({
    url: config.eventStatus.polymarketSportsWs.url,
    enabled: true,
    onFrames: (frames) => {
      if (!initialGammaSyncDone) {
        // Bounded: a broken catalogue must not turn into an unbounded buffer.
        if (pendingFrames.length < 5000) pendingFrames.push(...frames);
        return;
      }
      applyFrames(frames);
    },
    onError: (error) => log.debug('status', 'Polymarket sports WebSocket error', { error: error.message }),
    reconnectBaseMs: config.eventStatus.polymarketSportsWs.reconnectBaseMs,
    reconnectMaxMs: config.eventStatus.polymarketSportsWs.reconnectMaxMs,
    pingTimeoutMs: config.eventStatus.polymarketSportsWs.pingTimeoutMs,
  });
  client.start();
  log.info('status', 'Polymarket sports WebSocket started', {
    url: config.eventStatus.polymarketSportsWs.url,
  });
}

export function stopPolymarketStatusService(): void {
  if (gammaTimer) clearInterval(gammaTimer);
  gammaTimer = null;
  client?.stop();
  client = null;
  pendingFrames = [];
  initialGammaSyncDone = false;
  started = false;
}
