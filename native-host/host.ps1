# GlassGrab — Windows Native Messaging Companion Helper (v1.5.0)
# Pure PowerShell (zero extra runtime required).
# - Auto-detects Free Download Manager (fdm.exe) + FDM's bundled ffmpeg.exe
# - Auto-detects yt-dlp + Node.js / Deno JS runtime
# - Extracts ALL video qualities (4K, 1440p, 1080p60, 720p, 480p, 360p, 240p, 144p, Audio MP3)
# - Uses yt-dlp 2026's actual PO-token-free clients FIRST (visionos, ios_producer,
#   tv_samsung, tv_downgraded) + live Brave PO-token (pot=) + Brave cookies + strict web_safari HLS
# - Writes diagnostic log to native-host\last-download.log (with cookies/tokens redacted)
#
# STRICT RULE: Never write to PowerShell output streams; communicate ONLY via
# 4-byte little-endian length-prefixed UTF-8 JSON on raw stdin/stdout!

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$script:Stdin = [Console]::OpenStandardInput()
$script:Stdout = [Console]::OpenStandardOutput()
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Read-ExactBytes([System.IO.Stream]$stream, [int]$count) {
  $buf = New-Object byte[] $count
  $offset = 0
  while ($offset -lt $count) {
    $read = $stream.Read($buf, $offset, $count - $offset)
    if ($read -le 0) {
      return $null
    }
    $offset += $read
  }
  return $buf
}

function Read-NativeMessage {
  $lenBytes = Read-ExactBytes $script:Stdin 4
  if ($null -eq $lenBytes) { return $null }
  $length = [System.BitConverter]::ToInt32($lenBytes, 0)
  if ($length -le 0 -or $length -gt 10485760) { return $null }
  $payloadBytes = Read-ExactBytes $script:Stdin $length
  if ($null -eq $payloadBytes) { return $null }
  $json = $script:Utf8NoBom.GetString($payloadBytes)
  return ($json | ConvertFrom-Json)
}

function Send-NativeMessage($obj) {
  $json = $obj | ConvertTo-Json -Compress -Depth 8
  $bytes = $script:Utf8NoBom.GetBytes($json)
  $lenBytes = [System.BitConverter]::GetBytes([int]$bytes.Length)
  $script:Stdout.Write($lenBytes, 0, 4)
  $script:Stdout.Write($bytes, 0, $bytes.Length)
  $script:Stdout.Flush()
}

function Write-DiagLog([string[]]$lines) {
  try {
    $logPath = Join-Path $script:ScriptDir 'last-download.log'
    [System.IO.File]::WriteAllLines($logPath, $lines, $script:Utf8NoBom)
  } catch {}
}

function Test-SafeHttpUrl([string]$url) {
  if ([string]::IsNullOrWhiteSpace($url)) { return $false }
  return ($url -match '^https?://[^\s"<>]+$')
}

function Test-IsYouTubeUrl([string]$url) {
  try {
    $h = (New-Object System.Uri($url)).Host.ToLowerInvariant()
    return ($h -match '(^|\.)youtube\.com$' -or $h -match '(^|\.)youtu\.be$' -or $h -match 'googlevideo\.com$')
  } catch {
    return $false
  }
}

function Clean-VideoPageUrl([string]$url) {
  if ([string]::IsNullOrWhiteSpace($url)) { return $url }
  try {
    $u = New-Object System.Uri($url)
    $h = $u.Host.ToLowerInvariant()
    if ($h -match '(^|\.)youtube\.com$' -and $u.AbsolutePath -eq '/watch') {
      if ($u.Query -match '(?:^\?|&)v=([a-zA-Z0-9_-]{6,20})') {
        return "https://www.youtube.com/watch?v=$($Matches[1])"
      }
    }
  } catch {}
  return $url
}

function Sanitize-Token([string]$tok) {
  if ([string]::IsNullOrWhiteSpace($tok)) { return '' }
  $clean = $tok.Trim()
  if ($clean -match '^[A-Za-z0-9_\-+=/%]+$' -and $clean.Length -ge 16 -and $clean.Length -le 512) {
    return $clean
  }
  return ''
}

function Test-NeedsUrlPorting([string]$url) {
  try {
    $u = New-Object System.Uri($url)
    $h = $u.Host.ToLowerInvariant()
    $p = $u.AbsolutePath.ToLowerInvariant()
    if ($h -match 'googlevideo\.com$' -or $p -match '\.(mp4|webm|mkv|mov|m4v|m4a|mp3|flv|3gp|avi|ogg|opus)$') {
      return $false
    }
    $portalHosts = @(
      '(^|\.)youtube\.com$', '(^|\.)youtu\.be$', '(^|\.)tiktok\.com$',
      '(^|\.)instagram\.com$', '(^|\.)twitch\.tv$', '(^|\.)vimeo\.com$',
      '(^|\.)dailymotion\.com$', '(^|\.)reddit\.com$', '(^|\.)twitter\.com$',
      '(^|\.)x\.com$', '(^|\.)facebook\.com$', '(^|\.)fb\.watch$',
      '(^|\.)bilibili\.com$', '(^|\.)rumble\.com$', '(^|\.)kick\.com$',
      '(^|\.)odysee\.com$'
    )
    foreach ($rx in $portalHosts) {
      if ($h -match $rx) { return $true }
    }
  } catch {}
  return $false
}

