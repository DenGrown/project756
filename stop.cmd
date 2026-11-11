@echo off
chcp 65001 >nul
title Project756 - stop
setlocal EnableExtensions
cd /d "%~dp0"
set "NO_PAUSE=0"
if /I "%~1"=="--no-pause" set "NO_PAUSE=1"

echo Stopping Project756...

REM 1) Whatever listens on the API / frontend ports, with its child tree.
call :killport 4000
call :killport 5173

REM 2) The launcher windows, in case the process died but the window stayed.
taskkill /FI "WINDOWTITLE eq Project756 backend" /T /F >nul 2>nul
taskkill /FI "WINDOWTITLE eq Project756 frontend" /T /F >nul 2>nul
taskkill /FI "WINDOWTITLE eq Project756 - start" /T /F >nul 2>nul

REM 3) Orphaned collector Chromium: only our own profiles, never the user's browser.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'chrome.exe' -and ($_.CommandLine -match 'Project756' -or $_.CommandLine -match 'profiles') }; if (@($p).Count -gt 0) { foreach ($x in $p) { Start-Process -FilePath taskkill -ArgumentList ('/PID ' + $x.ProcessId + ' /T /F') -NoNewWindow -Wait -ErrorAction SilentlyContinue }; Write-Host ('Orphaned collector Chromium stopped: ' + @($p).Count) } else { Write-Host 'No orphaned collector Chromium.' }"

REM 4) Orphaned dev-server wrappers (tsx watch survives its child being killed).
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'Project756' -and $_.CommandLine -notmatch 'admin' -and ($_.CommandLine -match 'tsx' -or $_.CommandLine -match 'watch src/index') }; if (@($p).Count -gt 0) { foreach ($x in $p) { Start-Process -FilePath taskkill -ArgumentList ('/PID ' + $x.ProcessId + ' /T /F') -NoNewWindow -Wait -ErrorAction SilentlyContinue }; Write-Host ('Orphaned dev wrappers stopped: ' + @($p).Count) } else { Write-Host 'No orphaned dev wrappers.' }"

ping -n 3 127.0.0.1 >nul

set "STILL="
call :portbusy 4000 && set "STILL=1"
call :portbusy 5173 && set "STILL=1"
if defined STILL (
  echo [!] Something still listens on 4000/5173. Check: netstat -ano ^| findstr ":4000 :5173"
) else (
  echo Done: API and frontend are stopped.
)
if "%NO_PAUSE%"=="0" pause
exit /b 0

:killport
for /f "tokens=5" %%P in ('netstat -ano ^| findstr /c:":%1 " ^| findstr /i "LISTENING"') do (
  echo   port %1: killing PID %%P and its children
  taskkill /PID %%P /T /F >nul 2>nul
)
exit /b 0

:portbusy
netstat -ano | findstr /c:":%1 " | findstr /i "LISTENING" >nul 2>nul
exit /b %ERRORLEVEL%
