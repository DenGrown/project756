# Browser-method benchmarks

Independent, read-only measurements for the browser/WS acceleration methods.
These scripts are diagnostics only; they are not imported by production code.

Safety rules used by every script:

- no production profile is opened; Stake/Winline/BetBoom use copies under
  `C:\Users\Den\AppData\Local\Temp\opencode\bench-profiles\`;
- no production service is restarted and no production DB is opened;
- a Cloudflare/Kasada/QRATOR challenge is reported as `BLOCKED`, never solved;
- production code is not modified.

## Commands

```powershell
# Production-log baseline, last 2 hours
node tools/bench/log-baseline.mjs 2

# 1win prematch quiet timer, esports scope, 5 paired runs
npx.cmd tsx tools/bench/onewin-quiet.ts 5 500

# BetBoom catalogue + idle 3000/500 + live feed
npx.cmd tsx tools/bench/betboom-idle.ts 3 C:/Users/Den/AppData/Local/Temp/opencode/bench-profiles/betboom-live-en

# Stake: 3 permanent live tabs vs 3 page.goto per cycle
npx.cmd tsx tools/bench/stake-tabs.ts C:/Users/Den/AppData/Local/Temp/opencode/bench-profiles/stake-live-en2 3

# Winline: current four-tab scroll vs in-place read; live route may be challenged
npx.cmd tsx tools/bench/winline-persistent.ts C:/Users/Den/AppData/Local/Temp/opencode/bench-profiles/winline-live-en2 2
# Same prematch pass without retrying the challenged live route
npx.cmd tsx tools/bench/winline-persistent.ts C:/Users/Den/AppData/Local/Temp/opencode/bench-profiles/winline-live-en2 1 --prematch-only

# Winline focused MutationObserver probe (prematch route)
npx.cmd tsx tools/bench/winline-mo.ts C:/Users/Den/AppData/Local/Temp/opencode/bench-profiles/winline-live-en2
```

`tools/bench/package.json` marks this directory as ESM so the TypeScript
scripts can use top-level `await` under `tsx`.
