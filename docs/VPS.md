# Running on a VPS

The app is two processes: a Fastify + SQLite backend and a static frontend.
Nothing needs a database server, a build step at runtime, or root.

## Requirements

- **Node.js 24** (the backend uses the built-in `node:sqlite`; there is no
  native module to compile). Verify with `node -v`.
- ~512 MB RAM for the backend. The **browser-session scraper** venues need a
  full Chromium and considerably more RAM — budget ~1.5–2 GB per venue if you
  enable them, or run them on a separate worker.
- Outbound HTTPS.

## Environment

No `.env` file is required; the defaults are safe. Copy `.env.example` to
`.env` and set what you need:

| Variable | Default | Purpose |
|---|---|---|
| `ENABLED_SOURCES` | `polymarket,kalshi,duel,bcgame,roobet,riobet` | Comma-separated venue ids to poll; headed browser and accessible sportsbook required for books. |
| `PORT` | `4000` | Backend HTTP port. |
| `HOST` | `127.0.0.1` | Bind address. |
| `DATABASE_FILE` | `./data/project756.db` | SQLite path — put it on persistent storage. |
| `SCRAPE_HEADED` | `true` | Keeps Chromium headed so the sportsbook engine loads on sites that leave the iframe blank headless. |
| `SCRAPE_SETTLE_MS` | `20000` | How long a page is given to hydrate before reading. |
| `SCRAPE_HUMAN_WAIT_MS` | `120000` | How long a scraped page waits for a manual challenge solve. |
| `SCRAPE_PROFILE_DIR` | `./data/profiles` | Persistent browser profile per venue. |
| `SCRAPE_BLOCK_ASSETS` | `false` | Abort images/media/fonts (and Chromium's image flag) to cut page weight. Off by default: on a fresh profile it can stop the sportsbook engine from hydrating, which also broke live sessions. Never enable it for live (`launchArgsFor(false)`). This global switch affects only the shared BetBy context. |
| `SCRAPE_BLOCK_ASSETS_WINLINE` | `false` | Per-source opt-in for Winline's standalone Chromium. Blocks images/media/fonts and adds `--blink-settings=imagesEnabled=false`; independent of `SCRAPE_BLOCK_ASSETS`. Only enable after verifying cards still render on the existing profile. |
| `BETBY_TRANSPORT` | `auto` | `http` reads the BetBy book over plain HTTP (no browser, ~0 RAM), `browser` keeps the rendered-page path, `auto` falls back to the browser only when HTTP comes back too small. Per venue: `BETBY_TRANSPORT_<VENUE>`. |
| `BETBY_BROWSER_FALLBACK` | `true` | `false` forbids Chromium for BetBy books entirely. |
| `BETBY_HTTP_MIN_QUOTES` | `200` | Below this the HTTP read counts as broken and (in `auto`) the browser takes over. |
| `BROWSER_JS_HEAP_MB` | `1024` | V8 heap ceiling per Chromium. Too small and the sportsbook fails to hydrate while parsing its large JSON snapshots. |
| `BROWSER_RECYCLE_CYCLES` | `20` | Recycle a venue's persistent Chromium context every N prematch cycles so memory cannot grow over multi-day runs. `0` or less disables recycling; the saved profile survives each recycle. |
| `GATE_COOLDOWN_MS` | `600000` | Pause a venue after an unresolved security check instead of retrying every cycle. |
| `LIVE_REFRESH_MS` | `12000` | Re-read interval of the keep-tab-open live worker (min 5000). |
| `LIVE_SNAPSHOT_MAX_AGE_MS` | `60000` | A live snapshot older than this is not treated as a current price. |
| `LIVE_SUPERVISOR_ENABLED` | `false` | Live is opt-in (extra traffic). With the HTTP transport it no longer costs a Chromium per venue. |
| `LIVE_TRANSPORT` | `http` | `http` polls `/api/v4/live/...` every `LIVE_REFRESH_MS` with no browser; `browser` keeps the keep-tab-open session. |
| `SCRAPE_LIVE_<VENUE>` | per venue | Enable/disable live for one venue (Duel is `false` by default). A venue's prematch page also ships in-play prices, but those are dropped from the prematch snapshot — live comes only from live workers. |
| `MIXED_MAX_PLAUSIBLE_ROI_PERCENT` | `5` | Above this ROI a mixed bookmaker/contract basket is reported with a warning. |
| `STRICT_MIXED_CEILING` | `false` | `true` hides such baskets until the fixture is confirmed by hand. |
| `MIN_PREDICTION_MARKET_VOLUME_USD` | `200` | Traded volume (USD) of the prediction MARKET itself — not the event — required before a contract leg is trusted. `500` is the stricter setting. |
| `REQUIRE_PREDICTION_VOLUME` | `true` | Mandatory gate: a contract leg with no published volume, or below the floor, drops the whole comparison. |
| `REQUIRE_SINGLE_MATCH_SCOPE` | `true` | Mandatory gate: a leg whose own wording describes a series, aggregate or season market (`best of 7 games`, `series winner`, `total games played`) drops the comparison — such a price is not one match. |
| `REQUIRE_LIQUIDITY` | `false` | Optional strict depth check: drop a basket whose stake does not fit at the quoted ask. Off by default — the row stays with an "insufficient displayed liquidity" note. |
| `MIN_SOURCE_INTERVAL_MS` | `30000` | Per-venue politeness floor. |
| `MIN_GROSS_ROI_PERCENT` | `0.5` | Minimum gross ROI (%) reported. |
| `ARB_INCLUDE_NON_ARB` | `false` | Also report losing combinations (diagnostic). |
| `DIAGNOSTIC_FLOOR_ROI_PERCENT` | `-10` | Lowest ROI (%) kept while diagnostic mode is on. |
| `COLLECTOR_MODE` | `local` | `local`: старый общий опрос; `hub`: читать локальные снимки независимых worker. См. [COLLECTORS.md](COLLECTORS.md). |
| `COLLECTOR_INTERVAL_MS` | `60000` | Интервал worker (минимум 30 с). |
| `COLLECTOR_MAX_SNAPSHOT_AGE_MS` | `180000` | Верхняя граница TTL; фактически не дольше `MAX_QUOTE_AGE_MS` (90 с по умолчанию). |
| `TELEGRAM_ENABLED` | auto | Send Telegram alerts. Defaults to `true` when `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are both set. |
| `TELEGRAM_BOT_TOKEN` | — | Bot token from @BotFather. Empty disables alerts. |
| `TELEGRAM_CHAT_ID` | — | Target chat or channel id for alerts. |
| `TELEGRAM_MIN_ROI_PERCENT` | `6` | Minimum fee-adjusted ROI (%) before an alert is sent. |
| `TELEGRAM_RESEND_MINUTES` | `30` | Don't repeat the same opportunity more often than this (minutes). |

There are **no API keys** to provision: Polymarket and Kalshi are public.
Telegram alerts are optional and use a bot token you create yourself.

## Build and run

```bash
npm ci
npm run build            # frontend bundle + backend type-check
node packages/backend/dist/index.js
```

The frontend bundle in `packages/frontend/dist` can be served by any static
host, or fronted by a reverse proxy that also routes `/api` to the backend.

## Reverse proxy

Terminate TLS in front (Caddy/nginx) and forward `/api` to
`127.0.0.1:4000`, including the SSE stream (`/api/stream`) — set proxy buffering
**off** for that path so updates arrive live:

```nginx
location /api/stream {
  proxy_pass http://127.0.0.1:4000;
  proxy_buffering off;
  proxy_read_timeout 1h;
}
location /api/ { proxy_pass http://127.0.0.1:4000; }
location /     { root /srv/project756/frontend; try_files $uri /index.html; }
```

## systemd unit

```ini
[Unit]
Description=Project756 backend
After=network-online.target

[Service]
WorkingDirectory=/srv/project756
EnvironmentFile=/srv/project756/.env
ExecStart=/usr/bin/node packages/backend/dist/index.js
Restart=always
RestartSec=5
User=project756

[Install]
WantedBy=multi-user.target
```

## Two things that bite on a VPS

1. **Geography.** Several books are geo-restricted. The reference setup reached
   them through a Sweden exit (egress `141.227.160.112`, Stockholm); a bare
   datacenter IP may be rejected or served different prices. Route the scraper's
   browser traffic through the same VPN as your working setup.
2. **No display.** Chromium needs a display. Install `xvfb` and wrap the
   scraper process:

   ```bash
   xvfb-run -a node packages/backend/dist/index.js
   ```

   Keep `SCRAPE_HEADED=true` so the window is real (the DOM only renders when it
   is), and let the persistent profile in `data/profiles/<venue>/` carry the
   solved challenge forward. We never automate solving a challenge.

## Health

- `GET /api/health` — process + scheduler status.
- `GET /api/sources` — per-venue connection state and the real reason when down.
- `GET /api/stats` — last run counters (quotes, events, markets compared, arbs).
