# Live fast lane audit

Date: 2026-11-11  
Branch: `live-fast-lane`  
Checkpoint before work: commit `1ac5b7a`, tag `checkpoint-2026-11-11`

## Goal

Reduce live scanner latency without changing matching semantics, public
contracts, or the durable SQLite fallback.

## Implemented

### 1. Event-driven live-only engine

- The full pipeline still runs every 500 ms and owns matching, events,
  premarket rows, alerts, history and persistence.
- After each full pass it builds a price-independent live template:
  `sourceId + externalEventId + externalMarketId + externalOutcomeId` maps to
  the canonical `evt-*` id, outcome label, side and declared outcome set.
- Live worker pushes trigger a live-only `runEngine` pass on ~140-200 quotes.
  It reuses the template and the authoritative `state.events`; it never calls
  `matchEvents` on a live-only subset, so ids do not churn.
- Only live opportunity rows are merged into state. Prematch rows and
  `state.quotes`/`state.events` stay owned by the full pass.
- Live pinned details are refreshed by the fast pass; prematch pins stay on the
  full pass.

### 2. Push/delta at the source boundary

- Native WebSocket/delta paths already used by Polymarket CLOB, Fonbet, BetBy,
  1win and BetBoom are retained.
- Fast live HTTP sources were moved to 500 ms, and 1win to 250 ms. Browser
  sources stay at 1 s. A 250 ms experiment was rolled back after it produced
  timeouts on Olimpbet/Zenit/Fonbet; 500 ms kept the latency win without source
  failures.

### 3. Worker -> hub IPC before SQLite

- Supervisor-spawned workers now use an IPC channel.
- A live worker sends the snapshot **before** the durable write.
- The supervisor validates and hands it to
  `Pipeline.ingestPushedSnapshot()`; the hub caches it in memory and schedules a
  coalesced fast/full run.
- SQLite remains the unconditional durable fallback. Manually started workers
  without IPC keep working exactly as before.
- The hub overlay merges the newer of the pushed cache and the SQLite row by
  `capturedAt`.

### 4. SSE deltas + keyed frontend updates

- `/api/stream` sends exactly one `snapshot` and then `delta` frames with
  `upserts`, `removes`, `seenAt`, `seq`/`baseSeq`.
- Row content fingerprints exclude cycle timestamps (`updatedAt`,
  `lastSeenAt`, `observedAt`, `sourceUpdatedAt`, `oldestLegAgeSeconds`), so an
  unchanged quote is not re-sent merely because it was re-read.
- The frontend keeps a keyed row map, preserves object identity for unchanged
  rows, applies only upserts/removes, and uses a frame-level `streamClock` for
  "checked N seconds ago".
- `ArbRow` is memoized; only rows with changed content receive new props.
- The pinned table shows the per-pin successful-check clock (`проверено`), not
  the last content-change time, so a live pin visibly ticks even while its
  price is unchanged. The quote time remains available in the tooltip.
- Backpressure forces a fresh snapshot instead of dropping a delta.

## Measurements

Machine: the running development backend, 0.5 s full pass, live fast lane,
250-1000 ms source cadence. Numbers are from local measurements; they include
the real source/cadence mix, not a synthetic feed.

### Live opportunity age (leg `observedAt` -> API read)

24 samples / 912 legs at the aggressive setting:

| Metric | Before fast lane | After fast lane |
|---|---:|---:|
| p50 | ~1.3-1.7 s | **0.27 s** |
| p90 | — | **0.61 s** |
| p95 | — | **1.14 s** |
| max | 10.5 s (Fonbet), 9.8 s (Stake) | **3.1 s** |

After rolling the source cadence back to the stable setting:

| Metric | Value |
|---|---:|
| p50 | **0.37 s** |
| p90 | **0.66 s** |
| p95 | **0.91 s** |
| max | **1.53 s** |

### Fast lane compute

27 log samples:

| Metric | Value |
|---|---:|
| p50 | **13 ms** |
| p90 / p95 | **17 / 17 ms** |
| max | **55 ms** |
| live quotes per tick | ~140-200 |
| live events per tick | ~15-29 |

Full pipeline remains ~400-450 ms, so the fast lane is ~25-30x cheaper.

### SSE payload

20 s capture, including the initial snapshot:

| Metric | Full snapshots before | Delta stream after |
|---|---:|---:|
| Initial snapshot | 94-146 KB | 103-127 KB |
| Frames / 20 s | ~20-40 | 153 |
| Total bytes / 20 s | ~2.5-5 MB | **~0.44-0.84 MB** |
| p50 frame | ~127 KB | **0.44-0.49 KB** |
| p95 frame | ~127 KB | **~18.6 KB** |
| Upserts / frame p50 / p90 | all rows | **0 / 5** |

Steady-state traffic after subtracting the initial snapshot: **~15-37 KB/s**
vs roughly **250 KB/s** for full snapshots at 2 Hz — about **82-94% less**.
Tick deltas are ~0.4-0.5 KB; changed deltas are 15-20 KB.

### Pinned live detail

A temporary pin was polled every ~400 ms:

- 6/6 polls `stale=false`;
- ROI stable/updated in place;
- leg ages 0.03-0.35 s;
- pin removed after the check.

### 1win per-map coverage

The live feed was healthy, but the adapter deliberately emitted only the
full-match `Winner` group for esports. Per-map groups were present on the wire
(`Map 1. Winner`, `Map 2. Winner`) yet never reached the engine. The market
classifier also required `Map N Winner` without punctuation, so a title such as
`Map 2. Winner` would have fallen through to the generic full-match Winner
branch.

