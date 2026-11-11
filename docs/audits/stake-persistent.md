# Stake persistent live tabs: implementation and shadow status

**Date:** 2026-11-08  
**Verdict:** **SHADOW / BLOCKED** — implementation is ready behind a flag, but the clean 10–15 minute A/B run was interrupted by a host network failure and a Cloudflare challenge. The 24–48 hour soak has **not** been run.  
**Production:** unchanged. `STAKE_PERSISTENT_LIVE` is not set, so the live worker still uses the old three-`page.goto` path.

## What is implemented

- `STAKE_PERSISTENT_LIVE` feature flag, default **false**.
- `false`: historical one page + `3 × page.goto` live path.
- `true`: one `BrowserContext`, three persistent live tabs (CS2, Dota 2, LoL), hydrated once and read in place.
- Per-tab soft refresh for new-event discovery, empty-list refresh and stale-mutation refresh.
- `observedAt` = DOM read time; `changedAt` = first time that outcome's raw value changed.
  `metadata.changedAt` and `sourceUpdatedAt` are populated. The engine was not changed.
- Title/body/URL/HTTP 403/429 gate detection. A visible challenge requires a human; it is never clicked or solved automatically.
- Per-tab recovery for closed/crashed pages, wrong URL, blank body and failed hydration.
- CDP JS-heap cap (`JSHeapUsedSize`) per tab, with context recycle by age and cycle budget.
- Separate persistent lifecycle and dispose path; prematch profile `stake-en` is not touched.
- Best-effort Telegram alert on a Cloudflare/Kasada gate, with a five-minute
  de-duplication window (`STAKE_GATE_NOTIFY_COOLDOWN_MS`). The alert is operational
  only: it asks the operator to pass the visible check and never solves it.

Files changed:

- `packages/backend/src/sources/stake.ts`
- `packages/backend/src/sources/stake.test.ts`

No shared `start.cmd`, `live-worker.ts`, registry, types, config, frontend or API files were changed. No commit/reset/clean was performed.

## Env

| Variable | Default | Purpose |
|---|---:|---|
| `STAKE_PERSISTENT_LIVE` | `false` | enable persistent tabs |
| `STAKE_LIVE_SOFT_REFRESH_MS` | `60000` | per-tab soft-refresh period |
| `STAKE_LIVE_EMPTY_REFRESH_MS` | = soft refresh | refresh an empty live list |
| `STAKE_LIVE_STALE_MUTATION_MS` | `max(5×soft, 300000)` | no DOM mutation → refresh |
| `STAKE_LIVE_CONTEXT_MAX_AGE_MS` | `21600000` | context recycle age |
| `STAKE_LIVE_CONTEXT_MAX_CYCLES` | `10000` | context recycle cycle budget |
| `STAKE_LIVE_MEMORY_CAP_MB` | `300` | per-tab JS heap cap; 0 disables |
| `STAKE_LIVE_MEMORY_CHECK_MS` | `60000` | CDP memory check period |
| `STAKE_LIVE_GATE_COOLDOWN_MS` | `60000` | cooldown after a challenge |
| `STAKE_GATE_NOTIFY_COOLDOWN_MS` | `300000` | Telegram gate-alert de-duplication |
| `SCRAPE_HUMAN_WAIT_MS` | `120000` | existing human wait window |
| `SCRAPE_STAKE_LIVE_SETTLE_MS` | `1200` | existing navigation settle |
| `SCRAPE_STAKE_LIVE_PROFILE` | `stake-live-en2` | isolated live profile |

## Tests

```powershell
cd C:\Project756
npm.cmd test --workspace backend
npm.cmd run typecheck --workspace backend
npm.cmd run typecheck:tests --workspace backend
npm.cmd run build --workspace backend
```

Result: **694 tests / 57 files passed**; both typechecks and the backend build passed.

Coverage added by `stake.test.ts` includes flag/rollback behavior, changedAt stability and state reset, gate title/body/URL/403/429, refresh reasons, three-tab in-place reads, tab restart, context memory/age/cycle recycle, and no-refresh-on-each-cycle behavior.

## Shadow evidence

Clean 90-second persistent smoke:

- 17 cycles / ~86 s;
- hydration: CS2 3,220 ms, Dota 2 3,249 ms, LoL 3,045 ms;
- warm read: 8–22 ms for the whole three-tab cycle;
- soft refresh: CS2 ~2.7 s, LoL ~2.65 s;
- prices: 2 quotes / 1 event after render; LoL 0 live rows;
- `changedAt` moved only when prices changed (1.25/3.50 → 1.22/3.80), then stayed stable;
- heap: 47.6–49.1 MB per tab; restarts 0; no challenge.

Clean A/B fragment (~5 minutes):

- current path: 7.4–15.3 s per cycle;
- persistent path: 8–27 ms warm read, ~10.2 s initial hydration;
- on clean cycles both paths produced the same 4 quotes / 2 events, then 2 quotes / 1 event.

Final-code attempt:

- after ~2.5 minutes the host logged `ERR_NETWORK_CHANGED`, `ERR_NAME_NOT_RESOLVED` and `ERR_NETWORK_ACCESS_DENIED`;
- Stake then returned a Cloudflare challenge; both current and persistent runners stopped;
- a second attempt on the warmed temporary profile was challenged on the first navigation;
- after the notification change, a third attempt on another clean temp snapshot was also challenged on the first navigation;
- no CAPTCHA was clicked or solved.

The Telegram notification path was verified separately: `sendAlert` delivered a test message to the configured operator chat. The production path reports gate detection through the same Telegram bot; it is best-effort and never blocks or bypasses the check.

Therefore:

- **10–15 minute clean A/B is not complete;**
- **24-hour soak was not started;**
- production promotion is blocked until both are complete.

Temporary artifacts (outside repo):

`C:\Users\Den\AppData\Local\Temp\opencode\stake-persistent-shadow`

- `shadow-live.ts` — read-only A/B runner;
- `analyze-shadow.mjs` — analysis;
- `current-challenge.json`, `persistent-challenge.json` — challenge evidence;
- `profile-smoke` and two shadow profiles.

## Activation / rollback

Do not enable yet. After a clean 10–15 minute A/B and a 24-hour soak:

```bat
set "STAKE_PERSISTENT_LIVE=true"
```

Restart the live worker/stack once. Ensure no second Chromium owns `stake-live-en2`.

Rollback is immediate:

```bat
set "STAKE_PERSISTENT_LIVE=false"
```

or remove the variable and restart the live worker. The old 3 × `goto` path remains in the source.

## Risks

- No 24-hour soak; main blocker.
- `changedAt` is our observation time, not a server timestamp.
- Engine still uses `observedAt`; `sourceUpdatedAt` is available but not used for freshness decisions.
- Cloudflare/Kasada challenge needs a human; there is no automatic bypass.
- Soft refresh is still a real navigation; three navigations/minute is lower than the old path but anti-bot behavior remains external.
- One profile lock: old and persistent live paths cannot run simultaneously on `stake-live-en2`.
- Context recycle costs ~10 s of hydration every six hours.
- Memory cap is per tab, not for the whole browser context.
