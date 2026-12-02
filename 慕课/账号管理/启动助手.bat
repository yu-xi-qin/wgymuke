@echo off
rem Relaunch hidden so the launcher does not leave a console window behind.
if "%1" == "h" goto begin
    mshta vbscript:createobject("wscript.shell").run("%~nx0 h",0)(window.close)&&exit
:begin
setlocal
cd /d "%~dp0"

set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS%" set "PS=powershell.exe"

rem -StartMooc also brings up aoaostar_mooc.exe as a child of the tray,
rem so it keeps running even if the web service restarts.
rem -OpenPage opens the manager page as soon as the service is ready.
"%PS%" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0tray.ps1" -StartMooc -OpenPage

exit /b 0