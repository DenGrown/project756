import type { ArbitrageLeg, ArbitrageOpportunity } from '../../../packages/frontend/src/api';

const VENUE_PAIRS: Array<[string, string, string, string]> = [
  ['1win', 'polymarket', 'decimal', 'contract_price'],
  ['betboom', 'kalshi', 'decimal', 'contract_price'],
  ['pinnacle', 'polymarket', 'decimal', 'contract_price'],
  ['fonbet', '1win', 'decimal', 'decimal'],
  ['stake', 'polymarket', 'decimal', 'contract_price'],
  ['bcgame', 'kalshi', 'decimal', 'contract_price'],
  ['winline', 'polymarket', 'decimal', 'contract_price'],
  ['pari', 'betboom', 'decimal', 'decimal'],
  ['pari', 'unknownbook', 'decimal', 'decimal'],
];

const GAMES = ['cs2', 'dota-2', 'lol', 'valorant'];
const SPORTS = ['esports'];
const TITLES = [
  'Natus Vincere vs Team Spirit вЂ” Grand Final (BO5)',
  'G2 Esports vs FaZe Clan вЂ” Upper Bracket Final',
  'Team Liquid vs OG вЂ” Group Stage, Map 2',
  'T1 vs Gen.G вЂ” LCK Summer Playoffs',
  'Vitality vs MOUZ вЂ” IEM Cologne, Semi-final',
  'Cloud9 vs Astralis вЂ” BLAST Premier Fall',
];

function isoOffset(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

function makeLeg(index: number, sourceId: string, oddsType: string): ArbitrageLeg {
  const contract = oddsType === 'contract_price';
  const quote = contract ? 0.48 + (index % 7) * 0.005 : 1.92 + (index % 11) * 0.01;
  return {
    sourceId,
    esportsGame: GAMES[index % GAMES.length] ?? 'cs2',
    outcomeId: `${sourceId}-outcome-${index}`,
    outcomeLabel: index % 2 === 0 ? 'Team A' : 'Team B',
    side: index % 2 === 0 ? 'yes' : 'no',
    quote,
    oddsType: contract ? 'contract_price' : 'decimal',
    decimalOdds: contract ? null : quote,
    contractPrice: contract ? quote : null,
    stake: 52.4,
    currency: sourceId === 'polymarket' || sourceId === 'kalshi' ? 'USD' : 'USD',
    stakeNative: 52.4,
    commissionRate: contract ? 0.01 : 0,
    liquidity: 1200,
    volumeUsd: contract ? 125_000 : null,
    effectivePrice: contract ? quote + 0.002 : null,
    askLevels: contract
      ? [
          { price: quote, size: 220 },
          { price: quote + 0.003, size: 500 },
        ]
      : null,
    observedAt: isoOffset(-(index % 4) * 1000),
    isDemo: false,
    selectionReason: 'best price',
    eventUrl: `https://example.invalid/event/${index}`,
  };
}

export function makeOpportunity(index: number): ArbitrageOpportunity {
  const pair = VENUE_PAIRS[index % VENUE_PAIRS.length]!;
  const legs = [
    makeLeg(index, pair[0], pair[2]),
    makeLeg(index + 1, pair[1], pair[3]),
  ];
  const net = 1.7 + (index % 13) * 0.13;
  return {
    id: `mock-opportunity-${index}`,
    canonicalEventId: `mock-event-${index}`,
    eventTitle: `${TITLES[index % TITLES.length]} #${index + 1}`,
    sport: SPORTS[0]!,
    startTime: isoOffset(45 * 60_000 + (index % 12) * 15 * 60_000),
    marketType: index % 3 === 0 ? 'match_winner_no_draw' : 'match_winner',
    line: index % 5 === 0 ? 2 : null,
    legs,
    sizeCheck: index % 3 === 0
      ? {
          sourceId: pair[1],
          probeUsd: 200,
          probeRoiPercent: net - 0.2,
          probeAveragePrice: 0.49,
          priceLimit: 0.55,
          maxBudgetUsd: 4000,
          maxContractUsd: 3800,
          budgetUsd: 1000,
          topAskPrice: 0.49,
          topAskSize: 900,
          averagePrice: 0.495,
          allInAveragePrice: 0.5,
          filledShares: 2000,
          contractCostUsd: 1000,
          feeUsd: 10,
          maxExecutableShares: 2400,
          maxExecutableBudget: 1200,
          depthSufficient: true,
          liquiditySufficient: true,
          bankrollRoiPercent: net - 0.4,
          executableRoiPercent: net - 0.1,
          depthCapped: false,
          reason: null,
          contractPayout: 1,
          takerFeeRate: 0.01,
          otherCostPerPayout: 0.5,
          otherStakePerShare: 0.5,
          maxSharesByOtherLegs: 5000,
        }
      : null,
    impliedProbabilitySum: 0.98,
    grossRoiPercent: net + 0.3,
    netRoiPercent: net,
    isPreliminary: false,
    marketKey: `mock-market-${index}`,
    isLive: false,
    currency: 'USD',
    budgetUsed: 1000,
    theoreticalPayout: 1049,
    theoreticalProfit: net * 10,
    roundedProfit: net * 10,
    freshnessStatus: 'fresh',
    validationStatus: 'candidate',
    confidence: 0.9,
    oldestLegAgeSeconds: index % 4,
    hasTimeSkew: false,
    isDemo: false,
    detectedAt: isoOffset(-(90_000 + index * 1000)),
    lastSeenAt: isoOffset(-(index % 5) * 1000),
    updatedAt: isoOffset(-(index % 5) * 1000),
    notes: [],
  };
}

export function makeOpportunities(count: number): ArbitrageOpportunity[] {
  return Array.from({ length: count }, (_, index) => makeOpportunity(index));
}
