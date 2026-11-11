@echo off
chcp 65001 >nul
title Project756 - start
setlocal EnableExtensions
cd /d "%~dp0"

REM The local admin panel uses these flags to start one process without
REM disturbing the other. No argument keeps the normal full start.
set "START_BACKEND=1"
set "START_FRONTEND=1"
set "NO_PAUSE=0"
if /I "%~1"=="--backend-only" set "START_FRONTEND=0"
if /I "%~1"=="--frontend-only" set "START_BACKEND=0"
if /I "%~1"=="--no-pause" set "NO_PAUSE=1"
if /I "%~2"=="--no-pause" set "NO_PAUSE=1"

REM ==================================================================
REM  STARTUP SETTINGS - edit this block only; no need to touch the code.
REM  Russian explanation of every switch: docs\RUN.md
REM ==================================================================

REM Product scope. Only esports is collected, matched and shown. Set to
REM "all" only for a deliberate all-sports diagnostic run.
set "ENABLED_SPORTS=esports"

REM Local auth. First start creates admin/admin and writes a one-time password
REM to data\initial-admin-password.txt. Set ADMIN_PASSWORD explicitly to choose
REM it yourself (at least 8 characters). Use AUTH_COOKIE_SECURE=true behind an
REM HTTPS tunnel; false is correct for localhost HTTP.
set "ADMIN_USERNAME=admin"
set "AUTH_COOKIE_SECURE=false"
set "AUTH_SESSION_TTL_HOURS=168"
REM Local operator panel, always loopback-only.
set "ADMIN_HOST=127.0.0.1"
set "ADMIN_PORT=4001"
REM Optional Windows service names for panel start/stop (NSSM/sc.exe).
REM set "P756_BACKEND_SERVICE=Project756Backend"
REM set "P756_FRONTEND_SERVICE=Project756Frontend"

REM Venues to collect. Remove the ones you do not want.
REM Shuffle is not listed: its configured leagues are soccer/baseball, so it
REM has no esports line to contribute.
REM Stake is browser-only; the persistent profile keeps its Cloudflare
REM clearance. It reads only the /ru CS2 and League of Legends pages.
set "ENABLED_SOURCES=1win,polymarket,kalshi,duel,bcgame,betboom,roobet,riobet,500casino,cloudbet,melbet,olimpbet,pari,fonbet,winline,zenit,stake"

REM Kalshi is reachable only from a non-RU exit. These free proxies rotate:
REM when Kalshi shows degraded, test both and swap the working one in here.
set "KALSHI_PROXY_URL=http://194.67.120.148:10808"
REM Nested REST: fewer requests; rollback to the classic sweep with false.
set "KALSHI_NESTED_REST=true"

REM hub = one API process that also supervises the per-venue workers.
set "COLLECTOR_MODE=hub"

REM Refresh cadence. The target is a 15 s prematch cycle. Each worker starts
REM its next read 15 s after the previous one STARTED, so a source that takes
REM 25 s to answer will naturally run at 25 s; overlap is never allowed.
set "COLLECTOR_INTERVAL_MS=15000"
set "COLLECTOR_INTERVAL_MS_POLYMARKET=15000"
set "COLLECTOR_INTERVAL_MS_KALSHI=15000"
REM Cloudbet reads its four esports catalogues.
set "COLLECTOR_INTERVAL_MS_CLOUDBET=15000"
REM 1win: prematch catalogue + one Socket.IO session that pushes base odds.
set "COLLECTOR_INTERVAL_MS_1WIN=15000"
REM Stake is browser-only (Kasada); five esports/game pages per cycle. A full
REM page pass may take longer than 15 s; the next pass starts immediately after.
set "COLLECTOR_INTERVAL_MS_STAKE=15000"
REM Winline is browser-only: one Chromium reads the rendered cards. It must be
REM a real headed window - headless loads only ~40 cards instead of 450.
set "COLLECTOR_INTERVAL_MS_WINLINE=15000"
set "WINLINE_HEADED=true"
REM Separate profile from the prematch Winline Chromium; both run at once.
set "WINLINE_LIVE_PROFILE=winline-live-en2"
set "SCRAPE_STAKE_LIVE_PROFILE=C:\Project756\packages\backend\data\profiles\stake-live-en2"
set "BETBOOM_LIVE_PROFILE_DIR=C:\Project756\packages\backend\data\profiles\betboom-live-en"
REM Live reads sport-tree immediately; HTML catalogue refreshes in background.
set "BETBOOM_CATALOG_BACKGROUND=true"
set "BETBOOM_LIVE_IDLE_MS=500"
REM Drop a retained BetBoom pair when the venue has not refreshed it for 20 s.
set "BETBOOM_LIVE_MAX_QUOTE_AGE_MS=20000"
REM Olimpbet's esports line is a dedicated vids[]=112 JSON.
set "COLLECTOR_INTERVAL_MS_OLIMPBET=15000"
REM Revalidate with If-Modified-Since; rollback with false.
set "OLIMPBET_CONDITIONAL_GET=true"
REM PARI/Fonbet listBase packets are large (~15 MB each); 15 s is the product
REM target, actual cadence follows the network if a read takes longer.
set "COLLECTOR_INTERVAL_MS_PARI=15000"
set "COLLECTOR_INTERVAL_MS_FONBET=15000"
REM One full pipeline pass per second. It still runs only when the live batch
REM signature changes, but this caps the engine at 1 Hz instead of 2 Hz.
set "COLLECTOR_HUB_INTERVAL_MS=1000"

