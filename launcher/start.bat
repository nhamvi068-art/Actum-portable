@echo off
REM ==========================================================================
REM  Magpie one-click launcher (Windows)
REM
REM  Double-click this file and it will:
REM    1. prepare the Python runtime, dependencies and library directory
REM       (first run does the heavy lifting, later runs are instant)
REM    2. start the local server on http://127.0.0.1:8899
REM    3. open the browser once the server is ready
REM
REM  Closing this window stops the server.
REM
REM  IMPORTANT: this file is PURE ASCII on purpose - see the note in
REM  bootstrap.cmd for why a batch file must not contain Chinese.
REM ==========================================================================

setlocal EnableDelayedExpansion

set "LAUNCHER_DIR=%~dp0"
for %%I in ("%LAUNCHER_DIR%..") do set "ROOT=%%~fI"
set "RUNTIME_DIR=%LOCALAPPDATA%\MagpieRuntime"
set "PY_PATH_FILE=%RUNTIME_DIR%\python-path.txt"
set "MSG=%LAUNCHER_DIR%msg.ps1"
set "RUNNER=%LAUNCHER_DIR%magpie_runner.py"

set "LIB_DIR=%LOCALAPPDATA%\Magpie"
set "HOST=127.0.0.1"
set "PORT=8899"

REM Optional arguments: start.bat [port] [library dir]
if not "%~1"=="" set "PORT=%~1"
if not "%~2"=="" set "LIB_DIR=%~2"
set "URL=http://127.0.0.1:%PORT%/"

REM PowerShell is needed for the message helper, so locate it first.
call :find_ps

call :say launcher.banner1
call :say launcher.banner2 "%PORT%"
call :say launcher.banner3 "%PORT%"
call :say launcher.banner4

REM ==========================================================================
REM  0. Is Magpie already running? Then just open the browser.
REM ==========================================================================
call :is_magpie_running
if "%MAGPIE_UP%"=="1" (
    call :say launcher.already_running
    start "" "%URL%"
    echo.
    call :say launcher.close_hint
    echo.
    REM ping instead of timeout: "timeout" needs a console stdin and
    REM fails with "not supported" when the input is redirected.
    ping -n 4 127.0.0.1 >nul
    endlocal & exit /b 0
)

REM ==========================================================================
REM  1. Prepare the environment
REM ==========================================================================
echo.
call :say launcher.step_prep
echo.
call "%LAUNCHER_DIR%bootstrap.cmd"
if errorlevel 1 (
    echo.
    call :say launcher.prep_failed
    echo.
    call :wait_for_user
    endlocal & exit /b 1
)

REM ==========================================================================
REM  1b. Update check (daily, never blocks startup)
REM     check_update.ps1 always exits 0; failures are silent-ish by design.
REM ==========================================================================
if defined PS_EXE if exist "%LAUNCHER_DIR%check_update.ps1" (
    "%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%LAUNCHER_DIR%check_update.ps1"
)

REM ==========================================================================
REM  2. Read back the interpreter path
REM ==========================================================================
set "PYTHON="
if exist "%PY_PATH_FILE%" set /p "PYTHON="<"%PY_PATH_FILE%"
if not defined PYTHON (
    echo.
    call :say launcher.no_python "%PY_PATH_FILE%"
    echo.
    call :wait_for_user
    endlocal & exit /b 1
)

REM ==========================================================================
REM  3. Port conflict check
REM ==========================================================================
call :is_port_taken
if "%PORT_TAKEN%"=="1" (
    echo.
    call :say launcher.port_conflict "%PORT%"
    echo.
    call :say launcher.port_tip
    call :say launcher.port_tip2 "%PORT%"
    echo.
    call :wait_for_user
    endlocal & exit /b 1
)

REM ==========================================================================
REM  4. Start the server
REM ==========================================================================
echo.
call :say launcher.step_start
echo.
call :say launcher.dash
call :say launcher.info_url "%URL%"
call :say launcher.info_lib "%LIB_DIR%"
call :say launcher.info_python "%PYTHON%"
call :say launcher.dash
call :say launcher.service_hint
call :say launcher.dash
echo.

REM Magpie locates its static assets relative to Path(__file__), so the
REM project root must be on sys.path. launcher\magpie_runner.py injects
REM it - that works for a normal Python AND for embeddable Python
REM (which ignores both PYTHONPATH and the working directory).
set "PYTHONPATH=%ROOT%"
set "MAGPIE_LIB_DIR=%LIB_DIR%"

