import { describe, it, expect } from 'vitest';
import {
  alertRoi,
  formatOpportunity,
  loadTelegramConfig,
  notifyArbitrage,
  selectAlerts,
  sendAlert,
  type TelegramConfig,
} from './telegram.js';
import type { ArbitrageLeg, ArbitrageOpportunity, SourceId } from '../domain/types.js';

function leg(
  sourceId: SourceId,
  outcomeLabel: string,
  price: number,
  eventUrl: string | null,
): ArbitrageLeg {
  return {
    sourceId,
    outcomeId: `${sourceId}:${outcomeLabel}`,
    outcomeLabel,
    side: 'yes',
    quote: price,
    oddsType: 'decimal',
    decimalOdds: price,
    contractPrice: null,
    stake: 500,
    commissionRate: 0,
    liquidity: 10_000,
    volumeUsd: null,
    executionBlocked: false,
    observedAt: '2026-10-21T19:40:00.000Z',
    isDemo: false,
    eventUrl,
    selectionReason: 'Best price.',
  };
}

function opp(overrides: Partial<ArbitrageOpportunity> = {}): ArbitrageOpportunity {
  return {
    id: 'arb-1',
    canonicalEventId: 'evt-1',
    eventTitle: 'Team A vs Team B',
    sport: 'soccer',
    startTime: '2026-10-21T19:45:00.000Z',
    marketType: 'match_winner',
    line: null,
    legs: [
      leg('bcgame', 'home', 2.1, 'https://bc.game/e/1'),
      leg('roobet', 'away', 2.05, 'https://roobet.com/e/1'),
    ],
    impliedProbabilitySum: 0.95,
    grossRoiPercent: 6.43,
    netRoiPercent: 5.9,
    isPreliminary: true,
    isLive: false,
    executable: true,
    currency: 'USD',
    budgetUsed: 1000,
    theoreticalPayout: 1050,
    theoreticalProfit: 50,
    roundedProfit: null,
    freshnessStatus: 'fresh',
    validationStatus: 'unverified',
    confidence: 0.9,
    oldestLegAgeSeconds: 5,
    hasTimeSkew: false,
    isDemo: false,
    detectedAt: '2026-10-21T19:40:00.000Z',
    updatedAt: '2026-10-21T19:40:00.000Z',
    notes: [],
    ...overrides,
  };
}

const baseCfg: TelegramConfig = {
  enabled: true,
  token: 'test-token',
  chatId: 'test-chat',
  minRoiPercent: 6,
  resendMinutes: 30,
  alertNonExecutable: false,
};

const venueNames = (id: string): string =>
  ({ bcgame: 'BC.Game', roobet: 'Roobet', polymarket: 'Polymarket', duel: 'Duel.com' })[id] ?? id;

describe('loadTelegramConfig', () => {
  it('defaults to enabled only when a token and chat are both set', () => {
    expect(loadTelegramConfig({}).enabled).toBe(false);
    expect(loadTelegramConfig({ TELEGRAM_BOT_TOKEN: 't' }).enabled).toBe(false);
    const full = loadTelegramConfig({ TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: 'c' });
    expect(full.enabled).toBe(true);
    expect(full.token).toBe('t');
    expect(full.chatId).toBe('c');
  });

  it('applies the documented defaults for the threshold and resend window', () => {
    const cfg = loadTelegramConfig({});
    expect(cfg.minRoiPercent).toBe(6);
    expect(cfg.resendMinutes).toBe(30);
  });

  it('lets TELEGRAM_ENABLED override the token/chat inference', () => {
    const disabled = loadTelegramConfig({
      TELEGRAM_ENABLED: 'false',
      TELEGRAM_BOT_TOKEN: 't',
      TELEGRAM_CHAT_ID: 'c',
    });
    expect(disabled.enabled).toBe(false);
  });
});

describe('alertRoi', () => {
  it('prefers the fee-adjusted net ROI and falls back to gross', () => {
    expect(alertRoi(opp({ netRoiPercent: 3.25, grossRoiPercent: 9 }))).toBe(3.25);
    expect(alertRoi(opp({ netRoiPercent: null, grossRoiPercent: 9 }))).toBe(9);
  });
});

describe('selectAlerts threshold', () => {
  const now = Date.now();

  it('skips a row whose venue cannot be traded from this region', () => {
    const blocked = opp({ id: 'blocked', netRoiPercent: 9, executable: false });
    const clean = opp({ id: 'clean', netRoiPercent: 7, executable: true });
    expect(selectAlerts([blocked, clean], new Map(), now, baseCfg).map((o) => o.id)).toEqual(['clean']);
  });

  it('sends a blocked row only when explicitly allowed', () => {
    const blocked = opp({ id: 'blocked', netRoiPercent: 9, executable: false });
    const cfg = { ...baseCfg, alertNonExecutable: true };
    expect(selectAlerts([blocked], new Map(), now, cfg).map((o) => o.id)).toEqual(['blocked']);
  });

  it('ignores 5.9% and selects 6.0%', () => {
    const low = opp({ id: 'low', netRoiPercent: 5.9, grossRoiPercent: 20 });
    const high = opp({ id: 'high', netRoiPercent: 6.0, grossRoiPercent: 1 });
    const selected = selectAlerts([low, high], new Map(), now, baseCfg);
    expect(selected.map((o) => o.id)).toEqual(['high']);
  });

  it('falls back to gross ROI when net is unknown', () => {
    const low = opp({ id: 'low', netRoiPercent: null, grossRoiPercent: 5.99 });
    const high = opp({ id: 'high', netRoiPercent: null, grossRoiPercent: 6.0 });
    const selected = selectAlerts([low, high], new Map(), now, baseCfg);
    expect(selected.map((o) => o.id)).toEqual(['high']);
  });

  it('sorts the selection by ROI descending', () => {
    const a = opp({ id: 'a', netRoiPercent: 7 });
    const b = opp({ id: 'b', netRoiPercent: 12 });
    const c = opp({ id: 'c', netRoiPercent: 9 });
    const selected = selectAlerts([a, b, c], new Map(), now, baseCfg);
    expect(selected.map((o) => o.id)).toEqual(['b', 'c', 'a']);
  });
});

