import type { DatabaseSync } from 'node:sqlite';
import type {
  ArbitrageOpportunity,
  CanonicalEvent,
  OddsQuote,
  ProcessingRunStats,
  SourceHealth,
} from '../domain/types.js';
import { getDb, transact } from '../db/index.js';

/**
 * Persistence for the pipeline.
 *
 * Writes are batched inside a single transaction per run so that a crash can
 * never leave half of a run's quotes visible.
 */

/** Market id used for a quote whose market we have not normalised into a row. */
function marketIdFor(quote: OddsQuote): string {
  return `${quote.sourceId}:${quote.raw.externalMarketId}`;
}

function outcomeRowId(quote: OddsQuote): string {
  return `${quote.sourceId}:${quote.raw.externalOutcomeId}`;
}

export function persistRun(input: {
  db?: DatabaseSync;
  quotes: OddsQuote[];
  events: CanonicalEvent[];
  opportunities: ArbitrageOpportunity[];
  stats: ProcessingRunStats;
  sourceHealth: SourceHealth[];
}): void {
  const { quotes, events, opportunities, stats, sourceHealth } = input;

  transact((db) => {
    // ---- sources ----
    const upsertSource = db.prepare(`
      INSERT INTO sources (id, display_name, kind, officially_connected, is_demo, base_url, docs_url, access_note, last_success_at, last_error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        display_name = excluded.display_name,
        officially_connected = excluded.officially_connected,
        last_success_at = excluded.last_success_at,
        last_error = excluded.last_error
    `);
    for (const health of sourceHealth) {
      upsertSource.run(
        health.sourceId,
        health.displayName,
        health.kind,
        health.officiallyConnected ? 1 : 0,
        health.isDemo ? 1 : 0,
        health.baseUrl,
        health.docsUrl,
        health.statusReason,
        health.lastSuccessAt,
        health.lastError,
        new Date().toISOString(),
      );
    }

    // ---- events + aliases ----
    const upsertEvent = db.prepare(`
      INSERT INTO events (id, sport, league, title, start_time, participants_json, confidence, match_reason, review_status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        start_time = excluded.start_time,
        confidence = excluded.confidence,
        review_status = excluded.review_status,
        updated_at = excluded.updated_at
    `);
    const upsertAlias = db.prepare(`
      INSERT INTO event_aliases (canonical_event_id, source_id, external_event_id, raw_title, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(source_id, external_event_id) DO UPDATE SET canonical_event_id = excluded.canonical_event_id
    `);

    for (const event of events) {
      upsertEvent.run(
        event.id,
        event.sport,
        event.league,
        event.titles[0] ?? event.id,
        event.startTime,
        JSON.stringify(event.participants),
        event.confidence,
        event.matchReason,
        event.reviewStatus,
        event.createdAt,
        event.updatedAt,
      );
      for (const ref of event.externalRefs) {
        upsertAlias.run(
          event.id,
          ref.sourceId,
          ref.externalEventId,
          event.titles[0] ?? '',
          event.createdAt,
        );
      }
    }

    // ---- markets + outcomes ----
    const upsertMarket = db.prepare(`
      INSERT INTO markets (id, canonical_event_id, source_id, external_market_id, market_type, line, title, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at
    `);
    const upsertOutcome = db.prepare(`
      INSERT INTO outcomes (id, market_id, source_id, external_outcome_id, label, side)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET label = excluded.label, side = excluded.side
    `);

    for (const quote of quotes) {
      const marketId = marketIdFor(quote);
      upsertMarket.run(
        marketId,
        quote.canonicalEventId ?? '',
        quote.sourceId,
        quote.raw.externalMarketId,
        quote.marketType,
        quote.line,
        quote.raw.rawMarketTitle,
        quote.marketStatus,
        quote.observedAt,
      );
      upsertOutcome.run(
        outcomeRowId(quote),
        marketId,
        quote.sourceId,
        quote.raw.externalOutcomeId,
        quote.outcomeLabel,
        quote.side,
      );
    }

    // ---- current quotes (upsert) ----
    const upsertQuote = db.prepare(`
      INSERT INTO odds_quotes (
        id, source_id, canonical_event_id, market_id, outcome_id, odds_type, raw_value,
        decimal_odds, contract_price, contract_payout, currency, commission_rate, liquidity,
        price_side, market_status, is_eligible, ineligible_reason, is_demo, observed_at,
        source_updated_at, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        raw_value = excluded.raw_value,
        decimal_odds = excluded.decimal_odds,
        contract_price = excluded.contract_price,
        liquidity = excluded.liquidity,
        is_eligible = excluded.is_eligible,
        ineligible_reason = excluded.ineligible_reason,
        observed_at = excluded.observed_at,
        raw_json = excluded.raw_json
    `);
    const insertHistory = db.prepare(`
      INSERT INTO odds_quote_history (quote_id, source_id, outcome_id, decimal_odds, contract_price, observed_at, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const findExisting = db.prepare('SELECT decimal_odds, contract_price FROM odds_quotes WHERE id = ?');

    const nowIso = new Date().toISOString();
    for (const quote of quotes) {
      const existing = findExisting.get(quote.id) as
        | { decimal_odds: number | null; contract_price: number | null }
        | undefined;

      // Only append to history when the price actually moved. This is the
      // de-duplication the spec asks for: identical updates are not re-recorded.
      const changed =
        !existing ||
        existing.decimal_odds !== quote.decimalOdds ||
        existing.contract_price !== quote.contractPrice;

      if (changed) {
        insertHistory.run(
          quote.id,
          quote.sourceId,
          outcomeRowId(quote),
          quote.decimalOdds,
          quote.contractPrice,
          quote.observedAt,
          nowIso,
        );
      }

      upsertQuote.run(
        quote.id,
        quote.sourceId,
        quote.canonicalEventId,
        marketIdFor(quote),
        outcomeRowId(quote),
        quote.raw.oddsType,
        quote.raw.rawValue,
        quote.decimalOdds,
        quote.contractPrice,
        quote.contractPayout,
        quote.currency,
        quote.commissionRate,
        quote.liquidity,
        quote.raw.priceSide ?? null,
        quote.marketStatus,
        quote.isArbitrageEligible ? 1 : 0,
        quote.ineligibilityReason,
        quote.isDemo ? 1 : 0,
        quote.observedAt,
        quote.sourceUpdatedAt,
        JSON.stringify(quote.raw),
      );
    }

    // ---- opportunities ----
    const upsertOpp = db.prepare(`
      INSERT INTO arbitrage_opportunities (
        id, canonical_event_id, event_title, sport, market_type, line, implied_probability_sum,
        gross_roi_percent, net_roi_percent, is_preliminary, currency, budget_used,
        theoretical_payout, theoretical_profit, rounded_profit, freshness_status,
        validation_status, confidence, is_demo, detected_at, updated_at, notes_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        event_title = excluded.event_title,
        gross_roi_percent = excluded.gross_roi_percent,
        net_roi_percent = excluded.net_roi_percent,
        rounded_profit = excluded.rounded_profit,
        freshness_status = excluded.freshness_status,
        validation_status = excluded.validation_status,
        confidence = excluded.confidence,
        updated_at = excluded.updated_at,
        notes_json = excluded.notes_json
    `);
    const deleteLegs = db.prepare('DELETE FROM arbitrage_legs WHERE opportunity_id = ?');
    const insertLeg = db.prepare(`
      INSERT INTO arbitrage_legs (
        opportunity_id, position, source_id, outcome_id, outcome_label, side, quote,
        odds_type, decimal_odds, contract_price, stake, commission_rate, liquidity,
        observed_at, is_demo, selection_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const opp of opportunities) {
      upsertOpp.run(
        opp.id,
        opp.canonicalEventId,
        opp.eventTitle,
        opp.sport,
        opp.marketType,
        opp.line,
        opp.impliedProbabilitySum,
        opp.grossRoiPercent,
        opp.netRoiPercent,
        opp.isPreliminary ? 1 : 0,
        opp.currency,
        opp.budgetUsed,
        opp.theoreticalPayout,
        opp.theoreticalProfit,
        opp.roundedProfit,
        opp.freshnessStatus,
        opp.validationStatus,
        opp.confidence,
        opp.isDemo ? 1 : 0,
        opp.detectedAt,
        opp.updatedAt,
        JSON.stringify(opp.notes),
      );
      deleteLegs.run(opp.id);
      opp.legs.forEach((leg, index) => {
        insertLeg.run(
          opp.id,
          index,
          leg.sourceId,
          leg.outcomeId,
          leg.outcomeLabel,
          leg.side,
          leg.quote,
          leg.oddsType,
          leg.decimalOdds,
          leg.contractPrice,
          leg.stake,
          leg.commissionRate,
          leg.liquidity,
          leg.observedAt,
          leg.isDemo ? 1 : 0,
          leg.selectionReason,
        );
      });
    }

    // ---- run record ----
    db.prepare(`
      INSERT INTO processing_runs (
        started_at, finished_at, duration_ms, quotes_fetched, quotes_normalized,
        quotes_rejected, events_matched, events_needing_review, markets_compared,
        unsupported_markets, opportunities_found, stale_quotes, errors_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      stats.startedAt,
      stats.finishedAt,
      stats.durationMs,
      stats.quotesFetched,
      stats.quotesNormalized,
      stats.quotesRejected,
      stats.eventsMatched,
      stats.eventsNeedingReview,
      stats.marketsCompared,
      stats.unsupportedMarkets,
      stats.opportunitiesFound,
      stats.staleQuotes,
      JSON.stringify(stats.errors),
    );
  });
}

/** Drop opportunities that are no longer being produced (arb has closed). */
export function pruneStaleOpportunities(activeIds: string[], db: DatabaseSync = getDb()): number {  if (activeIds.length === 0) {
    const result = db.prepare('DELETE FROM arbitrage_opportunities').run();
    return Number(result.changes ?? 0);
  }
  const placeholders = activeIds.map(() => '?').join(',');
  const result = db
    .prepare(`DELETE FROM arbitrage_opportunities WHERE id NOT IN (${placeholders})`)
    .run(...activeIds);
  return Number(result.changes ?? 0);
}
/**
 * Drop current-state rows that no source is refreshing any more. `odds_quotes`
 * is a snapshot table, not history: without this, dead sources accumulate for
 * days and slow every COUNT/scan.
 */
export function pruneStaleState(
  olderThanMs = 3 * 3600_000,
  db: DatabaseSync = getDb(),
): number {
  const cutoff = new Date(Date.now() - olderThanMs).toISOString();
  const quotes = db.prepare('DELETE FROM odds_quotes WHERE observed_at < ?').run(cutoff);
  const events = db.prepare('DELETE FROM events WHERE updated_at < ?').run(cutoff);
  const markets = db.prepare('DELETE FROM markets WHERE updated_at < ?').run(cutoff);
  return Number(quotes.changes ?? 0) + Number(events.changes ?? 0) + Number(markets.changes ?? 0);
}
