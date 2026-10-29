@echo off
chcp 65001 >nul
title Project756 - start
setlocal EnableExtensions
cd /d "%~dp0"

REM ==================================================================
REM  STARTUP SETTINGS - edit this block only; no need to touch the code.
REM  Russian explanation of every switch: docs\RUN.md
REM ==================================================================

REM Venues to collect. Remove the ones you do not want.
REM gamdom is its own OneBitTech platform (not BetBy); it has a dedicated
REM HTTP adapter now, so it is listed here like the other books.
set "ENABLED_SOURCES=1win,polymarket,kalshi,duel,bcgame,roobet,riobet,500casino,cloudbet,gamdom,olimpbet,pari,fonbet,shuffle,stake,winline,csgopositive"

REM Kalshi is reachable only from a non-RU exit. These free proxies rotate:
REM when Kalshi shows degraded, test both and swap the working one in here.
set "KALSHI_PROXY_URL=http://194.67.120.148:10808"

REM hub = one API process that also supervises the per-venue workers.
set "COLLECTOR_MODE=hub"

REM Refresh cadence. The books answer over plain HTTP in 2-4 s, so 12 s is
REM cheap and closes most of the gap to the fast commercial scanners; waiting
REM 60 s meant a line that moved half a minute ago was still shown at its old
REM price. Polymarket's own read takes ~12 s, so it gets 25 s. Kalshi is slow
REM and rate-limited by its proxy: its sweep dominates and it keeps 30 s.
set "COLLECTOR_INTERVAL_MS=12000"
set "COLLECTOR_INTERVAL_MS_POLYMARKET=25000"
set "COLLECTOR_INTERVAL_MS_KALSHI=30000"
REM Gamdom reads a rotating slice of its per-league line: 60 s keeps the request
REM volume sane while still covering the book over a few cycles.
set "COLLECTOR_INTERVAL_MS_GAMDOM=60000"
REM Cloudbet walks a catalogue and reads the top competitions per sport; one
REM cycle is ~40 small JSON requests, so a minute is the polite cadence.
set "COLLECTOR_INTERVAL_MS_CLOUDBET=60000"
REM 1win: prematch catalogue + one Socket.IO session that pushes base odds.
set "COLLECTOR_INTERVAL_MS_1WIN=60000"
REM Stake is browser-only (Kasada); four sport pages per cycle.
set "COLLECTOR_INTERVAL_MS_STAKE=120000"
REM Olimpbet's top line is one ~14 MB JSON; once a minute is plenty.
set "COLLECTOR_INTERVAL_MS_OLIMPBET=60000"
REM PARI's listBase packet is ~15 MB; once a minute is plenty.
set "COLLECTOR_INTERVAL_MS_PARI=60000"
REM Fonbet runs the same packet as PARI; one host answers a ~15 MB payload.
set "COLLECTOR_INTERVAL_MS_FONBET=60000"
REM Shuffle needs one HTML read per fixture for its id, so it is the slowest:
REM two leagues per sweep, three minutes between sweeps.
set "COLLECTOR_INTERVAL_MS_SHUFFLE=180000"
REM Winline is browser-only: one Chromium reads the rendered cards. It must be
REM a real (off-screen) window - headless loads only ~40 cards instead of 450.
set "COLLECTOR_INTERVAL_MS_WINLINE=120000"
set "WINLINE_HEADED=true"
REM CSGOPositive is esports-only behind Cloudflare: browser contour, 90 s.
set "COLLECTOR_INTERVAL_MS_CSGOPOSITIVE=90000"
REM The hub recomputes only when a worker actually wrote a new snapshot, so a
REM short interval costs almost nothing between updates.
set "COLLECTOR_HUB_INTERVAL_MS=5000"

REM Live is cheap now: the in-play book is polled over the same HTTP endpoints as
REM prematch, so there is no extra Chromium. It stays esports-only by product rule.
REM Set false to switch the live contour off again.
set "LIVE_SUPERVISOR_ENABLED=true"
REM http (default) polls /api/v4/live/... every LIVE_REFRESH_MS; browser is the
REM old keep-tab-open fallback and needs one Chromium per venue.
set "LIVE_TRANSPORT=http"

REM Mandatory traded-volume floor for prediction markets (USD).
REM 200 keeps most of the Polymarket line; 500 is the stricter setting.
set "MIN_PREDICTION_MARKET_VOLUME_USD=200"

REM BetBy books (BC.Game, Duel, Roobet, Riobet) are read over plain HTTP by
REM default. Browser fallback is OFF: if a book cannot be read, the source goes
REM degraded and we fix the endpoint - instead of silently spending ~1.3 GB on a
REM Chromium that would fail the same way. Turn on only to diagnose a venue.
set "BETBY_BROWSER_FALLBACK=false"

REM Diagnostics. true  = the ROI slider in the UI can go below zero so near
REM                        misses are visible (marked as diagnostic rows).
REM                 false = only genuine arbitrage is listed.
set "ARB_INCLUDE_NON_ARB=true"

REM Venue browser: headed lets you solve a security check by hand once.
set "SCRAPE_HEADED=true"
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
echo  Venues:    %ENABLED_SOURCES%
echo  Live:      %LIVE_SUPERVISOR_ENABLED%
echo  Volume floor: $%MIN_PREDICTION_MARKET_VOLUME_USD%
echo  Telegram:  %TELEGRAM_CHAT_ID%
echo ====================================
echo.

where npm.cmd >nul 2>nul
if not errorlevel 1 goto npmok
if exist "%ProgramFiles%\nodejs\npm.cmd" set "PATH=%ProgramFiles%\nodejs;%PATH%" & goto npmok
echo [!] npm not found. Install Node.js 22.5 or newer, then run this again.
pause
exit /b 1
:npmok

call :portbusy 4000
if not errorlevel 1 (
  echo [!] Port 4000 is busy - the backend looks already running. Run stop.cmd first.
  pause
  exit /b 1
)
call :portbusy 5173
if not errorlevel 1 (
  echo [!] Port 5173 is busy - the frontend looks already running. Run stop.cmd first.
  pause
  exit /b 1
)

if not exist "%~dp0logs" mkdir "%~dp0logs"
type nul > "%~dp0logs\backend.log"
type nul > "%~dp0logs\frontend.log"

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
echo Starting frontend (http://127.0.0.1:5173)...
start "Project756 frontend" /min cmd /c "%~dp0tools\frontend.cmd"

echo.
echo Ready.  Open:  http://127.0.0.1:5173
echo.
echo  Logs:   logs\backend.log   logs\frontend.log
echo  Stop:   stop.cmd
echo  Status: status.cmd
echo  Manual: docs\RUN.md  (Russian)
echo.
echo Reminder: Cloudflare WARP must be Connected for the bookmaker venues,
echo otherwise their pages will not open.
echo.
pause
exit /b 0

:portbusy
netstat -ano | findstr /c:":%1 " | findstr /i "LISTENING" >nul 2>nul
exit /b %ERRORLEVEL%