function Escape-WinArg([string]$arg) {
  if ($null -eq $arg) { return '""' }
  $escaped = $arg -replace '(\\*)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

function Safe-TestPath([string]$p) {
  if ([string]::IsNullOrWhiteSpace($p)) { return $false }
  try { return (Test-Path -LiteralPath $p -ErrorAction SilentlyContinue) } catch { return $false }
}

function Find-Executable([string[]]$names, [string[]]$extraPaths) {
  foreach ($n in $names) {
    try {
      $cmd = Get-Command $n -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($cmd -and $cmd.Source -and (Safe-TestPath $cmd.Source)) {
        return $cmd.Source
      }
    } catch {}
  }
  foreach ($p in $extraPaths) {
    if (Safe-TestPath $p) {
      return $p
    }
  }
  return ''
}

function Find-FdmPath {
  $candidates = @(
    (Join-Path $env:ProgramFiles 'Softdeluxe\Free Download Manager\fdm.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Softdeluxe\Free Download Manager\fdm.exe'),
    (Join-Path $env:LOCALAPPDATA 'Softdeluxe\Free Download Manager\fdm.exe'),
    (Join-Path $env:ProgramFiles 'FreeDownloadManager.ORG\Free Download Manager\fdm.exe')
  )
  foreach ($c in $candidates) {
    if (Safe-TestPath $c) { return $c }
  }
  foreach ($regPath in @('Registry::HKEY_CLASSES_ROOT\fdm\shell\open\command', 'Registry::HKEY_CURRENT_USER\Software\Classes\fdm\shell\open\command')) {
    try {
      $val = (Get-ItemProperty -LiteralPath $regPath -ErrorAction Stop).'(default)'
      if ($val -match '"([^"]+fdm\.exe)"') {
        if (Safe-TestPath $Matches[1]) { return $Matches[1] }
      }
    } catch {}
  }
  return ''
}

function Test-FdmProtocolRegistered {
  foreach ($regPath in @('Registry::HKEY_CLASSES_ROOT\fdm', 'Registry::HKEY_CURRENT_USER\Software\Classes\fdm')) {
    if (Safe-TestPath $regPath) { return $true }
  }
  return $false
}

function Find-YtDlpPath {
  $extras = @(
    (Join-Path $script:ScriptDir 'bin\yt-dlp.exe'),
    (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\yt-dlp.exe'),
    (Join-Path $env:USERPROFILE 'scoop\shims\yt-dlp.exe'),
    'C:\ProgramData\chocolatey\bin\yt-dlp.exe'
  )
  return Find-Executable @('yt-dlp.exe', 'yt-dlp') $extras
}

function Find-PythonPath {
  return Find-Executable @('python.exe', 'python', 'py.exe') @()
}

function Find-FfmpegPath {
  $fdmPath = Find-FdmPath
  $fdmDir = if ($fdmPath) { Split-Path -Parent $fdmPath } else { '' }
  $extras = @(
    (Join-Path $script:ScriptDir 'bin\ffmpeg.exe'),
    $(if ($fdmDir) { Join-Path $fdmDir 'ffmpeg.exe' } else { '' }),
    $(if ($fdmDir) { Join-Path $fdmDir 'bin\ffmpeg.exe' } else { '' }),
    (Join-Path $env:ProgramFiles 'Softdeluxe\Free Download Manager\ffmpeg.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Softdeluxe\Free Download Manager\ffmpeg.exe'),
    (Join-Path $env:LOCALAPPDATA 'Softdeluxe\Free Download Manager\ffmpeg.exe'),
    (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\ffmpeg.exe'),
    (Join-Path $env:USERPROFILE 'scoop\shims\ffmpeg.exe'),
    'C:\ProgramData\chocolatey\bin\ffmpeg.exe',
    'C:\ffmpeg\bin\ffmpeg.exe'
  )
  return Find-Executable @('ffmpeg.exe', 'ffmpeg') $extras
}

function Find-JsRuntimeArg {
  $deno = Find-Executable @('deno.exe', 'deno') @(
    (Join-Path $env:USERPROFILE '.deno\bin\deno.exe'),
    (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\deno.exe')
  )
  if (-not [string]::IsNullOrEmpty($deno)) {
    return "deno:$deno"
  }
  $node = Find-Executable @('node.exe', 'node') @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
  )
  if (-not [string]::IsNullOrEmpty($node)) {
    return "node:$node"
  }
  return ''
}

function Get-YtDlpCommonArgs {
  $parts = New-Object System.Collections.ArrayList
  $null = $parts.Add('-4')
  $jsRt = Find-JsRuntimeArg
  if (-not [string]::IsNullOrEmpty($jsRt)) {
    $null = $parts.Add('--js-runtimes')
    $null = $parts.Add((Escape-WinArg $jsRt))
    $null = $parts.Add('--remote-components')
    $null = $parts.Add('ejs:github')
  }
  $ffmpeg = Find-FfmpegPath
  if (-not [string]::IsNullOrEmpty($ffmpeg)) {
    $null = $parts.Add('--ffmpeg-location')
    $null = $parts.Add((Escape-WinArg (Split-Path -Parent $ffmpeg)))
  }
  return ($parts -join ' ')
}

function Write-TempCookieFile([string]$cookieText) {
  if ([string]::IsNullOrWhiteSpace($cookieText)) { return '' }
  try {
    $tempFile = Join-Path ([System.IO.Path]::GetTempPath()) ("fdmvtab_ck_" + [System.Guid]::NewGuid().ToString('N') + ".txt")
    [System.IO.File]::WriteAllText($tempFile, $cookieText, $script:Utf8NoBom)
    return $tempFile
  } catch {
    return ''
  }
}

function Remove-TempFileSafe([string]$path) {
  if ([string]::IsNullOrWhiteSpace($path)) { return }
  try {
    if (Test-Path -LiteralPath $path) {
      Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    }
  } catch {}
}

function Get-DownloadsDir {
  $dir = Join-Path $env:USERPROFILE 'Downloads'
  try {
    if (-not (Safe-TestPath $dir)) {
      $null = New-Item -ItemType Directory -Force -Path $dir -ErrorAction SilentlyContinue
    }
  } catch {}
  return $dir
}

function Height-Label([int]$h) {
  if ($h -ge 2100) { return '2160p 4K' }
  if ($h -ge 1400) { return '1440p QHD' }
  if ($h -ge 1000) { return '1080p HD' }
  if ($h -ge 700)  { return '720p HD' }
  if ($h -ge 520)  { return '540p' }
  if ($h -ge 460)  { return '480p' }
  if ($h -ge 340)  { return '360p' }
  if ($h -ge 220)  { return '240p' }
  if ($h -ge 120)  { return '144p' }
  if ($h -gt 0)    { return "${h}p" }
  return 'Best'
}

function Launch-InFdm([string]$directUrl) {
  $fdmPath = Find-FdmPath
  $hasProto = Test-FdmProtocolRegistered
  if ($hasProto) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = "fdm://$directUrl"
    $psi.UseShellExecute = $true
    $null = [System.Diagnostics.Process]::Start($psi)
    return @{ ok = $true; method = 'fdm-protocol' }
  }
  if (-not [string]::IsNullOrEmpty($fdmPath)) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $fdmPath
    $psi.Arguments = Escape-WinArg $directUrl
    $psi.UseShellExecute = $false
    $null = [System.Diagnostics.Process]::Start($psi)
    return @{ ok = $true; method = 'fdm-exe' }
  }
  return @{ ok = $false; error = 'Free Download Manager (fdm.exe) was not found on this PC.' }
}

function Invoke-YtDlpJson([string]$url, [string]$formatSelector = '', [string]$extraArgs = '', [string]$cookieFile = '') {
  $ytdlp = Find-YtDlpPath
  if ([string]::IsNullOrEmpty($ytdlp)) {
    return @{ ok = $false; error = 'yt-dlp is not installed. Run: winget install yt-dlp.yt-dlp' }
  }
  $cleanUrl = Clean-VideoPageUrl $url
  $commonArgs = Get-YtDlpCommonArgs
  $args = "--dump-single-json --no-playlist --no-warnings $commonArgs "
  if (-not [string]::IsNullOrWhiteSpace($extraArgs)) {
    $args += "$extraArgs "
  }
  if (-not [string]::IsNullOrWhiteSpace($cookieFile) -and (Safe-TestPath $cookieFile)) {
    $args += '--cookies ' + (Escape-WinArg $cookieFile) + ' '
  }
  if (-not [string]::IsNullOrWhiteSpace($formatSelector)) {
    $args += '-f ' + (Escape-WinArg $formatSelector) + ' '
  }
  $args += '-- ' + (Escape-WinArg $cleanUrl)

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $ytdlp
  $psi.Arguments = $args
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8

  $proc = [System.Diagnostics.Process]::Start($psi)
  $stdoutText = $proc.StandardOutput.ReadToEnd()
  $stderrText = $proc.StandardError.ReadToEnd()
  $null = $proc.WaitForExit(35000)

  if ($proc.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($stdoutText)) {
    $errMsg = if ($stderrText) {
      ($stderrText -split "`r?`n" | Where-Object { $_ -and $_ -notmatch '^WARNING:' } | Select-Object -Last 1)
    } else {
      'yt-dlp could not inspect this video'
    }
    if (-not $errMsg) { $errMsg = 'yt-dlp could not inspect this video' }
    return @{ ok = $false; error = $errMsg }
  }

  try {
    $info = $stdoutText | ConvertFrom-Json
    return @{ ok = $true; info = $info }
  } catch {
    return @{ ok = $false; error = 'Invalid JSON from yt-dlp: ' + $_.Exception.Message }
  }
}

function Handle-Ping {
  $fdm = Find-FdmPath
  $ytdlp = Find-YtDlpPath
  $ffmpeg = Find-FfmpegPath
  $jsRt = Find-JsRuntimeArg
  Send-NativeMessage @{
    ok = $true
    version = '1.5.0'
    fdmPath = $fdm
    ffmpegPath = $ffmpeg
    jsRuntime = $jsRt
    hasFdmProtocol = (Test-FdmProtocolRegistered)
    hasYtdlp = (-not [string]::IsNullOrEmpty($ytdlp))
    hasFfmpeg = (-not [string]::IsNullOrEmpty($ffmpeg))
    downloadDir = (Get-DownloadsDir)
  }
}

function Handle-UpdateYtDlp {
  $py = Find-PythonPath
  $ytdlp = Find-YtDlpPath
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8

    if (-not [string]::IsNullOrEmpty($py)) {
      $psi.FileName = $py
      $psi.Arguments = '-m pip install -U "yt-dlp[default]"'
    } elseif (-not [string]::IsNullOrEmpty($ytdlp)) {
      $psi.FileName = $ytdlp
      $psi.Arguments = '-U'
    } else {
      Send-NativeMessage @{ ok = $false; error = 'Neither python nor yt-dlp was found.' }
      return
    }

    $proc = [System.Diagnostics.Process]::Start($psi)
    $out = $proc.StandardOutput.ReadToEnd()
    $err = $proc.StandardError.ReadToEnd()
    $null = $proc.WaitForExit(90000)

    if ($proc.ExitCode -eq 0) {
      Send-NativeMessage @{ ok = $true; detail = 'yt-dlp & EJS updated successfully ✓' }
    } else {
      $msg = ($err -split "`r?`n" | Where-Object { $_ } | Select-Object -Last 1)
      if (-not $msg) { $msg = ($out -split "`r?`n" | Where-Object { $_ } | Select-Object -Last 1) }
      Send-NativeMessage @{ ok = $false; error = $(if ($msg) { $msg } else { "Update exited with code $($proc.ExitCode)" }) }
    }
  } catch {
    Send-NativeMessage @{ ok = $false; error = $_.Exception.Message }
  }
}

