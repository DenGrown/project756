# Live source speed audit

Date: 2026-11-09  
Window: 120 seconds, SQLite sampled every 250 ms.  
This measures **publication cadence**, not just request count.

## How to read p50 / p95

- **p50 (median)** — half of the measured intervals are shorter, half are longer. It is not the average.
- **p95** — 95% of intervals are shorter; 5% are slower. This is the useful “slow tail” number.
- **snapshot p50** — how often a fresh snapshot is published by the worker/DB.
- **change p50/p95** — how often the actual prices inside the snapshot change.
- **age** — age of the newest snapshot at the end of the window.

A source can publish every 0.5 s while its odds remain unchanged for 30 s. That is a venue book update, not a collector stall.

## Results

| Source | Snapshots / 120 s | Snapshot p50 | Snapshot p95 | Price changes | Change p50 | Change p95 | Latest age |
|---|---:|---:|---:|---:|---:|---:|---:|
| Polymarket | 103 | 551 ms | 3 485 ms | 99 | 699 ms | 3 874 ms | 0.7 s |
| BetBoom | 130 | 507 ms | 3 001 ms | 23 | 3.0 s | 11.7 s | 0.4 s |
| Fonbet | 90 | 1 026 ms | 2 775 ms | 25 | 3.5 s | 13.4 s | 1.0 s |
| Olimpbet | 149 | 521 ms | 2 309 ms | 11 | 6.4 s | 24.9 s | 0.7 s |
| 1win | 143 | 513 ms | 2 814 ms | 3 | 33.5 s | 54.8 s | 0.2 s |
| 500 Casino | 134 | 528 ms | 3 052 ms | 4 | 29.5 s | 34.3 s | 0.7 s |
| BC.Game | 128 | 521 ms | 3 308 ms | 2 | 29.9 s | 55.6 s | 0.5 s |
| Riobet | 145 | 527 ms | 2 897 ms | 4 | 29.0 s | 31.6 s | 0.5 s |
| Duel | 135 | 531 ms | 2 958 ms | 2 | 30.3 s | 66.4 s | 0.3 s |
| Cloudbet | 97 | 1 009 ms | 3 365 ms | 0 | — | — | 0.3 s |
| Zenit | 96 | 1 062 ms | 2 747 ms | 1 | 84.7 s | — | 0.9 s |
| Winline | 88 | 1 009 ms | 3 200 ms | 6 | 13.4 s | 35.9 s | 0.8 s |
| Melbet | 5 | 22.2 s | 42.2 s | 4 | 22.2 s | 42.2 s | 14.0 s |
| Stake | 9 | 15.2 s | 16.2 s | 3 | 15.4 s | 61.3 s | 7.4 s |
| Roobet | 1 | — | — | 0 | — | — | 4.7 days (live not active) |

## Conclusions

- **Olimpbet is not a 30-second poller**: snapshots arrive around 0.5 s. Its odds changed at a median of 6.4 s and p95 24.9 s in this window; a 30 s-old quote means the bookmaker had not changed that selection yet.
- **BetBy white-labels** publish every ~0.5 s, but their native book updates can be ~30 s. Polling faster cannot manufacture a changed price.
- **Polymarket** is currently the fastest observed native source: median price change 699 ms.
- **Melbet** is the outlier: only 5 snapshots in 120 s because proxy/direct route failures still occur; this needs a stable route.
- **Stake** is on the old browser path at 15 s; persistent mode is not enabled.
- **Roobet** has no active live worker; its stored snapshot is days old.
- The 14 live worker processes already exist. “14 delta workers” is only possible for sources exposing push/version streams; JSON/browser sources require polling.

## Current resource profile

At the time of the audit, 14 live workers used approximately:

- **3.25 GB working set total**;
- **0.35 CPU cores** over a 10-second sample;
- Stake is the largest single worker (~0.75 GB working set);
- browser workers dominate memory, not the HTTP pollers.

Going from 1 s to 0.5 s for all JSON sources would roughly double request volume. The CPU increase is likely modest at current load, but the network/venue rate-limit risk is not; BetBy must use cursor/state merge rather than full snapshots.