REM Live is cheap now: the in-play book is polled over the same HTTP endpoints as
REM prematch, so there is no extra Chromium. It stays esports-only by product rule.
REM Set false to switch the live contour off again.
set "LIVE_SUPERVISOR_ENABLED=true"
REM http (default) polls /api/v4/live/... every LIVE_REFRESH_MS. 500 ms is the
REM product target; each source still waits for its own response, so a slow
REM venue cannot overlap requests.
set "LIVE_REFRESH_MS=500"
set "ONEWIN_LIVE_WS_WAIT_MS=750"
REM 1win quiet-tail after the last pushed frame. Rollback: 2500.
set "ONEWIN_QUIET_MS=500"
set "LIVE_SNAPSHOT_MAX_AGE_MS=15000"
set "MAX_LIVE_QUOTE_AGE_MS=10000"
set "MAX_LIVE_LEG_SKEW_MS=10000"
REM Native live paths. Roobet stays prematch-only in VENUE_PROFILES.
set "SCRAPE_LIVE_1WIN=true"
set "SCRAPE_LIVE_OLIMPBET=true"
set "SCRAPE_LIVE_POLYMARKET=true"
REM Gamma catalog: start_time window + 45 s cache; false restores the old query.
set "POLYMARKET_GAMMA_FILTER=true"
set "SCRAPE_LIVE_DUEL=true"
set "SCRAPE_LIVE_CLOUDBET=true"
set "SCRAPE_LIVE_MELBET=true"
set "SCRAPE_LIVE_ZENIT=true"
set "SCRAPE_LIVE_FONBET=true"
set "SCRAPE_LIVE_WINLINE=true"
set "SCRAPE_LIVE_STAKE=true"
set "SCRAPE_LIVE_BETBOOM=true"
REM Native JSON live books are cheap enough for a ~1 s cadence. Browser
REM sources stay slower because they render a full page, not a JSON delta.
set "LIVE_REFRESH_MS_DUEL=500"
set "LIVE_REFRESH_MS_CLOUDBET=1000"
set "LIVE_REFRESH_MS_MELBET=1000"
set "LIVE_REFRESH_MS_ZENIT=1000"
set "LIVE_REFRESH_MS_FONBET=1000"
REM Fonbet lives on a version/delta cursor: ~100 KB patches every second,
REM with one full listBase resync per minute as the deletion/drift backstop.
set "FONBET_LIVE_FULL_SNAPSHOT_MS=60000"
set "LIVE_REFRESH_MS_WINLINE=1000"
REM Stake's historical path performs three full page navigations; keep it off
REM the fast cadence until the persistent-tab shadow is promoted.
set "LIVE_REFRESH_MS_STAKE=15000"
REM BetBoom is a persistent protobuf socket; the read loop can check it every
REM 500 ms without opening a browser or reconnecting the socket.
set "LIVE_REFRESH_MS_BETBOOM=500"
REM BetBy white-label workers use the version/delta chain rather than a full
REM snapshot each poll. Three hops match the observed cursor depth; 0 disables
REM delta reads. A partial chain is retried as a full read on the next cycle.
set "LIVE_BETBY_DELTA_HOPS=3"
REM Explicit fast cadence for the remaining native HTTP live workers.
set "LIVE_REFRESH_MS_OLIMPBET=500"
set "LIVE_REFRESH_MS_POLYMARKET=500"
set "LIVE_REFRESH_MS_500CASINO=500"
set "LIVE_REFRESH_MS_BCGAME=500"
set "LIVE_REFRESH_MS_RIOBET=500"
set "LIVE_REFRESH_MS_ROOBET=500"
REM 1win: one long-lived Socket.IO connection, stateful delta merge.
REM Prices that do not change are still valid while the socket is healthy;
REM the engine's 10 s live-quote age gate remains the final safety check.
set "SCRAPE_LIVE_1WIN_STATEFUL=true"
set "SCRAPE_LIVE_1WIN_LONG_SOCKET=true"
set "ONEWIN_LONG_MAX_PRICE_AGE_MS=0"
REM http (default); browser is the old keep-tab-open fallback.
set "LIVE_TRANSPORT=http"

