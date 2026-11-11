import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { config } from '../config.js';
import {
  DURABLE_ALIAS_SCHEMA_SQL,
  DURABLE_ALIAS_SCHEMA_VERSION,
} from './durableAliasSchema.js';

/**
 * Storage layer built on Node's built-in SQLite driver (`node:sqlite`).
 *
 * Chosen deliberately: it needs no native compilation and no separate database
 * server, while still giving real SQL, real indexes and real transactions.
 * The schema is portable to PostgreSQL - only the column types differ.
 */

let instance: DatabaseSync | null = null;

function open(): DatabaseSync {
  const file = resolve(config.db.file);
  mkdirSync(dirname(file), { recursive: true });

  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

export function getDb(): DatabaseSync {
  if (!instance) instance = open();
  return instance;
}

/** Run a set of statements inside one transaction. */
export function transact<T>(fn: (db: DatabaseSync) => T): T {
  const db = getDb();
  db.exec('BEGIN');
  try {
    const result = fn(db);
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Ordered, idempotent migrations. Each runs exactly once. */
interface Migration {
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS sources (
        id                TEXT PRIMARY KEY,
        display_name      TEXT NOT NULL,
        kind              TEXT NOT NULL,
        officially_connected INTEGER NOT NULL DEFAULT 0,
        is_demo           INTEGER NOT NULL DEFAULT 0,
        base_url          TEXT,
        docs_url          TEXT,
        access_note       TEXT,
        last_success_at   TEXT,
        last_error        TEXT,
        created_at        TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id                TEXT PRIMARY KEY,
        sport             TEXT NOT NULL,
        league            TEXT,
        title             TEXT NOT NULL,
        start_time        TEXT,
        participants_json TEXT NOT NULL,
        confidence        REAL NOT NULL,
        match_reason      TEXT NOT NULL,
        review_status     TEXT NOT NULL,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_start ON events(start_time);
      CREATE INDEX IF NOT EXISTS idx_events_sport ON events(sport);

      -- Alternative spellings / aliases seen for one canonical event.
      CREATE TABLE IF NOT EXISTS event_aliases (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        canonical_event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        source_id      TEXT NOT NULL,
        external_event_id TEXT NOT NULL,
        raw_title      TEXT NOT NULL,
        created_at     TEXT NOT NULL,
        UNIQUE (source_id, external_event_id)
      );
      CREATE INDEX IF NOT EXISTS idx_aliases_event ON event_aliases(canonical_event_id);

      CREATE TABLE IF NOT EXISTS markets (
        id                TEXT PRIMARY KEY,
        canonical_event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        source_id         TEXT NOT NULL,
        external_market_id TEXT NOT NULL,
        market_type       TEXT NOT NULL,
        line              REAL,
        title             TEXT NOT NULL,
        status            TEXT NOT NULL,
        updated_at        TEXT NOT NULL,
        UNIQUE (source_id, external_market_id)
      );
      CREATE INDEX IF NOT EXISTS idx_markets_event ON markets(canonical_event_id);
      CREATE INDEX IF NOT EXISTS idx_markets_type ON markets(market_type);

      CREATE TABLE IF NOT EXISTS outcomes (
        id           TEXT PRIMARY KEY,
        market_id    TEXT NOT NULL REFERENCES markets(id) ON DELETE CASCADE,
        source_id    TEXT NOT NULL,
        external_outcome_id TEXT NOT NULL,
        label        TEXT NOT NULL,
        side         TEXT NOT NULL,
        UNIQUE (source_id, external_outcome_id)
      );
      CREATE INDEX IF NOT EXISTS idx_outcomes_market ON outcomes(market_id);

      -- Current state: one row per (source, outcome).
      CREATE TABLE IF NOT EXISTS odds_quotes (
        id             TEXT PRIMARY KEY,
        source_id      TEXT NOT NULL,
        canonical_event_id TEXT,
        market_id      TEXT NOT NULL,
        outcome_id     TEXT NOT NULL,
        odds_type      TEXT NOT NULL,
        raw_value      REAL NOT NULL,
        decimal_odds   REAL,
        contract_price REAL,
        contract_payout REAL,
        currency       TEXT NOT NULL,
        commission_rate REAL NOT NULL DEFAULT 0,
        liquidity      REAL,
        price_side     TEXT,
        market_status  TEXT NOT NULL,
        is_eligible    INTEGER NOT NULL DEFAULT 0,
        ineligible_reason TEXT,
        is_demo        INTEGER NOT NULL DEFAULT 0,
        observed_at    TEXT NOT NULL,
        source_updated_at TEXT,
        raw_json       TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_quotes_event ON odds_quotes(canonical_event_id);
      CREATE INDEX IF NOT EXISTS idx_quotes_source ON odds_quotes(source_id);
      CREATE INDEX IF NOT EXISTS idx_quotes_market ON odds_quotes(market_id);
      CREATE INDEX IF NOT EXISTS idx_quotes_observed ON odds_quotes(observed_at);
      CREATE INDEX IF NOT EXISTS idx_quotes_outcome ON odds_quotes(outcome_id);

      -- History: append-only, kept separate from the current state.
      CREATE TABLE IF NOT EXISTS odds_quote_history (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        quote_id       TEXT NOT NULL,
        source_id      TEXT NOT NULL,
        outcome_id     TEXT NOT NULL,
        decimal_odds   REAL,
        contract_price REAL,
        observed_at    TEXT NOT NULL,
        recorded_at    TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_history_quote ON odds_quote_history(quote_id);
      CREATE INDEX IF NOT EXISTS idx_history_time ON odds_quote_history(recorded_at);
      CREATE INDEX IF NOT EXISTS idx_history_outcome ON odds_quote_history(outcome_id);

      CREATE TABLE IF NOT EXISTS arbitrage_opportunities (
        id             TEXT PRIMARY KEY,
        canonical_event_id TEXT NOT NULL,
        event_title    TEXT NOT NULL,
        sport          TEXT NOT NULL,
        market_type    TEXT NOT NULL,
        line           REAL,
        implied_probability_sum REAL NOT NULL,
        gross_roi_percent REAL NOT NULL,
        net_roi_percent REAL,
        is_preliminary INTEGER NOT NULL DEFAULT 1,
        currency       TEXT NOT NULL,
        budget_used    REAL NOT NULL,
        theoretical_payout REAL NOT NULL,
        theoretical_profit REAL NOT NULL,
        rounded_profit REAL,
        freshness_status TEXT NOT NULL,
        validation_status TEXT NOT NULL,
        confidence     REAL NOT NULL,
        is_demo        INTEGER NOT NULL DEFAULT 0,
        detected_at    TEXT NOT NULL,
        updated_at     TEXT NOT NULL,
        notes_json     TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_arb_event ON arbitrage_opportunities(canonical_event_id);
      CREATE INDEX IF NOT EXISTS idx_arb_detected ON arbitrage_opportunities(detected_at);
      CREATE INDEX IF NOT EXISTS idx_arb_roi ON arbitrage_opportunities(gross_roi_percent);

      CREATE TABLE IF NOT EXISTS arbitrage_legs (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        opportunity_id TEXT NOT NULL REFERENCES arbitrage_opportunities(id) ON DELETE CASCADE,
        position       INTEGER NOT NULL,
        source_id      TEXT NOT NULL,
        outcome_id     TEXT NOT NULL,
        outcome_label  TEXT NOT NULL,
        side           TEXT NOT NULL,
        quote          REAL NOT NULL,
        odds_type      TEXT NOT NULL,
        decimal_odds   REAL,
        contract_price REAL,
        stake          REAL NOT NULL,
        commission_rate REAL NOT NULL DEFAULT 0,
        liquidity      REAL,
        observed_at    TEXT NOT NULL,
        is_demo        INTEGER NOT NULL DEFAULT 0,
        selection_reason TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_legs_opp ON arbitrage_legs(opportunity_id);

      CREATE TABLE IF NOT EXISTS event_match_reviews (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        canonical_event_id TEXT NOT NULL,
        decision       TEXT NOT NULL,
        reviewer       TEXT,
        note           TEXT,
        created_at     TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reviews_event ON event_match_reviews(canonical_event_id);

      CREATE TABLE IF NOT EXISTS processing_runs (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at     TEXT NOT NULL,
        finished_at    TEXT NOT NULL,
        duration_ms    INTEGER NOT NULL,
        quotes_fetched INTEGER NOT NULL,
        quotes_normalized INTEGER NOT NULL,
        quotes_rejected INTEGER NOT NULL,
        events_matched INTEGER NOT NULL,
        events_needing_review INTEGER NOT NULL,
        markets_compared INTEGER NOT NULL,
        unsupported_markets INTEGER NOT NULL,
        opportunities_found INTEGER NOT NULL,
        stale_quotes   INTEGER NOT NULL,
        errors_json    TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_runs_started ON processing_runs(started_at);
    `,
  },
  {
    version: 2,
    name: 'collector_snapshots',
    sql: `
      CREATE TABLE IF NOT EXISTS collector_snapshots (
        source_id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        quotes_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collector_refresh_requests (
        source_id TEXT PRIMARY KEY,
        requested_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 3,
    name: 'live_snapshots',
    sql: `
      CREATE TABLE IF NOT EXISTS live_snapshots (
        source_id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        quotes_json TEXT NOT NULL
      );
    `,
  },
  {
    version: 4,
    name: 'users_sessions_audit',
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        id            TEXT PRIMARY KEY,
        username      TEXT NOT NULL COLLATE NOCASE UNIQUE,
        display_name  TEXT,
        password_hash TEXT NOT NULL,
        role          TEXT NOT NULL CHECK (role IN ('user', 'admin')),
        status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'banned')),
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL,
        last_login_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
      CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);

      CREATE TABLE IF NOT EXISTS sessions (
        id          TEXT PRIMARY KEY,
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash  TEXT NOT NULL UNIQUE,
        csrf_token  TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        expires_at  TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        ip          TEXT,
        user_agent  TEXT,
        revoked_at  TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token_hash);

      CREATE TABLE IF NOT EXISTS audit_log (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        actor_user_id TEXT,
        action        TEXT NOT NULL,
        target        TEXT,
        details_json  TEXT,
        created_at    TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
      CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log(actor_user_id);
    `,
  },
  {
    version: 5,
    name: 'user_venue_preferences',
    sql: `
      -- NULL means "first login, onboarding not completed". An empty array is
      -- a deliberate skip: the scanner then shows all enabled venues.
      ALTER TABLE users ADD COLUMN selected_sources_json TEXT;
      ALTER TABLE users ADD COLUMN onboarded_at TEXT;
    `,
  },
  {
    version: 6,
    name: 'arbitrage_history',
    sql: `
      -- Durable ROI series for one stable opportunity id. The current state
      -- stays in arbitrage_opportunities; this table is append-only and is
      -- pruned to the configured retention window (72h by default).
      CREATE TABLE IF NOT EXISTS arbitrage_history (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        opportunity_id    TEXT NOT NULL,
        captured_at       TEXT NOT NULL,
        gross_roi_percent REAL NOT NULL,
        net_roi_percent   REAL,
        legs_json         TEXT NOT NULL,
        source_initiator  TEXT,
        bankroll          REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_arb_history_opp_time
        ON arbitrage_history(opportunity_id, captured_at);
      CREATE INDEX IF NOT EXISTS idx_arb_history_time
        ON arbitrage_history(captured_at);
    `,
  },
  {
    version: 7,
    name: 'canonical_events',
    sql: `
      /*
       * Durable canonical event registry, separate from the matcher's
       * in-memory events rows. The matcher id stays the primary identity, so
       * existing API payloads and review keys are unchanged.
       *
       * Timestamps are ISO-8601 UTC strings (always ending in Z). A status is
       * never inferred from the clock here: a match only becomes live when a
       * provider explicitly reports it as running.
       */
      CREATE TABLE IF NOT EXISTS canonical_event (
        id                 TEXT PRIMARY KEY,
        sport              TEXT NOT NULL,
        kind               TEXT NOT NULL
          CHECK (kind IN ('match', 'outright', 'future', 'unknown')),
        title              TEXT NOT NULL,
        league             TEXT,
        scheduled_start_at TEXT,
        status             TEXT NOT NULL
          CHECK (status IN ('scheduled', 'running', 'paused', 'finished', 'canceled', 'postponed')),
        status_source      TEXT,
        status_updated_at  TEXT,
        status_detail      TEXT,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_canonical_event_status
        ON canonical_event(status);
      CREATE INDEX IF NOT EXISTS idx_canonical_event_start
        ON canonical_event(scheduled_start_at);
      CREATE INDEX IF NOT EXISTS idx_canonical_event_sport_start
        ON canonical_event(sport, scheduled_start_at);
      CREATE INDEX IF NOT EXISTS idx_canonical_event_updated
        ON canonical_event(updated_at);

      /*
       * Provider identities for one canonical event. An event-level reference
       * leaves external_market_id empty; a market-level reference fills it.
       * COALESCE keeps one row per (provider, event, market) even when the
       * market id is absent (SQLite treats NULLs as distinct in UNIQUE).
       */
      CREATE TABLE IF NOT EXISTS canonical_event_ref (
        canonical_event_id TEXT NOT NULL REFERENCES canonical_event(id) ON DELETE CASCADE,
        provider           TEXT NOT NULL,
        external_event_id  TEXT NOT NULL,
        external_market_id TEXT,
        created_at         TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_canonical_event_ref_identity
        ON canonical_event_ref(provider, external_event_id, COALESCE(external_market_id, ''));
      CREATE INDEX IF NOT EXISTS idx_canonical_event_ref_event
        ON canonical_event_ref(canonical_event_id);
      CREATE INDEX IF NOT EXISTS idx_canonical_event_ref_provider
        ON canonical_event_ref(provider, external_event_id);

      /*
       * Optional link from the matcher table to the durable registry. Nullable
       * so existing databases and older writers keep working unchanged.
       */
      ALTER TABLE events ADD COLUMN canonical_event_id TEXT;
      CREATE INDEX IF NOT EXISTS idx_events_canonical
        ON events(canonical_event_id);
    `,
  },
  {
    version: DURABLE_ALIAS_SCHEMA_VERSION,
    name: 'durable_stable_canonical_aliases',
    sql: DURABLE_ALIAS_SCHEMA_SQL,
  },
];

export function runMigrations(db: DatabaseSync = getDb()): number {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((row) => (row as { version: number }).version),
  );

  let count = 0;
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    db.exec('BEGIN');
    try {
      db.exec(migration.sql);
      db.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
      ).run(migration.version, migration.name, new Date().toISOString());
      db.exec('COMMIT');
      count += 1;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return count;
}

/** Drop odds history rows older than the retention window. */
export function pruneHistory(db: DatabaseSync = getDb(), retentionHours = config.scheduler.retentionHours): number {
  const cutoff = new Date(Date.now() - retentionHours * 3600_000).toISOString();
  const result = db.prepare('DELETE FROM odds_quote_history WHERE recorded_at < ?').run(cutoff);
  return Number(result.changes ?? 0);
}

/**
 * Drop opportunity-history rows older than the retention window. The product
 * asks for at least 24h; the configured default is 72h and is never shortened
 * below a day by this helper.
 */
export function pruneArbitrageHistory(
  db: DatabaseSync = getDb(),
  retentionHours = Math.max(24, config.scheduler.retentionHours),
): number {
  const cutoff = new Date(Date.now() - retentionHours * 3600_000).toISOString();
  const result = db.prepare('DELETE FROM arbitrage_history WHERE captured_at < ?').run(cutoff);
  return Number(result.changes ?? 0);
}

export function closeDb(): void {
  if (instance) {
    instance.close();
    instance = null;
  }
}
