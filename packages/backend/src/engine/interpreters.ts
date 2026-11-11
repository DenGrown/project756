import type { OddsQuote } from '../domain/types.js';

/**
 * Per-venue market interpretation.
 *
 * Every book publishes something called "winner", but they do not mean the
 * same bet. A football 1X2 is 90 minutes and can be a draw; an NFL "Winner"
 * includes overtime and cannot; a hockey 1X2 is regulation time while a
 * moneyline includes OT. Treating them all as `match_winner` is how a 39%
 * "arbitrage" appears out of two incompatible markets.
 *
 * The key is deliberately conservative: `null` means "we do not know the
 * settlement rules well enough to veto a pairing", so existing contract markets
 * keep working. A non-null key may only meet the same key.
 */
/**
 * A basket may use two legs from the same venue, but they must belong to the
 * same event. Two player-prop comparisons on one NFL game have different event
 * ids; taking the best home from one and the best away from the other is not a
 * covered market.
 */
export function sameSourceSameEvent(legs: readonly OddsQuote[]): boolean {
  const eventsBySource = new Map<string, Set<string>>();
  for (const leg of legs) {
    /*
     * Contract venues expose each outcome as its own binary market/event id;
     * their equivalence is established by the canonical event matcher. The
     * guard targets decimal books, where one event id is the whole match.
     */
    if (
      leg.raw.oddsType === 'contract_price' ||
      leg.sourceId === 'polymarket' ||
      leg.sourceId === 'kalshi'
    ) {
      continue;
    }
    const events = eventsBySource.get(leg.sourceId) ?? new Set<string>();
    events.add(leg.raw.externalEventId);
    eventsBySource.set(leg.sourceId, events);
  }
  return [...eventsBySource.values()].every((events) => events.size === 1);
}

/** True when every known settlement key agrees (or there is nothing to compare). */
export function settlementCompatible(legs: readonly OddsQuote[]): boolean {
  /*
   * Conditional map markets are not a covered pair by default. Polymarket
   * resolves "Game N Winner" 50-50 if that game is never played, while a
   * bookmaker map market normally voids the bet. Pairing them produces a
   * headline arb that becomes a loss when the series ends early.
   *
   * The conservative rule is deliberate: map 3+ is rejected cross-venue until
   * both venues' cancellation rules are modelled explicitly.
   */
  const hasConditionalMap = legs.some((leg) => leg.raw.metadata?.conditionalMap === true);
  const hasBookmakerLeg = legs.some((leg) => leg.raw.oddsType !== 'contract_price');
  // The known mismatch is a Polymarket conditional map against a bookmaker
  // decimal map. Contract-vs-contract map pairs still have to pass the usual
  // market/scope checks, but are not rejected by this specific rule.
  if (hasConditionalMap && hasBookmakerLeg) return false;

  const keys = new Set(
    legs
      .map((leg) => settlementKeyFor(leg))
      .filter((key): key is string => key !== null),
  );
  return keys.size <= 1;
}

export function settlementKeyFor(quote: OddsQuote): string | null {
  const raw = quote.raw;
  const sport = String(raw.metadata?.sport ?? '').toLowerCase();
  const market = [
    raw.rawMarketTitle,
    raw.metadata?.betbyMarketTitle,
    raw.metadata?.oneWinGroup,
    raw.metadata?.cloudbetMarketKey,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  /*
   * Esports has no overtime rule: a 1X2 and a 12 differ only in whether the
   * format allows a draw, which the declared-outcome coverage already checks.
   * Keep them in one family so a best-of series can meet a series moneyline.
   */
  if (sport === 'esports') return 'ml:match';

  const overtimeSport = sport === 'basketball' || sport === 'american-football';
  const moneylineKey = overtimeSport ? 'ml:incl_ot' : 'ml:match';

  switch (quote.sourceId) {
    // The Russian books' 1X2 is regulation time: a draw is a real outcome.
    case 'pari':
    case 'fonbet':
    case 'olimpbet':
      return '1x2:regular';

    // 1win names both markets explicitly; trust the group name.
    case '1win':
      if (/full time result/.test(market)) return '1x2:regular';
      if (/incl\.?\s*ot|including overtime/.test(market)) return 'ml:incl_ot';
      if (/winner/.test(market)) return 'ml:match';
      return null;

    // Cloudbet's market keys are explicit.
    case 'cloudbet':
      if (/1x2|match_odds/.test(market)) return '1x2:regular';
      if (/moneyline|winner/.test(market)) return moneylineKey;
      return null;

    // BetBy white-labels: market 1 is 1X2, market 186 / "Winner" is a 12.
    case 'roobet':
    case 'duel':
    case 'bcgame':
    case 'riobet':
    case '500casino':
      if (/1\s*x\s*2|1x2/.test(market)) return '1x2:regular';
      if (/winner/.test(market)) return moneylineKey;
      return null;

    // Stake and Winline label the rendered market by its outcome count.
    case 'stake':
    case 'winline':
      if (/1x2/.test(market)) return '1x2:regular';
      if (/\(12\)|winner/.test(market)) return moneylineKey;
      return null;

    // Contract markets: soccer is a 90-minute 1X2; hockey/basketball/NFL
    // moneylines include overtime; tennis and esports settle on the match.
    case 'polymarket':
    case 'kalshi':
      if (sport === 'soccer') return '1x2:regular';
      if (sport === 'ice-hockey' || sport === 'basketball' || sport === 'american-football') {
        return 'ml:incl_ot';
      }
      if (sport === 'tennis' || sport === 'esports') return 'ml:match';
      return null;

    case 'shuffle':
      return '1x2:regular';

    /*
     * Polymarket and Kalshi contract wording varies per market; without a
     * verified rule we leave the key unknown rather than guess. The series /
     * market-scope guards still apply.
     */
    default:
      return null;
  }
}