REM Canonical Polymarket live: provider-sourced match status + CLOB market WS.
REM Gating only makes a match live when the provider reports it running; the
REM schedule is never used as proof of live. Keep the max-age guard so a quiet
REM or finished match cannot remain live indefinitely.
set "EVENT_STATUS_ENABLED=true"
set "POLYMARKET_SPORTS_WS_ENABLED=true"
set "POLYMARKET_CLOB_WS_ENABLED=true"
set "EVENT_STATUS_LIVE_GATING=true"
set "EVENT_STATUS_MAX_AGE_MS=600000"

REM Mandatory traded-volume floor for prediction markets (USD).
REM 200 keeps most of the Polymarket line; 500 is the stricter setting.
set "MIN_PREDICTION_MARKET_VOLUME_USD=200"

REM Operator depth policy: assume every venue can fill a $1000 leg, so displayed
REM book depth does not veto a variant. Set false to enforce venue liquidity.
set "ASSUME_UNIVERSAL_DEPTH=true"
set "UNIVERSAL_DEPTH_USD=1000"

REM Users must not trigger full pipeline cycles from the UI/API. The scheduler
REM continues automatically. Set true only for local operator diagnostics.
set "ALLOW_MANUAL_RUN=false"

REM USD/RUB reference rate for native leg stakes and the header switch.
REM auto: Coinbase market rate, then the official Bank of Russia rate.
REM Set USD_RUB_RATE to pin a manual rate (for example 80.63) and skip the net.
set "RATES_PROVIDER=auto"
REM set "USD_RUB_RATE=80.63"

REM BetBy books (BC.Game, Duel, Roobet, Riobet) are read over plain HTTP by
REM default. Browser fallback is OFF: if a book cannot be read, the source goes
REM degraded and we fix the endpoint - instead of silently spending ~1.3 GB on a
REM Chromium that would fail the same way. Turn on only to diagnose a venue.
set "BETBY_BROWSER_FALLBACK=false"
REM A healthy esports-only BetBy book can be 148-180 quotes; 200 rejected it.
set "BETBY_HTTP_MIN_QUOTES=80"

REM Log hygiene: rotate at 50 MB or at local midnight; keep archives for
REM 10.5 days (1.5 weeks), then delete them. The log host owns the file, so
REM rotation remains safe while the dev server is writing to it.
set "LOG_MAX_BYTES=52428800"
set "LOG_RETENTION_DAYS=10.5"

REM Diagnostics. true  = the ROI slider in the UI can go below zero so near
REM                        misses are visible (marked as diagnostic rows).
REM                 false = only genuine arbitrage is listed.
set "ARB_INCLUDE_NON_ARB=false"
REM Local admin diagnostics only: set ARB_INCLUDE_NON_ARB=true and keep the
REM negative floor at -3% so the engine does not scan thousands of losers.
set "DIAGNOSTIC_FLOOR_ROI_PERCENT=-3"

REM Venue browser: headed lets you solve a security check by hand once.
set "SCRAPE_HEADED=true"
REM Full Chromium windows start minimized to the taskbar. Set normal to keep
REM them visible but behind other windows, or offscreen for the old placement.
set "SCRAPE_WINDOW_MODE=minimized"
set "SCRAPE_SETTLE_MS=7000"
set "SCRAPE_HUMAN_WAIT_MS=120000"
set "SCRAPE_VENUE_BUDGET_MS=75000"
set "KALSHI_CYCLE_BUDGET_MS=180000"

