@echo off
setlocal
cd /d "%~dp0"

set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS%" set "PS=powershell.exe"

rem Launch the tray guardian with no visible window.
rem -StartMooc also brings up aoaostar_mooc.exe as a child of the tray,
rem so it keeps running even if the web service restarts.
start "" "%PS%" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0tray.ps1" -StartMooc

exit /b 0