The adapter now emits exact esports map groups when requested (prematch, live
push and stateful-live paths). The classifier accepts `Map N. Winner` and
`Map N: Winner`, assigns line N, and keeps map and full-match markets in
separate engine groups. Regression tests cover both the quote build and a
positive 1win + Polymarket map pairing; a negative test still proves that a
map group can never become a full-match leg.

Measured on the running backend after restarting the 1win worker:

| 1win snapshot | Before | After |
|---|---:|---:|
| Prematch full-match quotes | 34 | 34 |
| Prematch map quotes | **0** | **84** |
| Live full-match quotes | 8 | 8 |
| Total quotes | 42 | **128** |
| Canonical events with map quotes | 0 | **17** |

Twelve of those 17 map events also have Polymarket map quotes. The screenshot
case is now present in the source: `potn9ki - Power Rangers`, `Map 1. Winner`,
home **2.84** / away **1.37**. The 29-minute-old row no longer exists because
the Polymarket map leg is currently absent; it was not a reason to suppress
1win's real map quote.

### Pinned rows outside the feed

A pinned row is intentionally kept after it leaves the positive feed. The old
UI could leave its prices looking current, and the `проверено` clock kept
ticking because the scoped detail poll was treated as a successful check even
when the backend returned `stale: true` (last known snapshot, no current engine
row).

The frontend now tracks the scoped `stale` flag separately from feed
membership:

- a stale pin shows **«Идёт пересчёт коэффициентов»** in the card and in the
  pinned table;
- the row's ROI, profit and leg prices are muted, and the table states that
  the shown prices are last known and cannot be used for a bet;
- a pin that is out of the positive feed but still has a current engine row
  shows **«Вилка не в текущем фиде»** instead; its prices are muted because it
  is not a current opportunity, but the scanner is not claiming a
  recalculation;
- the `проверено` clock is advanced only on `stale: false`; a stale row keeps
  its last successful check time, so it cannot look freshly verified;
- the detail sheet uses the same wording and marks the stale prices.

Verified with a mocked stale pinned snapshot and a normal pinned snapshot in
Chromium: the stale state rendered both status labels and grayed all leg
prices; the normal state rendered neither, and both runs had no console or page
errors.

### Melbet API route

Melbet live went stale while its prematch line kept working. The worker log
showed repeated `melbet live: read failed: The operation was aborted`; direct
requests to `melbet.com` took about 20 seconds (or timed out on connect), while
the original live budget was 4 seconds and the whole cycle budget was 7 seconds.
The configured proxy route also timed out at the original 2 second live probe,
so every cycle exhausted its budget without a snapshot.

The adapter now uses the reachable `melbet.org` cyber-API mirror by default and
accepts a `MELBET_API_BASE` override. Event links still use the `.ru`
storefront. Live polling was slowed to 10 seconds, the proxy probe was raised
to 8 seconds (the proxy needs ~4-5 seconds to connect on this network), and
failed JSON live cycles back off to 30 s / 60 s instead of retrying every
second. Discovery is cached for two minutes.

After restarting the Melbet worker:

| Melbet measurement | Before | After |
|---|---:|---:|
| API host | `.com` unreachable/slow | `.org` |
| Live snapshot count | 0, stale | **32-36** |
| Observed live age | stale for 18 min | **~5 s** |
| Live refresh | 1 s retry storm | **10 s** |
| Prematch line | ~41 s | **~1.6-43 s depending on route** |

With a healthy route the live worker produced a fresh snapshot every ~10 s for
two minutes. Melbet's WAF can still block the current WARP/proxy egress after a
burst (all `.com`/`.org`/`.info`/`.ru` hosts become unreachable at the network
level); the worker now backs off instead of hammering, and resumes
automatically when the route returns. A non-blocked `SOURCE_PROXY_MELBET` or
`MELBET_API_BASE` mirror is required for uninterrupted Melbet coverage.

BCGame was stale in the same admin screenshot but recovered to a fresh
snapshot independently; betboom, Winline, Zenit, Olimpbet and Stake were also
restarted after the network drop and returned to fresh snapshots.

## Verification

- `npm test --workspace backend`: **791 passed** (65 files).
- `npm run typecheck --workspace backend`: passed.
- `npm run build --workspace backend`: passed.
- `npm run build --workspace frontend`: passed.
- Browser smoke with a temporary session: 12 cards rendered, **no console or
  page errors**.
- Live row ids were stable across 16 API samples; no duplicate live ids.
- BetBy live workers now retry market descriptions and force a full baseline
  when the in-memory book is empty. This recovers 500 Casino/Duel/Riobet after
  a restart where the first descriptions request failed; all three returned
  `fresh=true` with ~0.3 s snapshots after the fix.

## Remaining limits

- New live tickets not yet present in the full template are skipped by the
  fast lane until the next full pass (currently <=500 ms).
- Browser-only prematch sources (Winline, Stake prematch) remain source-bound.
- Melbet live can be blocked by its WAF when the WARP/proxy egress is flagged;
  this is a network route limit, not a parser failure. The worker backs off and
  resumes when the route returns, but continuous coverage needs a clean proxy.
- Delta rows intentionally do not re-send per-leg `observedAt`; the quote age
  therefore means "age of the last content change", while `seenAt`/`streamClock`
  drives "checked N seconds ago". This is the distinction the UI needs to avoid
  re-sending every row every cycle.
- Alerting and history remain on the full pass; the fast lane does not multiply
  Telegram or DB writes.