REM ==================================================================

REM Local, untracked overrides and secrets (Telegram bot, personal switches).
REM Kept out of the repository on purpose; start.cmd works without the file.
if exist "%~dp0.env.local.cmd" (
  call "%~dp0.env.local.cmd"
  echo Loaded local settings from .env.local.cmd
)

echo.
echo ============ Project756 ============
echo  Mode:      %COLLECTOR_MODE%
echo  Sports:    %ENABLED_SPORTS%
echo  Venues:    %ENABLED_SOURCES%
echo  Live:      %LIVE_SUPERVISOR_ENABLED%
echo  Volume floor: $%MIN_PREDICTION_MARKET_VOLUME_USD%
echo  Depth:     assumed $%UNIVERSAL_DEPTH_USD% per leg (ASSUME_UNIVERSAL_DEPTH=%ASSUME_UNIVERSAL_DEPTH%)
echo  USD/RUB:   %RATES_PROVIDER% (manual=%USD_RUB_RATE%)
echo  Telegram:  %TELEGRAM_CHAT_ID%
echo ====================================
echo.

where npm.cmd >nul 2>nul
if not errorlevel 1 goto npmok
if exist "%ProgramFiles%\nodejs\npm.cmd" set "PATH=%ProgramFiles%\nodejs;%PATH%" & goto npmok
echo [!] npm not found. Install Node.js 22.5 or newer, then run this again.
if "%NO_PAUSE%"=="0" pause
exit /b 1
:npmok

if "%START_BACKEND%"=="1" (
  call :portbusy 4000
  if not errorlevel 1 (
    echo [!] Port 4000 is busy - the backend looks already running. Run stop.cmd first.
    if "%NO_PAUSE%"=="0" pause
    exit /b 1
  )
)
if "%START_FRONTEND%"=="1" (
  call :portbusy 5173
  if not errorlevel 1 (
    echo [!] Port 5173 is busy - the frontend looks already running. Run stop.cmd first.
    if "%NO_PAUSE%"=="0" pause
    exit /b 1
  )
)

if not exist "%~dp0logs" mkdir "%~dp0logs"
REM Do not truncate logs here: a previous tsx watch parent can still hold the
REM file for a few seconds after its API child is killed, and `type nul >`
REM would abort the panel's start action. tools\*.cmd append instead.

if "%START_BACKEND%"=="1" goto startbackend
goto startfront

:startbackend
echo Starting backend (API on 127.0.0.1:4000)...
start "Project756 backend" /min cmd /c "%~dp0tools\backend.cmd"

echo Waiting for the API (the first start compiles TypeScript, so up to ~2 min)...
set /a WAITED=0
set /a STEPS=0
:waitapi
ping -n 4 127.0.0.1 >nul
set /a WAITED+=3
curl -s -o nul http://127.0.0.1:4000/api/health >nul 2>nul
if not errorlevel 1 goto apiready
set /a STEPS+=1
if %STEPS% EQU 5 echo   waiting... %WAITED% s   see logs\backend.log
if %STEPS% EQU 5 set /a STEPS=0
if %WAITED% LSS 150 goto waitapi
echo [!] The API did not answer within 150 s. Check logs\backend.log
goto startfront

:apiready
echo API is up after %WAITED% s.

:startfront
if "%START_FRONTEND%"=="1" (
  echo Starting frontend ^(http://127.0.0.1:5173^)...
  start "Project756 frontend" /min cmd /c "%~dp0tools\frontend.cmd"
)

echo.
if "%START_FRONTEND%"=="1" echo Ready.  Open:  http://127.0.0.1:5173
if "%START_BACKEND%"=="1" echo Ready.  API:   http://127.0.0.1:4000
echo  Admin:  run admin.cmd  ^(http://127.0.0.1:4001, loopback only^)
echo.
echo  Logs:   logs\backend.log   logs\frontend.log
echo  Stop:   stop.cmd
echo  Status: status.cmd
echo  Manual: docs\RUN.md  (Russian)
echo.
echo Reminder: Cloudflare WARP must be Connected for the bookmaker venues,
echo otherwise their pages will not open.
echo.
if "%NO_PAUSE%"=="0" pause
exit /b 0

:portbusy
netstat -ano | findstr /c:":%1 " | findstr /i "LISTENING" >nul 2>nul
exit /b %ERRORLEVEL%

