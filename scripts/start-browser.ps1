param(
    [ValidateSet("ops", "dev")]
    [string]$Plane = "ops",
    [switch]$OpenAllTabs = $true,
    [string]$OnlySite = ""
)

$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$SitesConfig = Get-Content -Raw -Encoding UTF8 (Join-Path $ProjectRoot "config\sites.json") | ConvertFrom-Json
$PoliciesConfig = Get-Content -Raw -Encoding UTF8 (Join-Path $ProjectRoot "config\policies.json") | ConvertFrom-Json

$PlaneCfg = $PoliciesConfig.planes.$Plane
$Port = [int]$PlaneCfg.debugPort
$ProfileDir = Join-Path $ProjectRoot $PlaneCfg.profileDir
New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null

# Check if the dedicated browser for this plane is already listening (IPv4 or IPv6 loopback)
foreach ($endpoint in @("http://127.0.0.1:$Port", "http://[::1]:$Port")) {
    try {
        $ver = Invoke-RestMethod -Uri "$endpoint/json/version" -TimeoutSec 2
        if ($ver -and $ver.Browser) {
            Write-Host "[OK] [$Plane] Browser is already running on $endpoint ($($ver.Browser))" -ForegroundColor Green
            exit 0
        }
    } catch {
        # Not listening on this address
    }
}

$BrowserCandidates = @(
    "C:\Program Files\Google\Chrome\Application\chrome.exe",
    "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
    "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    "C:\Program Files\Microsoft\Edge\Application\msedge.exe"
)

$BrowserExe = $BrowserCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $BrowserExe) {
    Write-Error "Google Chrome or Microsoft Edge was not found on this machine."
    exit 1
}

$IsFirstRun = -not (Test-Path (Join-Path $ProfileDir "Default"))
$Urls = @()
if ($Plane -eq "ops") {
    if ($OnlySite -and $SitesConfig.sites.$OnlySite) {
        $Urls += $SitesConfig.sites.$OnlySite.url
    } elseif ($OpenAllTabs -and $IsFirstRun) {
        foreach ($prop in $SitesConfig.sites.PSObject.Properties) {
            if ($prop.Value.openOnStart) {
                $Urls += $prop.Value.url
            }
        }
    }
} else {
    $Urls += "about:blank"
}

$ArgsList = @(
    "--user-data-dir=`"$ProfileDir`"",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=$Port",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-session-crashed-bubble"
)

if ($Plane -eq "ops" -and -not $IsFirstRun -and -not $OnlySite) {
    $ArgsList += "--restore-last-session"
}

if ($Urls.Count -gt 0) {
    $ArgsList += $Urls
}

Write-Host "Plane: $Plane (isolated)" -ForegroundColor Yellow
Write-Host "Launching browser: $BrowserExe" -ForegroundColor Cyan
Write-Host "Dedicated profile: $ProfileDir" -ForegroundColor Cyan
Write-Host "Local CDP endpoint: http://127.0.0.1:$Port (localhost only)" -ForegroundColor Cyan

Start-Process -FilePath $BrowserExe -ArgumentList $ArgsList | Out-Null

$Ready = $false
for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    try {
        $Version = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2
        Write-Host "[OK] [$Plane] Connected: $($Version.Browser)" -ForegroundColor Green
        $Ready = $true
        break
    } catch {
        # keep waiting
    }
}

if (-not $Ready) {
    Write-Warning "[$Plane] Browser launched, but CDP port $Port did not respond within 15 seconds."
    exit 1
}
