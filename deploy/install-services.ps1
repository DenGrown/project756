$ErrorActionPreference = 'Stop'
$Project = 'C:\Project756'
$Bin = 'C:\ProgramData\Project756\bin'
$LogDir = Join-Path $Project 'logs'
$TunnelId = 'c8f9c07f-a080-440e-9449-85c5fe2371bd'
$SystemProfile = 'C:\Windows\System32\config\systemprofile\.cloudflared'
$CaddySource = 'C:\Users\Den\AppData\Local\Programs\caddy\caddy.exe'
$CloudflaredSource = 'C:\Users\Den\AppData\Local\Programs\cloudflared\cloudflared.exe'

New-Item -ItemType Directory -Force -Path $Bin, $LogDir | Out-Null
Start-Transcript -Path (Join-Path $LogDir 'install-services.log') -Append

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'This script must be run as Administrator.'
}

Copy-Item $CaddySource (Join-Path $Bin 'caddy.exe') -Force
Copy-Item $CloudflaredSource (Join-Path $Bin 'cloudflared.exe') -Force
& icacls.exe $Bin /grant '*S-1-5-18:(OI)(CI)M' | Out-Null

# Stop the manually started Caddy instance before handing the port to the service.
Get-CimInstance Win32_Process |
  Where-Object { $_.Name -eq 'caddy.exe' -and $_.CommandLine -match 'Caddyfile' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1

$caddyBinPath = '"{0}" run --config "{1}" --adapter caddyfile' -f (Join-Path $Bin 'caddy.exe'), (Join-Path $Project 'deploy\Caddyfile')
& sc.exe stop Project756Caddy 2>&1 | Out-Null
& sc.exe delete Project756Caddy 2>&1 | Out-Null
Start-Sleep -Seconds 1
& sc.exe create Project756Caddy binPath= $caddyBinPath start= auto DisplayName= 'Project756 Caddy' 2>&1 | Out-Null
& sc.exe description Project756Caddy 'Project756 production static frontend and API reverse proxy on 127.0.0.1:8080' 2>&1 | Out-Null
& sc.exe failure Project756Caddy reset= 86400 actions= restart/5000/restart/15000/restart/60000 2>&1 | Out-Null
& sc.exe config Project756Caddy start= auto 2>&1 | Out-Null

New-Item -ItemType Directory -Force -Path $SystemProfile | Out-Null
Copy-Item (Join-Path $Project 'deploy\cloudflared.yml') (Join-Path $SystemProfile 'config.yml') -Force
Copy-Item (Join-Path $env:USERPROFILE ".cloudflared\$TunnelId.json") (Join-Path $SystemProfile "$TunnelId.json") -Force
& icacls.exe $SystemProfile /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
& icacls.exe (Join-Path $SystemProfile 'config.yml') (Join-Path $SystemProfile "$TunnelId.json") /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null

$cfExe = Join-Path $Bin 'cloudflared.exe'
$cfConfig = Join-Path $SystemProfile 'config.yml'
& $cfExe --config=$cfConfig tunnel ingress validate

Get-Service -Name Cloudflared -ErrorAction SilentlyContinue | ForEach-Object {
  & sc.exe stop Cloudflared 2>&1 | Out-Null
  Start-Sleep -Seconds 1
  & sc.exe delete Cloudflared 2>&1 | Out-Null
  Start-Sleep -Seconds 1
}
& $cfExe service install
Start-Sleep -Seconds 1
& sc.exe config Cloudflared binPath= ('"{0}" --config="{1}" tunnel run' -f $cfExe, $cfConfig) start= auto DisplayName= 'Project756 Cloudflare Tunnel' 2>&1 | Out-Null
& sc.exe description Cloudflared 'Project756 named Cloudflare Tunnel for 756arb.xyz' 2>&1 | Out-Null
& sc.exe failure Cloudflared reset= 86400 actions= restart/5000/restart/15000/restart/60000 2>&1 | Out-Null
& sc.exe config Cloudflared depend= Project756Caddy 2>&1 | Out-Null
& sc.exe stop Cloudflared 2>&1 | Out-Null
Start-Sleep -Seconds 1

& icacls.exe $LogDir /grant '*S-1-5-18:(OI)(CI)M' /T | Out-Null
& icacls.exe (Join-Path $Project 'packages\frontend\dist') /grant '*S-1-5-18:(OI)(CI)RX' /T | Out-Null

& sc.exe start Project756Caddy 2>&1
Start-Sleep -Seconds 2
& sc.exe start Cloudflared 2>&1
Start-Sleep -Seconds 3
Get-Service Project756Caddy, Cloudflared | Select-Object Name, Status, StartType | Format-Table -AutoSize
Stop-Transcript