REM Do not litter the package with __pycache__ folders: this way the
REM project folder can live on a read-only medium (USB stick, shared
REM drive) without Python failing to write bytecode.
set "PYTHONDONTWRITEBYTECODE=1"

REM A separate process waits for the server and opens the browser.
REM Starting it detached means closing this window does not kill it.
start "Magpie Browser Opener" /min cmd /c ""%LAUNCHER_DIR%open-browser.cmd" %PORT%"

"%PYTHON%" "%RUNNER%" magpie.gallery --lib "%LIB_DIR%" --port %PORT% --host %HOST%

REM The server has exited.
echo.
call :say launcher.stopped
echo.
call :wait_for_user
endlocal & exit /b 0

REM ==========================================================================
REM  :say <key> [args...] - print a Chinese message via msg.ps1
REM ==========================================================================
:say
set "MSGKEY=%~1"
shift
set "MSGARGS="
:collect_args
if "%~1"=="" goto :say_print
set "MSGARGS=!MSGARGS! "%~1""
shift
goto :collect_args
:say_print
if defined PS_EXE (
    "%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%MSG%" "!MSGKEY!" !MSGARGS! 2>nul
    if not errorlevel 1 goto :say_done
)
echo   [!MSGKEY!]
:say_done
set "MSGKEY="
set "MSGARGS="
exit /b 0

REM ==========================================================================
REM  :wait_for_user - hold the window open so the message is readable
REM
REM  "pause" needs a console stdin; when the input is redirected it
REM  fails immediately, so fall back to a plain sleep to keep the window
REM  open in that case too.
REM ==========================================================================
:wait_for_user
pause >nul 2>&1
if errorlevel 1 ping -n 8 127.0.0.1 >nul
exit /b 0

REM ==========================================================================
REM  :find_ps - locate PowerShell (Windows PowerShell 5.1 or PowerShell 7+)
REM ==========================================================================
:find_ps
set "PS_EXE="
if exist "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" (
    set "PS_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
)
if not defined PS_EXE (
    for /f "tokens=*" %%P in ('where pwsh 2^>nul') do (
        if not defined PS_EXE set "PS_EXE=%%P"
    )
)
exit /b 0

REM ==========================================================================
REM  :is_magpie_running - probe /api/stats, sets MAGPIE_UP=1/0
REM
REM  The response body is checked, not just the status code: curl against
REM  a socket that is not an HTTP server can report "200" even though the
REM  reply is not a valid Magpie answer. The body must contain the
REM  "total" field that /api/stats always returns.
REM ==========================================================================
:is_magpie_running
set "MAGPIE_UP=0"
set "MAGPIE_BODY=%TEMP%\magpie_probe_body.txt"
curl -s --max-time 3 -o "%MAGPIE_BODY%" "http://127.0.0.1:%PORT%/api/stats" >nul 2>&1
if not errorlevel 1 (
    if exist "%MAGPIE_BODY%" (
        findstr /r /c:"total" "%MAGPIE_BODY%" >nul 2>&1
        if not errorlevel 1 set "MAGPIE_UP=1"
    )
)
del /q "%MAGPIE_BODY%" >nul 2>&1
exit /b 0

REM ==========================================================================
REM  :is_port_taken - the port is busy but Magpie is not on it
REM
REM  Uses netstat instead of a PowerShell TcpClient probe: PowerShell
REM  chokes on the "nul" redirect (it wants a real file), and netstat is
REM  present on every Windows box without any extra dependency.
REM ==========================================================================
:is_port_taken
set "PORT_TAKEN=0"
netstat -ano -p tcp 2>nul | findstr /r /c:"127.0.0.1:%PORT% .*LISTENING" >nul 2>&1
if not errorlevel 1 set "PORT_TAKEN=1"
REM Also catch a listener bound to 0.0.0.0 on that port.
if "%PORT_TAKEN%"=="0" (
    netstat -ano -p tcp 2>nul | findstr /r /c:":%PORT% .*LISTENING" >nul 2>&1
    if not errorlevel 1 (
        REM A 0.0.0.0 listener is a conflict too, but only report it when
        REM it is not one of our own Magpie instances (already handled by
        REM the /api/stats probe above).
        set "PORT_TAKEN=1"
    )
)
exit /b 0
