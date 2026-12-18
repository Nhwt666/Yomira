# ComicLens AI — Windows PowerShell One-Command Installer
# Usage: .\install.ps1  (or: pwsh -File install.ps1 -NoOpen)
param(
  [string]$Dir = "",
  [switch]$NoOpen,
  [switch]$Offline
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$CliPath = Join-Path $ScriptDir "cli\comiclens.mjs"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "Can Node.js >= 20 de chay trinh cai dat. Tai tai: https://nodejs.org" -ForegroundColor Red
  exit 1
}

$cliArgs = @($CliPath, "install")
if ($Dir) { $cliArgs += @("--dir", $Dir) }
if ($NoOpen) { $cliArgs += "--no-open" }
if ($Offline) { $cliArgs += "--offline" }

& node @cliArgs
exit $LASTEXITCODE
