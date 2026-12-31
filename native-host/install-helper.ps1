param(
  [string]$ExtensionId = ''
)

$ErrorActionPreference = 'Stop'

Write-Host '============================================================================' -ForegroundColor Cyan
Write-Host '  GlassGrab - Windows Companion Helper Installer' -ForegroundColor Cyan
Write-Host '============================================================================' -ForegroundColor Cyan
Write-Host ''
Write-Host 'This registers a lightweight local PowerShell helper (user-level HKCU, no admin)'
Write-Host 'so GlassGrab can download multi-quality videos (4K/1080p/720p/MP3) on YouTube'
Write-Host '& 1,000+ sites via yt-dlp + FFmpeg, and port direct links to Free Download Manager.'
Write-Host ''

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$extDir = Split-Path -Parent $scriptDir
$hostCmd = Join-Path $scriptDir 'host.cmd'
$manifestPath = Join-Path $scriptDir 'com.glassgrab.helper.json'

function Find-InstalledExtensionIds {
  $found = New-Object System.Collections.Generic.HashSet[string]
  $browserRoots = @(
    (Join-Path $env:LOCALAPPDATA 'BraveSoftware\Brave-Browser\User Data'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'),
    (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\User Data'),
    (Join-Path $env:LOCALAPPDATA 'Chromium\User Data'),
    (Join-Path $env:LOCALAPPDATA 'Vivaldi\User Data')
  )

  $normExtDir = $extDir.TrimEnd('\').ToLowerInvariant()

  foreach ($root in $browserRoots) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    $profiles = Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -eq 'Default' -or $_.Name -like 'Profile *' }
    foreach ($prof in $profiles) {
      foreach ($prefFile in @('Secure Preferences', 'Preferences')) {
        $prefPath = Join-Path $prof.FullName $prefFile
        if (-not (Test-Path -LiteralPath $prefPath)) { continue }
        try {
          $raw = [System.IO.File]::ReadAllText($prefPath, [System.Text.Encoding]::UTF8)
          if ($raw -notmatch 'GlassGrab|FDM-Video-Tab|FDM Video Tab') { continue }
          $json = $raw | ConvertFrom-Json
          $settings = $json.extensions.settings
          if ($null -eq $settings) { continue }
          foreach ($prop in $settings.PSObject.Properties) {
            $id = $prop.Name
            $entry = $prop.Value
            $p = if ($entry.path) { ([string]$entry.path).TrimEnd('\').ToLowerInvariant() } else { '' }
            $name = if ($entry.manifest -and $entry.manifest.name) { [string]$entry.manifest.name } else { '' }
            if (
              $id -match '^[a-p]{32}$' -and (
                $p -eq $normExtDir -or
                $p -like '*\glassgrab' -or
                $p -like '*\fdm-video-tab' -or
                $name -eq 'GlassGrab' -or
                $name -eq 'FDM Video Tab'
              )
            ) {
              $null = $found.Add($id)
            }
          }
        } catch {}
      }
    }
  }
  return @($found)
}

$ids = New-Object System.Collections.Generic.List[string]

if (-not [string]::IsNullOrWhiteSpace($ExtensionId)) {
  $clean = $ExtensionId.Trim().ToLowerInvariant()
  if ($clean -notmatch '^[a-p]{32}$') {
    Write-Host "[ERROR] Extension ID must be 32 lowercase letters (a-p). Got: $clean" -ForegroundColor Red
    exit 1
  }
  $ids.Add($clean)
} else {
  Write-Host 'Scanning Brave / Chrome / Edge for GlassGrab Extension ID...' -ForegroundColor Gray
  $detected = Find-InstalledExtensionIds
  foreach ($d in $detected) {
    $ids.Add($d)
  }

  if ($ids.Count -gt 0) {
    Write-Host "[OK] Auto-detected Extension ID(s): $($ids -join ', ')" -ForegroundColor Green
  } else {
    Write-Host 'Could not auto-detect the Extension ID (load GlassGrab in brave://extensions first).' -ForegroundColor Yellow
    Write-Host 'Tip: Click the GlassGrab toolbar icon -> Settings -> Copy Extension ID.' -ForegroundColor Gray
    $manual = (Read-Host 'Paste your Extension ID here and press Enter').Trim().ToLowerInvariant()
    if ($manual -notmatch '^[a-p]{32}$') {
      Write-Host "[ERROR] Extension ID must be 32 lowercase letters (a-p). Got: $manual" -ForegroundColor Red
      exit 1
    }
    $ids.Add($manual)
  }
}

$origins = @($ids | ForEach-Object { "chrome-extension://$_/" })

$manifest = [ordered]@{
  name = 'com.glassgrab.helper'
  description = 'GlassGrab Windows Companion Helper'
  path = $hostCmd
  type = 'stdio'
  allowed_origins = $origins
}

$jsonText = $manifest | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($manifestPath, $jsonText, (New-Object System.Text.UTF8Encoding($false)))

$regKeys = @(
  'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.glassgrab.helper',
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.glassgrab.helper',
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.glassgrab.helper',
  'HKCU:\Software\Chromium\NativeMessagingHosts\com.glassgrab.helper',
  'HKCU:\Software\Vivaldi\NativeMessagingHosts\com.glassgrab.helper'
)

foreach ($k in $regKeys) {
  New-Item -Path $k -Force | Out-Null
  Set-ItemProperty -Path $k -Name '(default)' -Value $manifestPath
}

Write-Host ''
Write-Host '[SUCCESS] GlassGrab Companion Helper registered for Brave, Chrome, Edge, Chromium, and Vivaldi!' -ForegroundColor Green
Write-Host "Manifest: $manifestPath" -ForegroundColor Gray

$hasYtdlp = [bool](Get-Command yt-dlp -ErrorAction SilentlyContinue)
$hasFfmpeg = [bool](Get-Command ffmpeg -ErrorAction SilentlyContinue) -or
  (Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'Softdeluxe\Free Download Manager\ffmpeg.exe')) -or
  (Test-Path -LiteralPath (Join-Path ${env:ProgramFiles(x86)} 'Softdeluxe\Free Download Manager\ffmpeg.exe'))
$hasJs = [bool](Get-Command deno -ErrorAction SilentlyContinue) -or [bool](Get-Command node -ErrorAction SilentlyContinue)
Write-Host ''
Write-Host ("  yt-dlp     : " + $(if ($hasYtdlp) { 'Installed (Ready!)' } else { 'NOT FOUND -> run: winget install yt-dlp.yt-dlp' })) -ForegroundColor $(if ($hasYtdlp) { 'Green' } else { 'Yellow' })
Write-Host ("  ffmpeg     : " + $(if ($hasFfmpeg) { 'Detected (4K / 1080p / 720p / MP3 merge Ready!)' } else { 'Optional -> run: winget install Gyan.FFmpeg' })) -ForegroundColor $(if ($hasFfmpeg) { 'Green' } else { 'Cyan' })
Write-Host ("  JS runtime : " + $(if ($hasJs) { 'Detected (All YouTube qualities unlocked!)' } else { 'Optional -> run: winget install DenoLand.Deno' })) -ForegroundColor $(if ($hasJs) { 'Green' } else { 'Cyan' })
Write-Host ''
Write-Host 'Next: Click the Reload icon on GlassGrab in brave://extensions, then refresh your video tab!' -ForegroundColor White
