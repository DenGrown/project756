@echo off
chcp 65001 >nul
title Project756 frontend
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
echo [frontend] vite on 127.0.0.1:5173   log: %LOGDIR%\frontend.log
call npm.cmd run dev --workspace frontend -- --host 127.0.0.1 >> "%LOGDIR%\frontend.log" 2>&1
echo [frontend] exited with code %ERRORLEVEL%
