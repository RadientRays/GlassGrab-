@echo off
title GlassGrab - Windows Companion Helper Installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-helper.ps1" %*
echo.
pause
