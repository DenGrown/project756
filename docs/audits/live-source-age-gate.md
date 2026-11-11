# Live source-age gate: prototype and engine tests

Status: **prototype, disabled by default**. Production behaviour is unchanged until
`LIVE_SOURCE_AGE_GATE_ENABLED=true` (and/or `LIVE_STALE_HARD_GATE_ENABLED=true`)
is set and the backend is restarted.

## What changes

### 1. Source timestamp vs observation timestamp

`evaluateFreshness` currently uses only `observedAt` — the time our poller read
the snapshot. A worker can re-publish an unchanged venue snapshot every second,
so a 22-minute-old Melbet price still looks "observed 0 seconds ago".

The prototype adds `sourceUpdatedAt` as a second clock for selected live
sources:

- `melbet` — `game.updateTs` (venue update time);
- `polymarket` — book timestamp;
- other sources are intentionally excluded because their published timestamp
  has different semantics:
  - Cloudbet `Last-Modified` can be old while the live book is valid;
  - 1win event/odd timestamps can lag the current price;
  - Duel currently provides no source timestamp through this path.

The allowlist is `LIVE_SOURCE_AGE_GATE_SOURCES` and is only active when
`LIVE_SOURCE_AGE_GATE_ENABLED=true`. Default maximum source age is 60 seconds.

### 2. Hard stale-row gate

`LIVE_STALE_HARD_GATE_ENABLED` filters already-computed opportunities whose
`hasTimeSkew` is true. It does not change matching or grouping; it only keeps a
skewed row out of the visible SSE/API list. It is off by default.

## Why it does not make the engine faster

These changes reduce **false-positive rows**, not engine CPU time:

- the source-age check adds a `Date.parse` and one comparison per quote; at
  5,000 quotes the whole freshness pass is only a few milliseconds;
- the hard gate is a filter over the already-produced opportunity list;
- the actual 4–5 second delay was `syncCanonicalRegistry` in the hot path,
  already fixed with one transaction.

A 1,000,000-call microbenchmark on the current machine:

| Freshness mode | Elapsed | Result |
|---|---:|---|
| observation age only | 941.64 ms | 1,000,000 fresh |
| observation + source age | 863.16 ms | 900,000 fresh |

The difference is noise; the second run was even faster after JIT warm-up.
The useful effect is that stale venue prices stop producing live rows.

The real source-latency fix for Melbet is separate: fail-fast (~3–5 s), no two
32-second direct attempts, and a partial snapshot from whichever sub-sports
already answered. That changes source freshness, not matching.

## Engine tests added

`packages/backend/src/pipeline/live.test.ts`:

1. A quote observed now but whose Melbet timestamp is 22 minutes old remains
   fresh by default (compatibility), and becomes stale when the source-age gate
   is enabled.
2. The same synthetic pair produces an opportunity with the gate off and zero
   opportunities with the gate on.
3. A visible opportunity with excessive observedAt skew is hidden by the hard
   gate without changing the underlying matching result.

`npm test --workspace backend`: **710 tests passed**.
`typecheck`, `typecheck:tests`, and `build` also pass.

## Current snapshot evidence

At 13:48 UTC the latest live snapshots showed:

| Source | source age p50 | source age max | stale >60 s | notes |
|---|---:|---:|---:|---|
| Melbet | 892.6 s | 895.6 s | 26/26 | last snapshot 13:33, 15-min hole |
| Polymarket | 1.0 s | 16.0 s | 0/39 | healthy |
| 1win | 61.2 s | 174.7 s | 6/8 | excluded from gate; timestamp is not price age |
| Cloudbet | 987.3 s | 4,624.6 s | 4/4 | excluded from gate; Last-Modified is not price age |

The Melbet row is the exact false-freshness class found by the audits.

## Risks

- Enabling a global source-age gate would incorrectly hide valid 1win/Cloudbet
  quotes; the source allowlist is therefore required.
- A legitimately quiet Polymarket book can update less often than 60 s. The
  threshold should be observed in shadow before a production rollout; start
  with 60 s and inspect `staleQuotes`.
- Duel has no source timestamp on this path, so this fix does not cover its
  republished unchanged snapshots.
- Melbet must also be made fail-fast; the gate only prevents stale rows from
  becoming arbitrage opportunities.

## 10-minute live shadow (09.11.2026)

Read-only process sampled `live_snapshots` every 2 seconds and ran the same
quotes through `matchEvents` + `runEngine`, once with the source-age gate off
and once with it on. It did not write to the production DB or publish anything.

| Metric | Result |
|---|---:|
| Samples / cycles | 292 |
| Window | 14:24–14:34 UTC |
| Baseline opportunities (sum over cycles) | 5,741 |
| Opportunities removed by source-age gate | **0** |
| Opportunities added by source-age gate | 0 |
| Rows that would be hidden by hard gate | **0** |
| Melbet source-age stale quotes | 0 |
| Polymarket source-age stale quote-samples | 205 |
| 1win / Cloudbet old source timestamps | excluded from gate |

Melbet was healthy during this window, so the gate had nothing to remove. This
is a **no-regression** check, not proof that it catches a real stale episode.
The synthetic 22-minute test above and the historical Melbet audit (22–31
minute-old `1.42`) are the evidence for the actual failure mode.

## Recommended rollout

1. Keep both flags off.
2. Run a read-only shadow/replay counting how many current opportunities would
   be removed by source-age and hard gates.
3. Enable source-age first with `melbet,polymarket`, observe staleQuotes and
   false-negative reports.
4. Enable hard gate separately.
5. Fix Melbet timeouts and partial reads, then re-run the source speed audit.
