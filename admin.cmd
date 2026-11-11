@echo off
chcp 65001 >nul
title Project756 - local admin
setlocal EnableExtensions
cd /d "%~dp0"

echo ============ Project756 local admin ============
echo  URL:  http://127.0.0.1:4001
echo  This panel is loopback-only. Do not expose port 4001 through a tunnel.
echo  It runs independently from the public backend/frontend.
echo =================================================
echo.

netstat -ano | findstr /c:":4001 " | findstr /i "LISTENING" >nul 2>nul
if not errorlevel 1 (
  echo [!] Port 4001 is busy - the admin panel may already be running.
  echo     Open http://127.0.0.1:4001
  pause
  exit /b 1
)

where npm.cmd >nul 2>nul
if not errorlevel 1 goto npmok
if exist "%ProgramFiles%\nodejs\npm.cmd" set "PATH=%ProgramFiles%\nodejs;%PATH%" & goto npmok
echo [!] npm not found. Install Node.js 22.5 or newer.
pause
exit /b 1
:npmok

call npm.cmd run admin --workspace backend
echo.
echo Admin panel stopped with code %ERRORLEVEL%.
pause
