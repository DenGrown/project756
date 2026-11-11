@echo off
chcp 65001 >nul
title Project756 backend
cd /d "%~dp0.."

where npm.cmd >nul 2>nul
if not errorlevel 1 goto npmok
if exist "%ProgramFiles%\nodejs\npm.cmd" set "PATH=%ProgramFiles%\nodejs;%PATH%" & goto npmok
echo [!] npm not found. Install Node.js 22.5 or newer.
pause
exit /b 1
:npmok

set "LOGDIR=%~dp0..\logs"
if not exist "%LOGDIR%" mkdir "%LOGDIR%"
echo [backend] npm run dev:backend   log: %LOGDIR%\backend.log
node "%~dp0log-host.mjs" backend npm.cmd run dev:backend
echo [backend] exited with code %ERRORLEVEL%
