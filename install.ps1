# Yomira (Tokyo Ghoul Edition) — Windows One-Command Installer (Zero Node.js / Git Required)
# Remote usage: irm https://raw.githubusercontent.com/Nhwt666/Yomira/main/install.ps1 | iex
# Local usage:  .\install.ps1 [-Dir <path>] [-NoOpen] [-Offline]
param(
  [string]$Dir = "",
  [switch]$NoOpen,
  [switch]$Offline
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.ServicePointManager]::SecurityProtocol
} catch {}

if (-not $Dir -and $env:YOMIRA_DIR) { $Dir = $env:YOMIRA_DIR }
if (-not $NoOpen -and $env:YOMIRA_NO_OPEN -eq "1") { $NoOpen = $true }
if (-not $Offline -and $env:YOMIRA_OFFLINE -eq "1") { $Offline = $true }

$DefaultBase = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME "AppData\Local" }
$TargetDir = if ($Dir) { $Dir } else { Join-Path $DefaultBase "Yomira\extension" }
$GatewayHealthUrl = "https://comiclens-guest-gateway.nhutlmao251.workers.dev/v1/health"
$ReleaseZipUrl = "https://github.com/Nhwt666/Yomira/releases/latest/download/yomira-extension.zip"
$MainArchiveUrl = "https://github.com/Nhwt666/Yomira/archive/refs/heads/main.zip"

function Copy-CleanExtension([string]$SourceRoot, [string]$DestDir) {
  if (Test-Path -LiteralPath $DestDir) {
    Remove-Item -LiteralPath $DestDir -Recurse -Force
  }
  New-Item -ItemType Directory -Path $DestDir -Force | Out-Null

  foreach ($entry in @("manifest.json", "src", "assets", "LICENSE")) {
    $srcPath = Join-Path $SourceRoot $entry
    if (Test-Path -LiteralPath $srcPath) {
      Copy-Item -LiteralPath $srcPath -Destination $DestDir -Recurse -Force
    } elseif ($entry -ne "LICENSE") {
      throw "Thieu thanh phan bat buoc cua extension: $entry"
    }
  }

  $workerCheck = Join-Path $DestDir "src\background\service-worker.js"
  $onnxCheck = Join-Path $DestDir "assets\ocr\ppocrv5_mobile_det.onnx"
  if (-not (Test-Path -LiteralPath $workerCheck) -or -not (Test-Path -LiteralPath $onnxCheck)) {
    throw "Goi extension khong hop le (thieu service-worker hoac PP-OCRv5 ONNX)."
  }
}

Write-Host "`n=== Yomira — Cai dat Extension bang 1 lenh (Khong can Node.js / Git) ===" -ForegroundColor Red
Write-Host "Thu muc dich: $TargetDir"

$ScriptPath = $MyInvocation.MyCommand.Path
$LocalRoot = if ($ScriptPath) { Split-Path -Parent $ScriptPath } else { "" }
$IsLocalSource = $LocalRoot -and `
  (Test-Path -LiteralPath (Join-Path $LocalRoot "manifest.json")) -and `
  (Test-Path -LiteralPath (Join-Path $LocalRoot "assets\ocr\ppocrv5_mobile_det.onnx"))

