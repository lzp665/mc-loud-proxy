@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

rem ============================================================
rem  mc-loud-proxy - Windows launcher
rem
rem  NOTE: this file is intentionally ASCII-only. cmd.exe parses a .cmd file
rem  with the console code page at parse time, so CJK text saved as UTF-8 is
rem  decoded as mojibake and can inject & | > into a line ("... is not
rem  recognized as an internal or external command"). Keep it ASCII.
rem
rem  Double-click (no argument) -> hidden start via start-hidden.vbs, no console
rem  start.cmd start            -> start in THIS window (visible, for debugging)
rem  start.cmd stop             -> stop
rem  start.cmd status           -> show status
rem ============================================================

if "%~1"=="" goto hidden

set "ACTION=%~1"
if /i "%ACTION%"=="doctor" goto doctor
goto run

:hidden
rem Step trace (append-only) so a failed double-click leaves evidence behind.
echo [%DATE% %TIME%] hidden branch start >> "%~dp0start-trace.log"
where wscript >nul 2>nul
if errorlevel 1 (
  echo [%DATE% %TIME%] wscript NOT found, falling back to visible start >> "%~dp0start-trace.log"
  goto run_visible_start
)
if not exist "%~dp0start-hidden.vbs" (
  echo [%DATE% %TIME%] start-hidden.vbs missing, falling back to visible start >> "%~dp0start-trace.log"
  goto run_visible_start
)
rem NOTE: do NOT use "start /b" here. /b keeps wscript attached to THIS console,
rem and this script exits immediately afterwards, so the console closes and takes
rem wscript (and the start it was performing) down with it. Without /b, start
rem launches wscript as a detached process that survives the console closing.
start "" wscript //nologo "%~dp0start-hidden.vbs"
echo [%DATE% %TIME%] wscript launched (detached) >> "%~dp0start-trace.log"
exit /b 0

:run_visible_start
set "ACTION=start"

:run
where node >nul 2>nul
if errorlevel 1 (
  echo [mc-loud-proxy] Node.js not found. Install Node.js 18+ from https://nodejs.org/
  pause
  exit /b 1
)

if /i "%ACTION%"=="restart" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" stop
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" start
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %ACTION%
)

if /i "%ACTION%"=="start" (
  echo.
  echo Setup page: http://127.0.0.1:8787/setup   ^(port comes from config.json^)
  echo.
  echo Press any key to close this window ^(the server keeps running^)
  pause >nul
)
if /i "%ACTION%"=="status" (
  echo.
  pause >nul
)
endlocal
goto :eof

:doctor
echo.
echo --- diagnostics ---
echo script dir: %~dp0
echo --- node ---
where node
node -v
if errorlevel 1 echo NODE NOT FOUND ON PATH
echo --- project files ---
if exist "%~dp0server.mjs" (echo server.mjs: OK) else (echo server.mjs: MISSING)
if exist "%~dp0config.json" (echo config.json: OK) else (echo config.json: MISSING)
echo --- port from config.json ---
powershell -NoProfile -Command "try{ (Get-Content '%~dp0config.json' -Raw | ConvertFrom-Json).port }catch{ 'config.json unreadable' }"
echo --- listeners on 8787 ---
netstat -ano | findstr ":8787"
echo --- last start.log ---
if exist "%~dp0start.log" (type "%~dp0start.log") else (echo no start.log)
echo --- last server.log.err (tail) ---
if exist "%~dp0server.log.err" (powershell -NoProfile -Command "Get-Content '%~dp0server.log.err' -Tail 15") else (echo no server.log.err)
echo.
pause >nul
endlocal
goto :eof
