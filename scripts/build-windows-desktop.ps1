# Builds the standalone Windows x64 NSIS installer: release\RIN-AI-Setup.exe
# Requirements on Windows 10/11: Node.js 20+ (LTS or 22)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

Write-Host "[1/4] Generating multi-resolution Windows icon (electron\build\icon.ico)..." -ForegroundColor Cyan
node scripts/build-win-ico.mjs

Write-Host "[2/4] Installing isolated Electron desktop dependencies..." -ForegroundColor Cyan
Push-Location electron
try {
  npm install --no-audit --no-fund
  Write-Host "[3/4] Compiling RIN-AI-Setup.exe (Windows x64 NSIS installer)..." -ForegroundColor Cyan
  $env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
  npx electron-builder --win nsis --x64 --config electron-builder.yml
} finally {
  Pop-Location
}

Write-Host "[4/4] Verifying installer & generating SHA-256 checksum..." -ForegroundColor Cyan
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
