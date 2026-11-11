@echo off
chcp 65001 >nul
title Project756 - status
setlocal EnableExtensions
cd /d "%~dp0"

echo ============ Project756 status ============
call :port 4000 "API"
call :port 5173 "frontend"
call :port 4001 "admin panel"
echo.

REM NOTE: no percent signs anywhere in the PowerShell payload below - in a batch
REM file a single percent starts a variable expansion and would corrupt the script.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='SilentlyContinue'; $tf = Join-Path (Get-Location) 'packages\backend\data\admin-token.txt'; $token = if (Test-Path $tf) { (Get-Content $tf -Raw).Trim() } else { '' }; $headers = @{}; if ($token) { $headers['x-admin-token'] = $token }; try { $h = Invoke-RestMethod 'http://127.0.0.1:4000/api/health' -TimeoutSec 4 } catch { Write-Host 'API is not answering'; exit 1 }; Write-Host ('mode=' + $h.data.collectorMode + '  uptime=' + $h.data.uptimeSeconds + ' s'); $s = Invoke-RestMethod 'http://127.0.0.1:4000/api/sources' -Headers $headers -TimeoutSec 10; $s.data | Select-Object sourceId,status,quotesLastRun | Format-Table -AutoSize | Out-String -Width 120; $c = Invoke-RestMethod 'http://127.0.0.1:4000/api/collectors' -Headers $headers -TimeoutSec 10; $c.data | Select-Object sourceId,count,fresh | Format-Table -AutoSize | Out-String -Width 120; $a = Invoke-RestMethod 'http://127.0.0.1:4000/api/arbitrage?limit=2000' -Headers $headers -TimeoutSec 20; $pos = @($a.data | Where-Object { $n = $_.netRoiPercent; if ($null -eq $n) { $n = $_.grossRoiPercent }; $n -gt 0 }); Write-Host ('comparisons=' + $a.data.Count + '   profitable=' + $pos.Count); $pos | Select-Object -First 8 @{n='event'; e={$_.eventTitle}}, @{n='netRoi'; e={[math]::Round($_.netRoiPercent,2)}}, @{n='marketVolume'; e={(@($_.legs | Where-Object { $_.volumeUsd } | ForEach-Object { $_.volumeUsd })) -join ','}} | Format-Table -AutoSize | Out-String -Width 140"

echo Collector Chromium memory:
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'chrome.exe' -and ($_.CommandLine -match 'Project756' -or $_.CommandLine -match 'profiles') }; if (@($p).Count -eq 0) { Write-Host '  none running' } else { $ws = 0; foreach ($x in $p) { $ws += (Get-Process -Id $x.ProcessId -ErrorAction SilentlyContinue).WorkingSet64 }; Write-Host ('  ' + @($p).Count + ' processes, ' + [math]::Round($ws/1GB,2) + ' GB') }"

echo.
echo Logs: logs\backend.log, logs\frontend.log
pause
exit /b 0

:port
netstat -ano | findstr /c:":%1 " | findstr /i "LISTENING" >nul 2>nul
if errorlevel 1 (echo   %1 %~2: not listening) else (echo   %1 %~2: listening)
exit /b 0
