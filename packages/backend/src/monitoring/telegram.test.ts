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
import type { ArbitrageLeg, ArbitrageOpportunity, SizeCheck, SourceId } from '../domain/types.js';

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
    effectivePrice: null,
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

/**
 * Legacy size check defaults: only the retired $1000 probe and the pre-fee
 * maximum budget. Tests override these with the cumulative-depth fields.
 */
function sizeCheck(overrides: Partial<SizeCheck> = {}): SizeCheck {
  return {
    sourceId: 'polymarket',
    probeUsd: 1000,
    probeRoiPercent: 88.88,
    probeAveragePrice: 0.1,
    priceLimit: 0.9,
    maxBudgetUsd: 2338,
    maxContractUsd: 1200,
    ...overrides,
  };
}

const baseCfg: TelegramConfig = {
  enabled: true,
  token: 'test-token',
  chatId: 'test-chat',
  minRoiPercent: 6,
  resendMinutes: 30,
  maxLegAgeSeconds: 120,
};

const venueNames = (id: string): string =>
  ({ bcgame: 'BC.Game', roobet: 'Roobet' })[id] ?? id;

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
    expect(cfg.maxLegAgeSeconds).toBe(120);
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

  it('stays top-of-book and is not replaced by the bankroll ROI', () => {
    const thinAtBankroll = opp({
      netRoiPercent: 7.5,
      sizeCheck: sizeCheck({
        budgetUsd: 100,
        bankrollRoiPercent: null,
        executableRoiPercent: 1.25,
        maxExecutableBudget: 24,
      }),
    });
    expect(alertRoi(thinAtBankroll)).toBe(7.5);
  });
});

describe('selectAlerts threshold', () => {
  const now = Date.now();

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

  it('still selects on top-of-book ROI when the executable ROI is below the threshold', () => {
    const thin = opp({
      id: 'thin',
      netRoiPercent: 7.5,
      sizeCheck: sizeCheck({
        budgetUsd: 100,
        bankrollRoiPercent: null,
        executableRoiPercent: 2.1,
        maxExecutableBudget: 30,
        maxExecutableShares: 40,
        averagePrice: 0.75,
        filledShares: 40,
        depthSufficient: false,
        liquiditySufficient: true,
      }),
    });
    const selected = selectAlerts([thin], new Map(), now, baseCfg);
    expect(selected.map((o) => o.id)).toEqual(['thin']);
  });
});

