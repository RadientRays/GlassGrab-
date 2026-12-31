@echo off
title GlassGrab - Uninstall Windows Companion Helper

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$hosts = @('com.glassgrab.helper', 'com.fdmvideotab.helper');" ^
  "$browsers = @('BraveSoftware\Brave-Browser', 'Google\Chrome', 'Microsoft\Edge', 'Chromium', 'Vivaldi');" ^
  "foreach ($b in $browsers) {" ^
  "  foreach ($h in $hosts) {" ^
  "    $k = 'HKCU:\Software\' + $b + '\NativeMessagingHosts\' + $h;" ^
  "    if (Test-Path $k) { Remove-Item -Path $k -Recurse -Force }" ^
  "  }" ^
  "}" ^
  "foreach ($f in @('com.glassgrab.helper.json', 'com.fdmvideotab.helper.json', 'last-download.log')) {" ^
  "  $m = Join-Path '%~dp0' $f;" ^
  "  if (Test-Path -LiteralPath $m) { Remove-Item -LiteralPath $m -Force }" ^
  "}" ^
  "Write-Host '[OK] GlassGrab Companion Helper uninstalled.' -ForegroundColor Green;"

pause
