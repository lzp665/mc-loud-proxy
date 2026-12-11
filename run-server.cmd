@echo off
rem ============================================================
rem  run-server.cmd -- the REAL server process, run attached to the
rem  console that started it.
rem
rem  Why a separate file: start.cmd launches this with "start /b",
rem  so node shares the caller's console. Closing that console sends
rem  CTRL_CLOSE_EVENT to everything attached to it, which terminates
rem  node -- that is exactly the requested behaviour: "close the
rem  window and the service stops".
rem
rem  Output goes to log files, so nothing floods the info window.
rem
rem  NOTE: keep this file ASCII-only (cmd.exe decodes .cmd with the
rem  console code page).
rem ============================================================
setlocal
cd /d "%~dp0"
node "%~dp0server.mjs" >> "%~dp0server.log" 2>> "%~dp0server.log.err"
set "RC=%ERRORLEVEL%"
endlocal & exit /b %RC%