$TempWork = $null
try {
  $SourceRoot = ""
  if ($IsLocalSource) {
    $SourceRoot = $LocalRoot
    Write-Host "[1/4] Phat hien ma nguon cuc bo, dang dong bo extension sach..."
  } else {
    $TempWork = Join-Path ([System.IO.Path]::GetTempPath()) ("yomira-install-" + [Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $TempWork -Force | Out-Null
    $ZipFile = Join-Path $TempWork "yomira.zip"
    $ExtractDir = Join-Path $TempWork "extracted"

    $downloaded = $false
    foreach ($url in @($ReleaseZipUrl, $MainArchiveUrl)) {
      try {
        Write-Host "[1/4] Dang tai Yomira tu GitHub ($url)..."
        Invoke-WebRequest -Uri $url -OutFile $ZipFile -UseBasicParsing -TimeoutSec 60
        if ((Test-Path -LiteralPath $ZipFile) -and ((Get-Item -LiteralPath $ZipFile).Length -gt 102400)) {
          $downloaded = $true
          break
        }
      } catch {
        # Fallback to main branch archive if no prebuilt GitHub Release exists yet
      }
    }
    if (-not $downloaded) {
      throw "Khong tai duoc goi extension tu GitHub. Kiem tra ket noi mang hoac thu lai sau."
    }

    Write-Host "[2/4] Dang giai nen & kiem tra PP-OCRv5 ONNX..."
    Expand-Archive -LiteralPath $ZipFile -DestinationPath $ExtractDir -Force

    if (Test-Path -LiteralPath (Join-Path $ExtractDir "manifest.json")) {
      $SourceRoot = $ExtractDir
    } else {
      $FoundManifest = Get-ChildItem -LiteralPath $ExtractDir -Filter "manifest.json" -Recurse -Depth 2 | Select-Object -First 1
      if (-not $FoundManifest) {
        throw "Khong tim thay manifest.json trong goi tai ve."
      }
      $SourceRoot = $FoundManifest.Directory.FullName
    }
  }

  Copy-CleanExtension -SourceRoot $SourceRoot -DestDir $TargetDir
  Write-Host "[3/4] Da cai dat extension sach (manifest, src, assets, PP-OCRv5 OCR) -> $TargetDir" -ForegroundColor Green

  if (-not $Offline) {
    try {
      $Health = Invoke-RestMethod -Uri $GatewayHealthUrl -TimeoutSec 5
      Write-Host "      Cong Free Guest AI: San sang (mode=$($Health.quotaMode), da dung $($Health.globalBudgetPercentUsed)%)." -ForegroundColor DarkGray
    } catch {
      Write-Host "      Luu y: Chua kiem tra duoc cong Free Guest ngay luc nay (van co the dung OpenRouter/BYOK/Local AI)." -ForegroundColor Yellow
    }
  }

  $Copied = $false
  try {
    Set-Clipboard -Value $TargetDir
    $Copied = $true
  } catch {
    try {
      $TargetDir | clip.exe
      $Copied = $true
    } catch {}
  }
  if ($Copied) {
    Write-Host "[4/4] Da copy duong dan extension vao Clipboard (Ctrl+V la dan duoc ngay)." -ForegroundColor Cyan
  }

  $Browsers = @(
    @{ Name = "Google Chrome"; Url = "chrome://extensions"; Paths = @(
      "C:\Program Files\Google\Chrome\Application\chrome.exe",
      "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
      (Join-Path $DefaultBase "Google\Chrome\Application\chrome.exe")
    )},
    @{ Name = "Microsoft Edge"; Url = "edge://extensions"; Paths = @(
      "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
      "C:\Program Files\Microsoft\Edge\Application\msedge.exe"
    )},
    @{ Name = "Brave"; Url = "brave://extensions"; Paths = @(
      "C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe"
    )}
  )

  $ChosenBrowser = $null
  foreach ($b in $Browsers) {
    $exe = $b.Paths | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if ($exe) {
      $ChosenBrowser = @{ Name = $b.Name; Url = $b.Url; Exe = $exe }
      break
    }
  }

  if (-not $NoOpen -and $ChosenBrowser) {
    try {
      Start-Process -FilePath $ChosenBrowser.Exe -ArgumentList $ChosenBrowser.Url | Out-Null
      Write-Host "      Da mo $($ChosenBrowser.Name) ($($ChosenBrowser.Url))." -ForegroundColor Green
    } catch {
      Write-Host "      Hay mo $($ChosenBrowser.Url) tren $($ChosenBrowser.Name)."
    }
  }

  Write-Host "`nBuoc xac nhan cuoi (quy dinh bat buoc cua Chrome/Edge voi extension tu GitHub):" -ForegroundColor White
  Write-Host "  1. Bat cong tac 'Developer mode' (Che do nha phat trien) o goc tren phai."
  Write-Host "  2. Bam 'Load unpacked' (Tai tien ich da giai nen) -> Ctrl+V -> Select Folder:"
  Write-Host "     $TargetDir" -ForegroundColor Yellow
  Write-Host "  3. Bam bieu tuong manh ghep (Extensions) -> ghim Yomira len thanh cong cu va dich truyen ngay!`n"
} finally {
  if ($TempWork -and (Test-Path -LiteralPath $TempWork)) {
    Remove-Item -LiteralPath $TempWork -Recurse -Force -ErrorAction SilentlyContinue
  }
}
