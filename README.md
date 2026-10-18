# Project756

Analytical screener for bookmaker and prediction-market odds. It pulls quotes from
several venues, normalizes them, matches the same fixture across venues, and
reports combinations where the arithmetic implies a theoretical arbitrage.

**This is an analytics monitor. It never places a bet or a trade.**

---

## Status of the sources

Only two of the requested venues expose an official, publicly reachable odds API.
The system states this plainly rather than filling the gap with invented data.

| Source | State | Detail |
|---|---|---|
| **Polymarket** | **connected** | Official Gamma + CLOB public APIs, verified live. Real contract quotes. |
| **Kalshi** | **implemented, unreachable here** | Written against the official OpenAPI. Every documented endpoint answers HTTP 403 from this host. Reported as `degraded`. |
| Pinnacle | disconnected | API exists but is restricted to approved partners; no public signup. |
| BC.Game | disconnected | No public odds API for third parties. |
| Gamdom | disconnected | Sportsbook is not the BetBy engine any more (its own `sb.gamdom.onebittech.com` platform), so nothing to read; removed from the enabled set. |
| Riobet | disconnected | No public odds API. |
| Duel.com | disconnected | No public odds API. |
| Roobet | disconnected | No public odds API. |
| VBet | disconnected | No public odds API. |
| DemoBook A–D | mock | Deterministic demo prices, labelled `isDemo` everywhere. |

Scraping these venues is deliberately not implemented. Bypassing their login,
bot protection or rate limits would violate their terms and would make any
result unreliable. `docs/SOURCES.md` records exactly what would be needed to
connect each one legitimately.

---

## Running it

Requires Node.js >= 22.5 (uses the built-in `node:sqlite`, so no native build step).

```bash
npm install

# terminal 1 - API on http://127.0.0.1:4000
npm run dev:backend

# terminal 2 - UI on http://127.0.0.1:5173
npm run dev:frontend
```

Other commands:

```bash
npm test          # 75 unit tests
npm run typecheck # both packages
npm run migrate   # apply migrations only
```

A live end-to-end check against the real adapters:

```bash
npx tsx src/pipeline/smoke.ts   # from packages/backend
```

It runs two forced cycles plus one deliberately rate-limited cycle, and asserts
the screen is never wrongly emptied, ids stay unique, no stale leg is reported,
and no contract leg ever carries a decimal odds value.

Configuration lives in `.env` (see `.env.example`). Without it the defaults work
and the demo books plus Polymarket are polled.

---

## Layout

```
packages/backend/src
  domain/types.ts        unified OddsQuote / ArbitrageOpportunity model
  sources/               one adapter per venue + registry + health tracking
  normalization/         raw -> normalized, alias resolution, market typing
  matching/              cross-venue event matching with confidence scores
  engine/                arbitrage maths, freshness rules, opportunity builder
  storage/               transactional persistence
  api/                   Fastify routes + SSE stream
  db/                    schema and migrations
  pipeline.ts            fetch -> normalize -> match -> engine -> store -> notify

packages/frontend/src
  App.tsx                terminal shell, live state via SSE
  components/            sidebar, top bar, panels, result rows, history
  index.css              the dense dark terminal style
```

---

## The two maths paths

The engine keeps decimal-odds markets and binary contracts strictly separate,
because they are different products.

**Decimal odds** (bookmakers). For mutually exclusive, exhaustive outcomes:

```
S = Σ(1/K_i)
ROI = (1/S - 1) × 100%
```

An opportunity requires full outcome coverage. A 1X2 missing its draw is a
directional bet, not an arbitrage, so adapters must declare their market's
outcome set and the engine refuses to report partial coverage.

**Binary contracts** (Polymarket, Kalshi). A contract price is never treated as
an odds value. Buying YES at `a` and NO at `b` costs `a + b` and returns the
payout either way, so the test is cash-flow based:

```
a + b < payout  ->  arbitrage
```

> Note: the brief's worked example (1.786 / 7.200 → S ≈ 0.6998, ROI ≈ 42.9%) has a
> small arithmetic slip. The exact values are S = 0.698799 and ROI = 43.10%. The
> tests assert the correct figures; see `engine/math.test.ts`.

Both paths also account for venue commission (charged on winnings, not on the
stake), minimum stake rounding, available liquidity, and quote staleness.

---

## API

| Route | Purpose |
|---|---|
| `GET /api/health` | app state |
| `GET /api/sources` | every venue, its status and the reason for it |
| `GET /api/events` | normalized events |
| `GET /api/odds` | current quotes, filterable |
| `GET /api/arbitrage` | opportunities; `?source=&minRoi=&demo=&sort=` |
| `GET /api/arbitrage/:id` | one opportunity with its full calculation |
| `GET /api/history` | quote change history |
| `GET /api/stats` | counters and last run |
| `POST /api/run` | run a cycle now, bypassing source rate limits |
| `GET /api/stream` | SSE, pushes updates without polling |

Every response uses a stable `{ ok, data }` envelope; query parameters are
validated and errors return a proper status code.

---

## Known limitations

- Kalshi cannot be verified from this network (HTTP 403). The adapter follows
  the official spec but its parsing is untested against live responses.
- Polymarket's variable taker fees are not modelled; opportunities on markets
  with `feesEnabled` are flagged `isPreliminary` and their net ROI is `null`.
- Event matching is deterministic rule-based, not semantic. Alias tables need
  manual growth as new venues appear.
- Liquidity is read from the venue's reported size at the best price only; it is
  not a full depth walk.
- SQLite is used so the project runs with no external services. The schema is
  portable to PostgreSQL if volume grows.
- Performance is not benchmarked. A typical cycle processes ~240 quotes in
  ~400 ms, but no load testing has been done, so treat that as a smoke-level
  observation rather than a throughput figure.