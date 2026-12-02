@echo off
setlocal
cd /d "%~dp0"

set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS%" set "PS=powershell.exe"

echo Stopping MOOC manager...
"%PS%" -NoProfile -ExecutionPolicy Bypass -Command "$edgeProfile = Join-Path $env:LOCALAPPDATA 'MoocManagerPage'; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and (($_.Name -eq 'msedge.exe' -and $_.CommandLine -and $_.CommandLine.Contains($edgeProfile)) -or ($_.Name -eq 'powershell.exe' -and $_.CommandLine -like '*tray.ps1*') -or ($_.Name -eq 'node.exe' -and $_.CommandLine -like '*server.js*')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"

echo Manager stopped, page window closed. The MOOC program (if running) is left alone.
echo To stop the MOOC program too, use the tray menu.

timeout /t 3 >nul
exit /b 0