describe('selectAlerts de-duplication', () => {
  const now = 1_700_000_000_000;
  const roiChanged = opp({ id: 'arb-1', netRoiPercent: 8 });

  it('does not re-send the same opportunity in the same minute', () => {
    const sent = new Map([['arb-1', { at: now - 30_000, roi: 6 }]]);
    expect(selectAlerts([roiChanged], sent, now, baseCfg)).toHaveLength(0);
  });

  it('re-sends after resendMinutes only when the ROI moved by at least 1pp', () => {
    const resendMs = baseCfg.resendMinutes * 60_000;
    const moved = new Map([['arb-1', { at: now - resendMs - 1, roi: 6 }]]);
    const unchanged = new Map([['arb-1', { at: now - resendMs - 1, roi: 7.5 }]]);

    expect(selectAlerts([roiChanged], moved, now, baseCfg)).toHaveLength(1);
    expect(selectAlerts([roiChanged], unchanged, now, baseCfg)).toHaveLength(0);
  });
});

describe('formatOpportunity', () => {
  it('includes venue names, both prices, both links and the warning line', () => {
    const text = formatOpportunity(opp(), venueNames);
    expect(text).toContain('BC.Game');
    expect(text).toContain('Roobet');
    expect(text).toContain('2.100');
    expect(text).toContain('2.050');
    expect(text).toContain('https://bc.game/e/1');
    expect(text).toContain('https://roobet.com/e/1');
    expect(text).toContain('⚠');
    expect(text).toContain('6.43%');
    expect(text).toContain('net 5.90%');
  });

  it('marks live opportunities and joins the teams with a dash', () => {
    const text = formatOpportunity(opp({ isLive: true }), venueNames);
    expect(text).toContain('LIVE');
    expect(text).toContain('Team A — Team B');
  });

  it('names the region-restricted venue when the row cannot be executed', () => {
    const blocked = opp({
      executable: false,
      legs: [
        { ...leg('polymarket', 'away', 0.38, null), executionBlocked: true },
        leg('duel', 'home', 1.67, null),
      ],
    });
    const text = formatOpportunity(blocked, venueNames);
    expect(text).toContain('⛔');
    expect(text).toContain('Polymarket');
  });

  it('omits a leg link when it is absent', () => {
    const noLink = opp({
      legs: [leg('bcgame', 'home', 2.1, null), leg('roobet', 'away', 2.05, null)],
    });
    const text = formatOpportunity(noLink, venueNames);
    expect(text).not.toContain('http');
  });

  it('keeps the warning only while the result is unconfirmed', () => {
    const confirmed = opp({ isPreliminary: false, validationStatus: 'validated' });
    expect(formatOpportunity(confirmed, venueNames)).not.toContain('⚠');
  });
});

describe('sendAlert', () => {
  const okResponse = (ok: boolean): typeof fetch =>
    (async () => ({ json: async () => ({ ok }) })) as unknown as typeof fetch;

  it('returns true when Telegram answers ok:true', async () => {
    const ok = await sendAlert('hi', baseCfg, okResponse(true));
    expect(ok).toBe(true);
  });

  it('returns false and does not throw when Telegram answers ok:false', async () => {
    await expect(sendAlert('hi', baseCfg, okResponse(false))).resolves.toBe(false);
  });

  it('returns false and does not throw when the request rejects', async () => {
    const failing = (async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;
    await expect(sendAlert('hi', baseCfg, failing)).resolves.toBe(false);
  });

  it('returns false without a token or chat', async () => {
    await expect(
      sendAlert('hi', { ...baseCfg, token: null }, okResponse(true)),
    ).resolves.toBe(false);
  });
});

describe('notifyArbitrage', () => {
  it('returns 0 and never calls fetch when disabled', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return { json: async () => ({ ok: true }) };
    }) as unknown as typeof fetch;

    const delivered = await notifyArbitrage([opp()], {
      cfg: { ...baseCfg, enabled: false },
      sent: new Map(),
      fetchImpl,
    });
    expect(delivered).toBe(0);
    expect(calls).toBe(0);
  });

  it('returns 0 and never calls fetch when the token/chat are missing', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return { json: async () => ({ ok: true }) };
    }) as unknown as typeof fetch;

    const delivered = await notifyArbitrage([opp()], {
      cfg: { ...baseCfg, token: null, chatId: null },
      sent: new Map(),
      fetchImpl,
    });
    expect(delivered).toBe(0);
    expect(calls).toBe(0);
  });

  it('sends, records the opportunity, and de-duplicates the next cycle', async () => {
    const sent = new Map<string, { at: number; roi: number }>();
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return { json: async () => ({ ok: true }) };
    }) as unknown as typeof fetch;

    const now = Date.now();
    const attractive = opp({ netRoiPercent: 6.5 });
    const first = await notifyArbitrage([attractive], { cfg: baseCfg, sent, fetchImpl, now });
    expect(first).toBe(1);
    expect(calls).toBe(1);
    expect(sent.get('arb-1')).toEqual({ at: now, roi: 6.5 });

    const second = await notifyArbitrage([attractive], { cfg: baseCfg, sent, fetchImpl, now: now + 60_000 });
    expect(second).toBe(0);
    expect(calls).toBe(1);
  });
});
