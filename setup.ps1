# FastClip first-run setup: downloads the tools FastClip needs if they are missing.
# Safe to run many times - it only downloads what is not there yet.
param([switch]$ForceNode)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$bin = Join-Path $root 'bin'
New-Item -ItemType Directory -Force $bin | Out-Null
$curl = Join-Path $env:WINDIR 'System32\curl.exe'

function Get-File($url, $out, $label) {
  Write-Host ""
  Write-Host "  Downloading $label ..." -ForegroundColor Cyan
  $tmp = "$out.part"
  if (Test-Path $curl) {
    & $curl -L --fail --retry 3 --progress-bar -o $tmp $url
    if ($LASTEXITCODE -ne 0) { throw "Download failed: $url" }
  } else {
    (New-Object System.Net.WebClient).DownloadFile($url, $tmp)
  }
  Move-Item -Force $tmp $out
}

$needSetup = $false
try {
  # 1) Node.js (only if it is not installed on this PC)
  $hasNode = $null -ne (Get-Command node -ErrorAction SilentlyContinue)
  if (($ForceNode -or -not $hasNode) -and -not (Test-Path (Join-Path $bin 'node.exe'))) {
    $needSetup = $true
    Get-File 'https://nodejs.org/dist/latest-v24.x/win-x64/node.exe' (Join-Path $bin 'node.exe') 'Node.js (about 80 MB)'
  }

  # 2) yt-dlp (reads YouTube and other sites)
  if (-not (Test-Path (Join-Path $bin 'yt-dlp.exe'))) {
    $needSetup = $true
    Get-File 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe' (Join-Path $bin 'yt-dlp.exe') 'yt-dlp (about 23 MB)'
  }

  # 3) ffmpeg + ffprobe (cut and convert video)
  if (-not (Test-Path (Join-Path $bin 'ffmpeg.exe')) -or -not (Test-Path (Join-Path $bin 'ffprobe.exe'))) {
    $needSetup = $true
    $zip = Join-Path $env:TEMP "fastclip-ffmpeg-$PID.zip"
    $ext = Join-Path $env:TEMP "fastclip-ffmpeg-$PID"
    Get-File 'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip' $zip 'ffmpeg (about 150 MB, this one takes the longest)'
    Write-Host "  Unpacking ffmpeg ..." -ForegroundColor Cyan
    Expand-Archive -Path $zip -DestinationPath $ext -Force
    foreach ($n in 'ffmpeg.exe', 'ffprobe.exe') {
      $f = Get-ChildItem $ext -Recurse -Filter $n | Select-Object -First 1
      if (-not $f) { throw "$n was not found in the ffmpeg download" }
      Copy-Item $f.FullName (Join-Path $bin $n) -Force
    }
    Remove-Item $zip -Force -ErrorAction SilentlyContinue
    Remove-Item $ext -Recurse -Force -ErrorAction SilentlyContinue
  }

  if ($needSetup) { Write-Host ""; Write-Host "  Setup finished - FastClip is ready." -ForegroundColor Green; Write-Host "" }
  exit 0
} catch {
  Write-Host ""
  Write-Host "  Setup failed: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host "  Check your internet connection and run Start FastClip again." -ForegroundColor Yellow
  exit 1
}