describe('selectAlerts freshness gate', () => {
  const now = Date.now();

  it('skips a leg older than maxLegAgeSeconds', () => {
    const stale = opp({ id: 'stale', netRoiPercent: 6.5, oldestLegAgeSeconds: 121 });
    expect(selectAlerts([stale], new Map(), now, baseCfg)).toHaveLength(0);
  });

  it('keeps a leg exactly at the limit', () => {
    const edge = opp({ id: 'edge', netRoiPercent: 6.5, oldestLegAgeSeconds: 120 });
    expect(selectAlerts([edge], new Map(), now, baseCfg)).toHaveLength(1);
  });

  it('skips a basket whose legs were not observed together', () => {
    const skewed = opp({ id: 'skewed', netRoiPercent: 6.5, hasTimeSkew: true });
    expect(selectAlerts([skewed], new Map(), now, baseCfg)).toHaveLength(0);
  });

  it('skips any non-fresh freshness status', () => {
    const staleSource = opp({ id: 'down', netRoiPercent: 6.5, freshnessStatus: 'stale_source_down' });
    const stale = opp({ id: 'stale', netRoiPercent: 6.5, freshnessStatus: 'stale' });
    expect(selectAlerts([staleSource, stale], new Map(), now, baseCfg)).toHaveLength(0);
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
  it('puts the stage, event and percent on the first line', () => {
    const text = formatOpportunity(opp(), venueNames);
    expect(text.split('\n')[0]).toBe('🟢 [ПРЕМАТЧ] · Team A — Team B · ≈5.90%');
    expect(text.split('\n')[0]).toContain('5.90%');
  });

  it('hides the raw URL behind a ТЫК link and shows the stake as copyable text', () => {
    const text = formatOpportunity(opp(), venueNames);
    expect(text).toContain('• BC.Game — 2.100 — <a href="https://bc.game/e/1">ТЫК</a> — ставить <code>500.00</code>');
    expect(text).toContain('• Roobet — 2.050 — <a href="https://roobet.com/e/1">ТЫК</a> — ставить <code>500.00</code>');
    // The long URL must not appear as bare text anywhere.
    expect(text).not.toMatch(/(^|[\s>])https:\/\//m);
  });

  it('marks live opportunities', () => {
    const text = formatOpportunity(opp({ isLive: true }), venueNames);
    expect(text.split('\n')[0]).toContain('[🔴 LIVE]');
    expect(text).toContain('Team A — Team B');
  });

  it('escapes markup so venue text cannot break or inject into the message', () => {
    const tricky = opp({ eventTitle: 'A <b>bold</b> vs B & C' });
    const text = formatOpportunity(tricky, venueNames);
    expect(text).toContain('A &lt;b&gt;bold&lt;/b&gt; — B &amp; C');
    expect(text).not.toContain('<b>');
  });

  it('shows the actual bankroll ROI and ignores the legacy $1000 probe', () => {
    const withCheck = opp({
      sizeCheck: sizeCheck({
        budgetUsd: 100,
        averagePrice: 0.8199,
        filledShares: 115.5,
        maxExecutableShares: 115.5,
        maxExecutableBudget: 100,
        bankrollRoiPercent: 3.87,
        executableRoiPercent: 3.87,
        depthSufficient: true,
        liquiditySufficient: true,
      }),
    });
    const line = formatOpportunity(withCheck, venueNames).split('\n').find((l) => l.startsWith('📏'));
    expect(line).toBe(
      '📏 топ стакана 5.90% → @ $100: ROI 3.87% · средняя 0.8199 · исполнено/макс. 115.50/115.50 долей',
    );
    expect(line).not.toContain('$1,000');
    expect(line).not.toContain('88.88');
  });

  it('does not repeat the top-of-book percent when the bankroll ROI matches it', () => {
    const aligned = opp({
      netRoiPercent: 3.87,
      sizeCheck: sizeCheck({
        budgetUsd: 100,
        averagePrice: 0.8199,
        filledShares: 115.5,
        maxExecutableShares: 115.5,
        bankrollRoiPercent: 3.87,
        executableRoiPercent: 3.87,
        depthSufficient: true,
        liquiditySufficient: true,
      }),
    });
    const line = formatOpportunity(aligned, venueNames).split('\n').find((l) => l.startsWith('📏'));
    expect(line).toBe('📏 @ $100: ROI 3.87% · средняя 0.8199 · исполнено/макс. 115.50/115.50 долей');
  });

  it('reports the executable size and ROI when the bankroll does not fit', () => {
    const partial = opp({
      sizeCheck: sizeCheck({
        budgetUsd: 100,
        averagePrice: 0.8125,
        filledShares: 70.5,
        maxExecutableShares: 70.5,
        maxExecutableBudget: 57.3,
        bankrollRoiPercent: null,
        executableRoiPercent: 4.21,
        depthSufficient: false,
        liquiditySufficient: true,
      }),
    });
    const line = formatOpportunity(partial, venueNames).split('\n').find((l) => l.startsWith('📏'));
    expect(line).toBe(
      '📏 топ стакана 5.90% → исполн. до $57.30: ROI 4.21% · средняя 0.8125 · исполнено/макс. 70.50/70.50 долей · банк $100 не помещается',
    );
    expect(line).not.toContain('$1,000');
  });

  it('shows both the top-of-book and executable ROI when they differ', () => {
    const thin = opp({
      netRoiPercent: 7.25,
      sizeCheck: sizeCheck({
        budgetUsd: 100,
        averagePrice: 0.78,
        filledShares: 30,
        maxExecutableShares: 30,
        maxExecutableBudget: 23.5,
        bankrollRoiPercent: null,
        executableRoiPercent: 1.4,
        depthSufficient: false,
        liquiditySufficient: true,
      }),
    });
    const text = formatOpportunity(thin, venueNames);
    const line = text.split('\n').find((l) => l.startsWith('📏'));

    expect(text.split('\n')[0]).toContain('≈7.25%');
    expect(line).toContain('топ стакана 7.25%');
    expect(line).toContain('исполн. до $23.50: ROI 1.40%');
  });

  it('shows only the max profitable budget for legacy rows without bankroll fields', () => {
    const legacy = opp({ sizeCheck: sizeCheck() });
    const line = formatOpportunity(legacy, venueNames).split('\n').find((l) => l.startsWith('📏'));

    expect(line).toBe('📏 макс. ≈ $2,338');
    expect(line).not.toContain('$1,000');
    expect(line).not.toContain('88.88');
    expect(line).not.toContain('0.1000');
  });

  it('omits the size line entirely when legacy data has neither bankroll nor a max budget', () => {
    const probeOnly = opp({
      sizeCheck: sizeCheck({ maxBudgetUsd: null, maxContractUsd: null }),
    });
    const text = formatOpportunity(probeOnly, venueNames);

    expect(text.split('\n').some((l) => l.startsWith('📏'))).toBe(false);
    expect(text).not.toContain('$1,000');
    expect(text).not.toContain('88.88');
  });

  it('omits a leg link when it is absent', () => {
    const noLink = opp({
      legs: [leg('bcgame', 'home', 2.1, null), leg('roobet', 'away', 2.05, null)],
    });
    const text = formatOpportunity(noLink, venueNames);
    expect(text).not.toContain('http');
    expect(text).not.toContain('ТЫК');
  });

  it('always warns, and says more when the rules are unconfirmed', () => {
    const confirmed = opp({ isPreliminary: false, validationStatus: 'validated' });
    const confirmedText = formatOpportunity(confirmed, venueNames);
    expect(confirmedText).toContain('⚠️ Проверьте перед ставкой.');
    expect(confirmedText).not.toContain('не подтверждены');
    expect(formatOpportunity(opp(), venueNames)).toContain('правила расчёта и размер не подтверждены');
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
