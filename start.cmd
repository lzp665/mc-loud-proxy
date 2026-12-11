@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
set "DIR=%~dp0"

rem ============================================================
rem  mc-loud-proxy - Windows launcher (dispatcher)
rem
rem  NOTE: this file is intentionally ASCII-only. cmd.exe parses a .cmd file
rem  with the console code page at parse time, so CJK text saved as UTF-8 is
rem  decoded as mojibake and can inject & | > into a line ("... is not
rem  recognized as an internal or external command"). Keep it ASCII.
rem
rem  Double-click (no argument) -> start hidden AND show a summary window
rem                                (local API / LAN API / api key / setup page)
rem  start.cmd info              -> same summary window
rem  start.cmd start|hidden      -> hidden start only, no window (for scripts)
rem  start.cmd console           -> run in THIS window (foreground, for debugging)
rem  start.cmd stop              -> stop (verifies the pid really is our node)
rem  start.cmd restart           -> stop, wait for the port, then start
rem  start.cmd status            -> health + pid + version
rem  start.cmd doctor            -> full environment diagnostics
rem  start.cmd version           -> local version and latest GitHub release
rem  start.cmd logs [n]          -> tail server logs (default 40 lines)
rem  start.cmd open              -> open the token setup page in a browser
rem ============================================================

set "ACTION=%~1"
if "%ACTION%"=="" goto info
if /i "%ACTION%"=="info"    goto info
if /i "%ACTION%"=="start"   goto hidden
if /i "%ACTION%"=="hidden"  goto hidden
if /i "%ACTION%"=="console" goto console
if /i "%ACTION%"=="fg"      goto console

if /i "%ACTION%"=="stop"    goto passthru
if /i "%ACTION%"=="restart" goto passthru
if /i "%ACTION%"=="status"  goto passthru
if /i "%ACTION%"=="doctor"  goto passthru
if /i "%ACTION%"=="version" goto passthru
if /i "%ACTION%"=="logs"    goto passthru
if /i "%ACTION%"=="open"    goto passthru

echo Unknown action: %ACTION%
echo.
echo usage: start.cmd [info^|start^|console^|stop^|restart^|status^|doctor^|version^|logs [n]^|open]
exit /b 2

:info
rem ---------------------------------------------------------------------------
rem Attached mode (double-click): the REAL server runs hidden inside THIS console
rem via run-server.cmd, so closing this window stops the service.
rem Use "start.cmd start" for the detached/background mode instead.
rem ---------------------------------------------------------------------------
set "ATTACHED=0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%DIR%start.ps1" running >nul 2>nul
if not errorlevel 1 goto info_show
set "ATTACHED=1"

where node >nul 2>nul
if errorlevel 1 (
  echo [mc-loud-proxy] Node.js not found. Install Node.js 18+ from https://nodejs.org/
  pause
  exit /b 1
)

echo [mc-loud-proxy] starting server (hidden in this window)...
start "" /b "%DIR%run-server.cmd"
powershell -NoProfile -ExecutionPolicy Bypass -File "%DIR%start.ps1" wait 40 >nul 2>nul
if errorlevel 1 (
  echo [mc-loud-proxy] start failed - see server.log.err ^(or run: start.cmd doctor^)
  powershell -NoProfile -ExecutionPolicy Bypass -File "%DIR%start.ps1" info
  echo.
  echo Press any key to close this window
  pause >nul
  exit /b 1
)

:info_show
powershell -NoProfile -ExecutionPolicy Bypass -File "%DIR%start.ps1" info
echo.
if "%ATTACHED%"=="1" (
  echo This window OWNS the server: closing it stops the service.
) else (
  echo The server is already running - not started by this window - so closing this window leaves it on.
)
echo.
echo Want it in the background instead?  start.cmd start
pause >nul
exit /b 0

:passthru
powershell -NoProfile -ExecutionPolicy Bypass -File "%DIR%start.ps1" %ACTION% %2
exit /b %ERRORLEVEL%

:hidden
rem Step trace (append-only) so a failed double-click leaves evidence behind.
echo [%DATE% %TIME%] hidden branch start >> "%DIR%start-trace.log"
where wscript >nul 2>nul
if errorlevel 1 (
  echo [%DATE% %TIME%] wscript NOT found, falling back to visible start >> "%DIR%start-trace.log"
  goto console_check
)
if not exist "%DIR%start-hidden.vbs" (
  echo [%DATE% %TIME%] start-hidden.vbs missing, falling back to visible start >> "%DIR%start-trace.log"
  goto console_check
)
rem NOTE: do NOT use "start /b" here. /b keeps wscript attached to THIS console,
rem and this script exits immediately afterwards, so the console closes and takes
rem wscript (and the start it was performing) down with it. Without /b, start
rem launches wscript as a detached process that survives the console closing.
start "" wscript //nologo "%DIR%start-hidden.vbs"
echo [%DATE% %TIME%] wscript launched (detached) >> "%DIR%start-trace.log"
exit /b 0

:console_check
where node >nul 2>nul
if errorlevel 1 (
  echo [mc-loud-proxy] Node.js not found. Install Node.js 18+ from https://nodejs.org/
  pause
  exit /b 1
)
goto console

:console
rem Foreground mode: stop any background instance first (otherwise the port is busy),
rem then run node right here so its output is visible and Ctrl+C works.
powershell -NoProfile -ExecutionPolicy Bypass -File "%DIR%start.ps1" stop >nul 2>nul
where node >nul 2>nul
if errorlevel 1 (
  echo [mc-loud-proxy] Node.js not found. Install Node.js 18+ from https://nodejs.org/
  pause
  exit /b 1
)
echo [mc-loud-proxy] foreground mode - close this window or press Ctrl+C to stop
echo.
node "%DIR%server.mjs"
echo.
echo [mc-loud-proxy] node exited with code %ERRORLEVEL%
pause
exit /b %ERRORLEVEL%