function Resolve-BestDirectFdmStream([string]$url, [string]$requestedFormatId = '') {
  $selector = if (-not [string]::IsNullOrWhiteSpace($requestedFormatId)) {
    $requestedFormatId
  } else {
    'best[protocol^=http][vcodec!=none][acodec!=none][ext=mp4]/best[protocol^=http][vcodec!=none][acodec!=none]/b[ext=mp4]/b'
  }

  $res = Invoke-YtDlpJson $url $selector
  if (-not $res.ok) { return $res }

  $info = $res.info
  $directUrl = [string]$info.url
  $protocol = [string]$info.protocol
  $ext = if ($info.ext) { [string]$info.ext } else { 'mp4' }
  $height = [int]($info.height)
  $size = 0
  if ($info.filesize) { $size = [long]$info.filesize }
  elseif ($info.filesize_approx) { $size = [long]$info.filesize_approx }
  $referer = ''
  if ($info.http_headers -and $info.http_headers.Referer) {
    $referer = [string]$info.http_headers.Referer
  }

  $isDirectHttp = ($directUrl -match '^https?://' -and ($protocol -eq 'http' -or $protocol -eq 'https' -or [string]::IsNullOrEmpty($protocol)) -and ($directUrl -notmatch '\.m3u8(\?|$)'))

  if (-not $isDirectHttp -or [string]::IsNullOrWhiteSpace($directUrl)) {
    return @{
      ok = $false
      needsYtDlp = $true
      error = 'This video uses segmented/adaptive streams. Click a quality in the dropdown to download & merge it directly.'
    }
  }

  return @{
    ok = $true
    directUrl = $directUrl
    title = [string]$info.title
    ext = $ext
    height = $height
    quality = (Height-Label $height)
    filesize = $size
    referer = $referer
    protocol = $protocol
  }
}

