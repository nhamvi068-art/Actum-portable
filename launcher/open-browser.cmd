@echo off
REM ==========================================================================
REM  Wait for the Magpie server, then open the browser.
REM
REM  This is a separate file because wrapping a for-loop with a pipe and
REM  escaped brackets inside another batch file needs several layers of
REM  escaping and is very easy to get wrong. As a standalone script it
REM  only needs one layer.
REM
REM  Usage: open-browser.cmd [port]
REM
REM  Pure ASCII on purpose - see bootstrap.cmd for the reason.
REM ==========================================================================

setlocal

set "PORT=%~1"
if "%PORT%"=="" set "PORT=8899"
set "URL=http://127.0.0.1:%PORT%/"
set "PROBE=%TEMP%\magpie_probe_body.txt"

REM Wait up to 90 seconds. Each round sleeps about one second.
for /l %%i in (1,1,90) do (
    curl -s --max-time 3 -o "%PROBE%" "http://127.0.0.1:%PORT%/api/stats" >nul 2>&1
    if not errorlevel 1 (
        if exist "%PROBE%" (
            findstr /r /c:"total" "%PROBE%" >nul 2>&1
            if not errorlevel 1 (
                start "" "%URL%"
                del /q "%PROBE%" >nul 2>&1
                exit /b 0
            )
        )
    )
    ping -n 2 127.0.0.1 >nul
)

REM Still not up after 90 seconds - do not open the browser, so the user
REM does not end up staring at an error page.
del /q "%PROBE%" >nul 2>&1
exit /b 1
