# Builds the standalone Windows x64 NSIS installer: release\RIN-AI-Setup.exe
# Requirements on Windows 10/11: Node.js 20+ (LTS or 22)
# Usage:
#   .\scripts\build-windows-desktop.ps1 -ServerUrl "https://your-published-rin-url.example.com"
#   (or set $env:RIN_SERVER_URL before running)

param(
  [string]$ServerUrl = $env:RIN_SERVER_URL
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

Write-Host "[1/5] Configuring RIN desktop server URL (non-secret)..." -ForegroundColor Cyan
if ([string]::IsNullOrWhiteSpace($ServerUrl)) {
  Write-Warning "RIN_SERVER_URL is not set. The installer will open the setup/recovery screen until a live HTTPS URL is configured."
  Remove-Item Env:RIN_SERVER_URL -ErrorAction SilentlyContinue
  node scripts/write-desktop-config.mjs
} else {
  $env:RIN_SERVER_URL = $ServerUrl
  node scripts/write-desktop-config.mjs --verify
}

Write-Host "[2/5] Generating multi-resolution Windows icon (electron\build\icon.ico)..." -ForegroundColor Cyan
node scripts/build-win-ico.mjs

Write-Host "[3/5] Installing isolated Electron desktop dependencies..." -ForegroundColor Cyan
Push-Location electron
try {
  npm install --no-audit --no-fund
  Write-Host "[4/5] Compiling RIN-AI-Setup.exe (Windows x64 NSIS installer)..." -ForegroundColor Cyan
  $env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
  npx electron-builder --win nsis --x64 --config electron-builder.yml
} finally {
  Pop-Location
}

Write-Host "[5/5] Verifying installer & generating SHA-256 checksum..." -ForegroundColor Cyan
$Exe = Join-Path $Root "release\RIN-AI-Setup.exe"
if (-not (Test-Path $Exe)) {
  throw "Expected installer not found at $Exe"
}
$Hash = (Get-FileHash $Exe -Algorithm SHA256).Hash
"$Hash  RIN-AI-Setup.exe" | Out-File -FilePath (Join-Path $Root "release\RIN-AI-Setup.exe.sha256") -Encoding ascii

$Item = Get-Item $Exe
Write-Host ""
Write-Host "Build complete!" -ForegroundColor Green
Write-Host "  Installer : $($Item.FullName)"
Write-Host "  Size      : $([math]::Round($Item.Length / 1MB, 2)) MB"
Write-Host "  SHA-256   : $Hash"