function Handle-ResolveFdm($msg) {
  $url = [string]$msg.url
  if (-not (Test-SafeHttpUrl $url)) {
    Send-NativeMessage @{ ok = $false; error = 'Invalid HTTP/HTTPS URL' }
    return
  }

  $formatId = if ($msg.formatId) { [string]$msg.formatId } else { '' }
  $resolved = Resolve-BestDirectFdmStream $url $formatId
  if (-not $resolved.ok) {
    Send-NativeMessage $resolved
    return
  }

  if ($msg.launchFdm) {
    $launch = Launch-InFdm $resolved.directUrl
    if (-not $launch.ok) {
      Send-NativeMessage @{
        ok = $false
        directUrl = $resolved.directUrl
        error = $launch.error
      }
      return
    }
    $resolved.launchedFdm = $true
    $resolved.method = $launch.method
  }

  Send-NativeMessage $resolved
}

function Handle-OpenFdm($msg) {
  $url = [string]$msg.url
  if (-not (Test-SafeHttpUrl $url)) {
    Send-NativeMessage @{ ok = $false; error = 'Invalid HTTP/HTTPS URL' }
    return
  }

  $targetUrl = $url
  $ported = $false

  if (Test-NeedsUrlPorting $url) {
    $resolved = Resolve-BestDirectFdmStream $url
    if (-not $resolved.ok) {
      Send-NativeMessage $resolved
      return
    }
    $targetUrl = $resolved.directUrl
    $ported = $true
  }

  try {
    $launch = Launch-InFdm $targetUrl
    if ($launch.ok) {
      Send-NativeMessage @{
        ok = $true
        method = $launch.method
        ported = $ported
        directUrl = $targetUrl
      }
    } else {
      Send-NativeMessage @{ ok = $false; error = $launch.error }
    }
  } catch {
    Send-NativeMessage @{ ok = $false; error = $_.Exception.Message }
  }
}

function Handle-RevealFile($msg) {
  $fp = [string]$msg.filePath
  if ([string]::IsNullOrWhiteSpace($fp) -or -not (Safe-TestPath $fp)) {
    $dl = Get-DownloadsDir
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'explorer.exe'
    $psi.Arguments = Escape-WinArg $dl
    $psi.UseShellExecute = $true
    $null = [System.Diagnostics.Process]::Start($psi)
    Send-NativeMessage @{ ok = $true }
    return
  }

  $dlDir = (Get-DownloadsDir).TrimEnd('\').ToLowerInvariant()
  $full = ([System.IO.Path]::GetFullPath($fp)).ToLowerInvariant()
  if (-not $full.StartsWith($dlDir)) {
    Send-NativeMessage @{ ok = $false; error = 'Path outside Downloads folder' }
    return
  }

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'explorer.exe'
  $psi.Arguments = "/select," + (Escape-WinArg $fp)
  $psi.UseShellExecute = $true
  $null = [System.Diagnostics.Process]::Start($psi)
  Send-NativeMessage @{ ok = $true }
}

function Get-FormatScore($f, [int]$h) {
  $score = 0.0
  $vc = [string]$f.vcodec
  $ext = [string]$f.ext
  $hasAudio = ($f.acodec -and [string]$f.acodec -ne 'none')
  $proto = [string]$f.protocol

  if ($proto -eq 'http' -or $proto -eq 'https') { $score += 40 }
  elseif ($proto -like 'm3u8*') { $score += 35 }
  if ($hasAudio) { $score += 20 }
  if ($h -le 1080) {
    if ($vc -match '^avc1') { $score += 120 }
    elseif ($ext -eq 'mp4') { $score += 60 }
  } else {
    if ($vc -match '^vp0?9') { $score += 80 }
    elseif ($ext -eq 'mp4') { $score += 60 }
  }
  if ($f.fps -and [int]$f.fps -ge 50) { $score += 25 }
  if ($f.tbr) { $score += [Math]::Min(40.0, [double]$f.tbr / 500.0) }
  return $score
}

function Handle-ListFormats($msg) {
  $url = [string]$msg.url
  if (-not (Test-SafeHttpUrl $url)) {
    Send-NativeMessage @{ ok = $false; error = 'Invalid URL' }
    return
  }

  $isYouTube = Test-IsYouTubeUrl $url
  $cookieFile = ''
  try {
    if ($msg.cookies) {
      $cookieFile = Write-TempCookieFile ([string]$msg.cookies)
    }

    $res = $null
    if ($isYouTube) {
      # Use yt-dlp 2026's actual PO-token-free clients first: visionos, ios_producer, tv_samsung, tv_downgraded!
      $res = Invoke-YtDlpJson $url '' '--extractor-args "youtube:player_client=visionos,ios_producer,tv_samsung"' ''
      if (-not $res.ok -and $cookieFile) {
        $res = Invoke-YtDlpJson $url '' '--extractor-args "youtube:player_client=tv_downgraded,tv"' $cookieFile
      }
      if (-not $res.ok) {
        $res = Invoke-YtDlpJson $url '' '' ''
      }
    } else {
      $res = Invoke-YtDlpJson $url '' '' $cookieFile
    }

    if (-not $res.ok) {
      Send-NativeMessage @{ ok = $false; error = $res.error }
      return
    }

    $info = $res.info
    $hasFfmpeg = -not [string]::IsNullOrEmpty((Find-FfmpegPath))

    $bestAudio = $null
    $bestM4aAudio = $null
    foreach ($f in @($info.formats)) {
      $vc = [string]$f.vcodec
      $ac = [string]$f.acodec
      if (($ac -and $ac -ne 'none') -and (-not $vc -or $vc -eq 'none')) {
        $abr = [double]($f.abr)
        if ($null -eq $bestAudio -or $abr -gt [double]$bestAudio.abr) {
          $bestAudio = $f
        }
        if ([string]$f.ext -eq 'm4a' -and ($null -eq $bestM4aAudio -or $abr -gt [double]$bestM4aAudio.abr)) {
          $bestM4aAudio = $f
        }
      }
    }

    $chosenAudio = if ($null -ne $bestM4aAudio) { $bestM4aAudio } else { $bestAudio }
    $audioSize = 0
    if ($null -ne $chosenAudio) {
      if ($chosenAudio.filesize) { $audioSize = [long]$chosenAudio.filesize }
      elseif ($chosenAudio.filesize_approx) { $audioSize = [long]$chosenAudio.filesize_approx }
    }

    $bestByHeight = @{}
    foreach ($f in @($info.formats)) {
      $vc = [string]$f.vcodec
      $ac = [string]$f.acodec
      $fProto = [string]$f.protocol
      $fUrl = [string]$f.url
      if (-not $vc -or $vc -eq 'none') { continue }
      if ($fProto -eq 'mhtml' -or [string]$f.ext -eq 'mhtml') { continue }

      $h = [int]($f.height)
      if ($h -le 0) { continue }

      $hasAudio = ($ac -and $ac -ne 'none')
      if (-not $hasAudio -and -not $hasFfmpeg) { continue }

      $sc = Get-FormatScore $f $h
      $existing = $bestByHeight[$h]
      if ($null -eq $existing -or $sc -gt $existing._score) {
        $vSize = 0
        if ($f.filesize) { $vSize = [long]$f.filesize }
        elseif ($f.filesize_approx) { $vSize = [long]$f.filesize_approx }
        $estTotal = if ($hasAudio) { $vSize } elseif ($vSize -gt 0) { $vSize + $audioSize } else { 0 }

        $isDirectHttp = ($fUrl -match '^https?://' -and ($fProto -eq 'http' -or $fProto -eq 'https') -and $fUrl -notmatch '\.m3u8(\?|$)')
        $canDirectFdm = ($hasAudio -and $isDirectHttp -and (-not $isYouTube))

        $referer = ''
        if ($f.http_headers -and $f.http_headers.Referer) {
          $referer = [string]$f.http_headers.Referer
        }

        $fmtSelector = if ($isYouTube) {
          "bv*[height<=$h][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=$h]+ba/b[height<=$h]/best"
        } elseif ($hasAudio) {
          [string]$f.format_id
        } else {
          "$($f.format_id)+bestaudio[ext=m4a]/$($f.format_id)+bestaudio/best"
        }

        $fpsInt = [int]($f.fps)
        $fpsTag = if ($fpsInt -ge 50) { " ${fpsInt}fps" } else { '' }

        $bestByHeight[$h] = @{
          _score = $sc
          formatId = $fmtSelector
          directUrl = if ($canDirectFdm) { $fUrl } else { '' }
          canSendToFdm = $canDirectFdm
          useHelperDownload = (-not $canDirectFdm)
          protocol = $fProto
          referer = $referer
          width = [int]($f.width)
          height = $h
          fps = $fpsInt
          ext = if ($hasFfmpeg) { 'mp4' } elseif ($f.ext) { [string]$f.ext } else { 'mp4' }
          filesize = $estTotal
          quality = (Height-Label $h) + $fpsTag
          isAudio = $false
        }
      }
    }

    $results = New-Object System.Collections.ArrayList
    foreach ($h in ($bestByHeight.Keys | Sort-Object -Descending)) {
      $entry = $bestByHeight[$h]
      $entry.Remove('_score')
      $null = $results.Add($entry)
    }

    if ($null -ne $chosenAudio) {
      $audProto = [string]$chosenAudio.protocol
      $audUrl = [string]$chosenAudio.url
      $audDirect = ($audUrl -match '^https?://' -and ($audProto -eq 'http' -or $audProto -eq 'https') -and (-not $isYouTube))
      $null = $results.Add(@{
        formatId = if ($isYouTube) { 'ba[ext=m4a]/ba/best' } else { [string]$chosenAudio.format_id }
        directUrl = if ($audDirect) { $audUrl } else { '' }
        canSendToFdm = $audDirect
        useHelperDownload = (-not $audDirect)
        protocol = $audProto
        referer = ''
        width = 0
        height = 0
        fps = 0
        ext = if ($hasFfmpeg) { 'mp3' } elseif ($chosenAudio.ext) { [string]$chosenAudio.ext } else { 'm4a' }
        filesize = $audioSize
        quality = if ($chosenAudio.abr) { "Audio $([Math]::Round([double]$chosenAudio.abr)) kbps" } else { 'Audio Only' }
        isAudio = $true
      })
    }

    if ($results.Count -eq 0) {
      $null = $results.Add(@{
        formatId = 'bv*+ba/b'
        directUrl = ''
        canSendToFdm = $false
        useHelperDownload = $true
        width = 0
        height = 0
        fps = 0
        ext = 'mp4'
        filesize = 0
        quality = 'Best Available'
        isAudio = $false
      })
    }

    Send-NativeMessage @{
      ok = $true
      title = [string]$info.title
      duration = [int]($info.duration)
      hasFfmpeg = $hasFfmpeg
      isYouTube = $isYouTube
      formats = @($results)
    }
  } catch {
    Send-NativeMessage @{ ok = $false; error = $_.Exception.Message }
  } finally {
    Remove-TempFileSafe $cookieFile
  }
}

function Invoke-SingleYtDlpAttempt([string]$ytdlp, [string]$cleanUrl, [string]$ffmpeg, [string]$downloadsDir, [string]$fmtSelector, [bool]$isAudio, [string]$referer, [string]$clientArg, [string]$cookieFile, [int]$concurrency, [bool]$useJsRuntime) {
  $outTemplate = if ($isAudio) {
    Join-Path $downloadsDir '%(title).110s [Audio].%(ext)s'
  } else {
    Join-Path $downloadsDir '%(title).110s [%(height)sp].%(ext)s'
  }

  $argsList = New-Object System.Collections.ArrayList
  $null = $argsList.Add('--newline')
  $null = $argsList.Add('--no-playlist')
  $null = $argsList.Add('-4')
  $null = $argsList.Add('--progress')
  $null = $argsList.Add('-N')
  $null = $argsList.Add([string]$concurrency)
  $null = $argsList.Add('--retries')
  $null = $argsList.Add('3')
  $null = $argsList.Add('--fragment-retries')
  $null = $argsList.Add('3')

  if ($useJsRuntime) {
    $jsRt = Find-JsRuntimeArg
    if (-not [string]::IsNullOrEmpty($jsRt)) {
      $null = $argsList.Add('--js-runtimes')
      $null = $argsList.Add((Escape-WinArg $jsRt))
      $null = $argsList.Add('--remote-components')
      $null = $argsList.Add('ejs:github')
    }
  }

  if (-not [string]::IsNullOrWhiteSpace($clientArg)) {
    $null = $argsList.Add('--extractor-args')
    $null = $argsList.Add((Escape-WinArg $clientArg))
  }

  if (-not [string]::IsNullOrWhiteSpace($cookieFile) -and (Safe-TestPath $cookieFile)) {
    $null = $argsList.Add('--cookies')
    $null = $argsList.Add((Escape-WinArg $cookieFile))
  }

  $null = $argsList.Add('-f')
  $null = $argsList.Add((Escape-WinArg $fmtSelector))

  if ($isAudio -and -not [string]::IsNullOrEmpty($ffmpeg)) {
    $null = $argsList.Add('-x')
    $null = $argsList.Add('--audio-format')
    $null = $argsList.Add('mp3')
    $null = $argsList.Add('--audio-quality')
    $null = $argsList.Add('0')
  } elseif (-not [string]::IsNullOrEmpty($ffmpeg)) {
    $null = $argsList.Add('--merge-output-format')
    $null = $argsList.Add('mp4')
  }

  if (-not [string]::IsNullOrEmpty($ffmpeg)) {
    $null = $argsList.Add('--ffmpeg-location')
    $null = $argsList.Add((Escape-WinArg (Split-Path -Parent $ffmpeg)))
  }

  if ($referer -and (-not (Test-IsYouTubeUrl $cleanUrl)) -and (Test-SafeHttpUrl $referer)) {
    $null = $argsList.Add('--referer')
    $null = $argsList.Add((Escape-WinArg $referer))
  }

  $null = $argsList.Add('-o')
  $null = $argsList.Add((Escape-WinArg $outTemplate))
  $null = $argsList.Add('--')
  $null = $argsList.Add((Escape-WinArg $cleanUrl))

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $ytdlp
  $psi.Arguments = ($argsList -join ' ')
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8

  $proc = [System.Diagnostics.Process]::Start($psi)
  $finalPath = ''

  while (-not $proc.StandardOutput.EndOfStream) {
    $line = $proc.StandardOutput.ReadLine()
    if ([string]::IsNullOrWhiteSpace($line)) { continue }

    if ($line -match '\[download\]\s+(\d+(?:\.\d+)?)%.*?at\s+([^\s]+)(?:.*?ETA\s+([^\s]+))?') {
      $pct = [double]$Matches[1]
      $spd = $Matches[2]
      $eta = if ($Matches[3]) { $Matches[3] } else { '' }
      Send-NativeMessage @{
        type = 'progress'
        percent = $pct
        speed = $spd
        eta = $eta
        detail = "Downloading $([Math]::Round($pct))%$(if ($eta) { " • ETA $eta" } else { '' })"
      }
    } elseif ($line -match '\[Merger\] Merging formats into "([^"]+)"') {
      $finalPath = $Matches[1]
      Send-NativeMessage @{ type = 'progress'; percent = 98; detail = 'Merging video & audio…' }
    } elseif ($line -match '\[download\] Destination:\s+(.+)$') {
      $finalPath = $Matches[1].Trim()
    } elseif ($line -match '\[download\]\s+(.+)\s+has already been downloaded') {
      $finalPath = $Matches[1].Trim()
    } elseif ($line -match '\[ExtractAudio\] Destination:\s+(.+)$') {
      $finalPath = $Matches[1].Trim()
    }
  }

  $stderrText = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()

  if ($proc.ExitCode -eq 0) {
    return @{ ok = $true; filePath = $finalPath; stderr = $stderrText }
  }

  $errLines = @($stderrText -split "`r?`n" | Where-Object { $_ -and $_ -notmatch '^WARNING:' })
  $errLine = if ($errLines.Count -gt 0) {
    $errLines[-1]
  } elseif ($stderrText) {
    ($stderrText -split "`r?`n" | Where-Object { $_ } | Select-Object -Last 1)
  } else {
    "yt-dlp exited with code $($proc.ExitCode)"
  }
  return @{ ok = $false; error = $errLine; stderr = $stderrText }
}

function Handle-DownloadYtDlp($msg) {
  $url = [string]$msg.url
  if (-not (Test-SafeHttpUrl $url)) {
    Send-NativeMessage @{ type = 'error'; error = 'Invalid URL' }
    return
  }

  $ytdlp = Find-YtDlpPath
  if ([string]::IsNullOrEmpty($ytdlp)) {
    Send-NativeMessage @{ type = 'error'; error = 'yt-dlp is not installed. Run: winget install yt-dlp.yt-dlp' }
    return
  }

  $cleanUrl = Clean-VideoPageUrl $url
  $isYouTube = Test-IsYouTubeUrl $cleanUrl
  $ffmpeg = Find-FfmpegPath
  $downloadsDir = Get-DownloadsDir
  $isAudio = [bool]$msg.isAudio
  $targetHeight = if ($msg.height) { [int]$msg.height } else { 0 }
  $referer = if ($msg.referer) { [string]$msg.referer } else { '' }
  $gvsPot = Sanitize-Token ([string]$msg.gvsPoToken)
  $playerPot = Sanitize-Token ([string]$msg.playerPoToken)

  $baseSelector = if ($isAudio) {
    'ba[ext=m4a]/ba/best'
  } elseif ($isYouTube -and $targetHeight -gt 0) {
    if ($targetHeight -le 1080) {
      "bv*[height<=$targetHeight][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=$targetHeight]+ba/b[height<=$targetHeight]/best"
    } else {
      "bv*[height<=$targetHeight]+ba[ext=m4a]/bv*[height<=$targetHeight]+ba/b[height<=$targetHeight]/best"
    }
  } elseif ($msg.formatId -and ([string]$msg.formatId -match '^[a-zA-Z0-9_+/\-\[\]=<>.*^]+$')) {
    [string]$msg.formatId
  } else {
    'bv*+ba/b'
  }

  # Strict HLS-only selector for web_safari (NEVER falls back to PO-token-gated HTTPS!)
  $strictHlsSelector = if ($isAudio) {
    'ba[protocol^=m3u8]/b[protocol^=m3u8]'
  } elseif ($targetHeight -gt 0) {
    "b[height<=$targetHeight][protocol^=m3u8]/bv*[height<=$targetHeight][protocol^=m3u8]+ba[protocol^=m3u8]"
  } else {
    'b[protocol^=m3u8]/bv*[protocol^=m3u8]+ba[protocol^=m3u8]'
  }

  $cookieFile = ''
  $diagLines = New-Object System.Collections.ArrayList
  $null = $diagLines.Add("Timestamp: $(Get-Date -Format 'o')")
  $null = $diagLines.Add("URL: $cleanUrl | Height: $targetHeight | Audio: $isAudio | HasGvsPot: $(-not [string]::IsNullOrEmpty($gvsPot)) | HasCookies: $(-not [string]::IsNullOrEmpty([string]$msg.cookies))")

  try {
    if ($msg.cookies) {
      $cookieFile = Write-TempCookieFile ([string]$msg.cookies)
    }

    $attempts = New-Object System.Collections.ArrayList
    if ($isYouTube) {
      # 1 & 2: JS-less & PO-token-free clients (work even without yt_dlp_ejs or PO-tokens!)
      $null = $attempts.Add(@{ name = 'VisionOS (no PO-token)'; client = 'youtube:player_client=visionos'; fmt = $baseSelector; ck = ''; n = 4; js = $false })
      $null = $attempts.Add(@{ name = 'iOS Producer (no PO-token)'; client = 'youtube:player_client=ios_producer'; fmt = $baseSelector; ck = ''; n = 4; js = $false })

      # 3: Samsung TV client (GVS_PO = False, yt-dlp 2026 default)
      $null = $attempts.Add(@{ name = 'TV Samsung'; client = 'youtube:player_client=tv_samsung'; fmt = $baseSelector; ck = ''; n = 4; js = $true })

      # 4: Brave's REAL live PO-token + cookies on Web client!
      if (-not [string]::IsNullOrEmpty($gvsPot)) {
        $potArg = "youtube:player_client=web;po_token=web.gvs+$gvsPot"
        if (-not [string]::IsNullOrEmpty($playerPot)) {
          $potArg += ",web.player+$playerPot"
        }
        $null = $attempts.Add(@{ name = 'Brave live PO-token (Web)'; client = $potArg; fmt = $baseSelector; ck = $cookieFile; n = 4; js = $true })
      }

      # 5: Strict Safari HLS-only (.m3u8 requires NO PO-token!)
      $null = $attempts.Add(@{ name = 'Safari HLS (.m3u8)'; client = 'youtube:player_client=web_safari'; fmt = $strictHlsSelector; ck = ''; n = 4; js = $true })

      # 6: Authenticated TV Downgraded + TV with Brave cookies (GVS_PO = False!)
      if (-not [string]::IsNullOrEmpty($cookieFile)) {
        $null = $attempts.Add(@{ name = 'TV Downgraded + Brave cookies'; client = 'youtube:player_client=tv_downgraded'; fmt = $baseSelector; ck = $cookieFile; n = 2; js = $true })
        $null = $attempts.Add(@{ name = 'TV + Brave cookies'; client = 'youtube:player_client=tv'; fmt = $baseSelector; ck = $cookieFile; n = 2; js = $true })
      } else {
        $null = $attempts.Add(@{ name = 'TV Downgraded'; client = 'youtube:player_client=tv_downgraded'; fmt = $baseSelector; ck = ''; n = 2; js = $true })
      }
    } else {
      $null = $attempts.Add(@{ name = 'Direct stream'; client = ''; fmt = $baseSelector; ck = $cookieFile; n = 4; js = $true })
    }

    $lastError = 'Download failed'
    for ($idx = 0; $idx -lt $attempts.Count; $idx++) {
      $a = $attempts[$idx]
      $label = if ($idx -eq 0) {
        "Connecting ($($a.name))…"
      } else {
        "Trying $($idx + 1)/$($attempts.Count): $($a.name)…"
      }
      Send-NativeMessage @{ type = 'progress'; percent = 2; detail = $label }

      $res = Invoke-SingleYtDlpAttempt $ytdlp $cleanUrl $ffmpeg $downloadsDir $a.fmt $isAudio $referer $a.client $a.ck $a.n $a.js
      $null = $diagLines.Add("[$($idx + 1)] $($a.name) => ok=$($res.ok) err=$($res.error)")

      if ($res.ok) {
        Write-DiagLog $diagLines
        $fp = [string]$res.filePath
        $leaf = if ($fp) { Split-Path -Leaf $fp } else { 'video saved to Downloads' }
        Send-NativeMessage @{
          type = 'done'
          filePath = $fp
          detail = "Saved: $leaf"
        }
        return
      }
      $lastError = $res.error
    }

    Write-DiagLog $diagLines
    Send-NativeMessage @{
      type = 'error'
      error = $lastError
      suggestUpdate = ($lastError -match '403|Forbidden|Sign in|format')
    }
  } catch {
    $null = $diagLines.Add("EXCEPTION: $($_.Exception.Message)")
    Write-DiagLog $diagLines
    Send-NativeMessage @{ type = 'error'; error = $_.Exception.Message }
  } finally {
    Remove-TempFileSafe $cookieFile
  }
}

# Main message loop
while ($true) {
  $msg = $null
  try {
    $msg = Read-NativeMessage
  } catch {
    break
  }
  if ($null -eq $msg) { break }

  try {
    $action = [string]$msg.action
    switch ($action) {
      'ping'           { Handle-Ping }
      'update_ytdlp'   { Handle-UpdateYtDlp }
      'resolve_fdm'    { Handle-ResolveFdm $msg }
      'open_fdm'       { Handle-OpenFdm $msg }
      'reveal_file'    { Handle-RevealFile $msg }
      'list_formats'   { Handle-ListFormats $msg }
      'download_ytdlp' { Handle-DownloadYtDlp $msg }
      default          { Send-NativeMessage @{ ok = $false; error = "Unknown action: $action" } }
    }
  } catch {
    try {
      Send-NativeMessage @{ ok = $false; error = $_.Exception.Message }
    } catch {
      break
    }
  }
}
