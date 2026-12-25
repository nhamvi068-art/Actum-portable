@echo off
REM ==========================================================================
REM  Magpie Bootstrap - environment setup (idempotent)
REM
REM  Prepares a Python runtime that can run magpie.gallery, installs the
REM  dependencies, and creates the library directory.
REM
REM  IMPORTANT: this file is PURE ASCII on purpose.
REM  cmd.exe parses a batch file byte-by-byte using the current code page.
REM  A single non-ASCII byte anywhere in the file (even inside a REM
REM  comment) desynchronises the parser, and every following line gets
REM  executed as a command -> "xxx is not recognized as an internal or
REM  external command".
REM  All Chinese text lives in launcher\msg.ps1, which PowerShell prints
REM  correctly - PowerShell reads the UTF-8 script and writes UTF-8 output
REM  without going through cmd's code page parsing.
REM
REM  Usage:
REM    launcher\bootstrap.cmd              normal setup
REM    launcher\bootstrap.cmd --force      ignore cache, reinstall
REM    launcher\bootstrap.cmd --diagnose  print status only, change nothing
REM
REM  Output: writes the interpreter path to
REM          %LOCALAPPDATA%\MagpieRuntime\python-path.txt
REM ==========================================================================

setlocal EnableDelayedExpansion

REM - paths -
set "LAUNCHER_DIR=%~dp0"
for %%I in ("%LAUNCHER_DIR%..") do set "ROOT=%%~fI"
set "RUNTIME_DIR=%LOCALAPPDATA%\MagpieRuntime"
set "LOG_FILE=%RUNTIME_DIR%\bootstrap.log"
set "OK_FLAG=%RUNTIME_DIR%\.bootstrap-ok"
set "PY_PATH_FILE=%RUNTIME_DIR%\python-path.txt"
set "VENV_DIR=%RUNTIME_DIR%\venv"
set "VENV_PY=%VENV_DIR%\Scripts\python.exe"
set "EMBED_DIR=%RUNTIME_DIR%\python312"
set "EMBED_PY=%EMBED_DIR%\python.exe"
set "EMBED_ZIP_URL=https://www.python.org/ftp/python/3.12.8/python-3.12.8-embed-amd64.zip"
set "GETPIP_URL=https://bootstrap.pypa.io/get-pip.py"
set "RUNNER=%ROOT%\launcher\magpie_runner.py"
set "MSG=%ROOT%\launcher\msg.ps1"

set "LIB_DIR=%LOCALAPPDATA%\Magpie"

set "FORCE=0"
set "DIAGNOSE_ONLY=0"
if /i "%~1"=="--force" set "FORCE=1"
if /i "%~1"=="--diagnose" set "DIAGNOSE_ONLY=1"

REM - log setup -
if not exist "%RUNTIME_DIR%" mkdir "%RUNTIME_DIR%" >nul 2>&1
if "%DIAGNOSE_ONLY%"=="0" (
    echo [%DATE% %TIME%] bootstrap start >> "%LOG_FILE%"
)

REM PowerShell is needed for the message helper, so locate it first.
call :find_ps

call :say bootstrap.title
call :say bootstrap.title2

REM ==========================================================================
REM  1. Prepare the Python runtime
REM
REM  Three routes, highest priority first:
REM    a) the interpreter that worked last time  - fastest
REM    b) system Python (we build an isolated venv from it)
REM    c) embeddable Python - fallback for a brand new machine
REM ==========================================================================
set "PYTHON="

REM 1a. previously working interpreter
if not "%FORCE%"=="1" if exist "%PY_PATH_FILE%" (
    set "CACHED="
    set /p "CACHED="<"%PY_PATH_FILE%"
    if defined CACHED if exist "!CACHED!" (
        call :probe_python "!CACHED!"
        if "!PY_OK!"=="1" set "PYTHON=!CACHED!"
    )
)

REM 1b. the project's own .venv - MUST be validated, because the one
REM     checked into the repo can point at an uninstalled Python
REM     ("No Python at ..."), which dies the moment it is used.
if not defined PYTHON if exist "%ROOT%\.venv\Scripts\python.exe" (
    call :probe_python "%ROOT%\.venv\Scripts\python.exe"
    if "!PY_OK!"=="1" set "PYTHON=%ROOT%\.venv\Scripts\python.exe"
)

REM 1c. our dedicated venv
if not defined PYTHON if exist "%VENV_PY%" (
    call :probe_python "%VENV_PY%"
    if "!PY_OK!"=="1" set "PYTHON=%VENV_PY%"
)

REM 1d. system Python
if not defined PYTHON call :find_system_python

REM 1e. embeddable. In diagnose mode we must NOT download anything -
REM     inspecting the machine should not change it.
if not defined PYTHON (
    if "%DIAGNOSE_ONLY%"=="1" (
        call :say bootstrap.diag_embed_note
        goto :diagnose
    )
    call :install_embeddable
    if not defined PYTHON (
        call :fail bootstrap.fail_python
        endlocal & exit /b 1
    )
)

if "%DIAGNOSE_ONLY%"=="1" goto :diagnose

REM ==========================================================================
REM  2. Dependencies
REM ==========================================================================
call :ensure_dependencies
if not "!DEPS_OK!"=="1" (
    call :fail bootstrap.fail_deps
    endlocal & exit /b 1
)

REM ==========================================================================
REM  3. Library directory
REM ==========================================================================
call :ensure_library
if not "!LIB_OK!"=="1" (
    call :fail bootstrap.fail_lib
    endlocal & exit /b 1
)

REM ==========================================================================
REM  4. Record the result
REM ==========================================================================
> "%PY_PATH_FILE%" echo %PYTHON%
if "%FORCE%"=="1" del /q "%OK_FLAG%" >nul 2>&1
> "%OK_FLAG%" echo ok

call :say bootstrap.done
endlocal & exit /b 0

REM ==========================================================================
REM  Diagnose mode
REM ==========================================================================
:diagnose
call :say bootstrap.diag_python "%PYTHON%"
call :say bootstrap.diag_root "%ROOT%"
call :say bootstrap.diag_lib "%LIB_DIR%"
call :say bootstrap.diag_runtime "%RUNTIME_DIR%"
if defined PYTHON (
    call :probe_deps
    if "!DEPS_OK!"=="1" (call :say bootstrap.diag_deps_ok) else (call :say bootstrap.diag_deps_bad)
)
endlocal & exit /b 0

REM ==========================================================================
REM  :say <key> [args...]
REM  Print a Chinese message via msg.ps1.
REM
REM  PowerShell does the Unicode work: cmd cannot print Chinese from a
REM  batch file (see the note at the top of this file), but PowerShell
REM  reads the UTF-8 script and writes UTF-8 output without going
REM  through cmd's code page parsing.
REM
REM  Note: %* is not affected by SHIFT, so the arguments are collected
REM  into MSGARGS by hand - otherwise the key would be passed twice.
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
REM PowerShell missing or the helper failed - print the key so the
REM output is still readable rather than silently empty.
echo   [!MSGKEY!]
:say_done
set "MSGKEY="
set "MSGARGS="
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
REM  :fail <key>
REM  Print the error and hold the window open, so the user is not
REM  left staring at a window that closed by itself.
REM
REM  "exit /b 1" alone is NOT enough: the caller does "call :fail", and
REM  a "call" returns to the caller when the subroutine ends. The exit
REM  code is what actually stops the flow, so the caller must check it.
REM ==========================================================================
:fail
call :say %~1
echo.
call :say bootstrap.log_hint "%LOG_FILE%"
echo.
REM "pause" needs a console stdin; when the input is redirected it
REM fails immediately, so fall back to a plain sleep to keep the window
REM open in that case too.
pause >nul 2>&1
if errorlevel 1 ping -n 10 127.0.0.1 >nul
endlocal & exit /b 1

REM ==========================================================================
REM  :probe_python <path>
REM  Can it run? Is it >= 3.10? Does it have pip? Sets PY_OK=1/0
REM ==========================================================================
:probe_python
set "PY_OK=0"
"%~1" -c "import sys; raise SystemExit(0 if sys.version_info>=(3,10) else 1)" >nul 2>&1
if errorlevel 1 exit /b 0
"%~1" -m pip --version >nul 2>&1
if errorlevel 1 exit /b 0
set "PY_OK=1"
exit /b 0

REM ==========================================================================
REM  :probe_deps  - are all dependencies present? Sets DEPS_OK=1/0
REM
REM  Besides the third-party packages, magpie itself must import too -
REM  having every dependency but a broken magpie import is still a failure.
REM ==========================================================================
:probe_deps
set "DEPS_OK=0"
REM check_deps.py prints "OK" when everything is present, or a
REM pipe-separated list of the missing modules otherwise.
REM
REM The output goes through a file rather than a "for /f" pipe: a
REM command with a quoted path inside a "for /f" needs a "call" to be
REM expanded twice, and the file route has no such trap.
set "DEPS_OUT=%TEMP%\magpie_deps_probe.txt"
"%PYTHON%" "%ROOT%\launcher\check_deps.py" > "%DEPS_OUT%" 2>nul
set "DEPS_RESULT="
if exist "%DEPS_OUT%" set /p "DEPS_RESULT="<"%DEPS_OUT%"
del /q "%DEPS_OUT%" >nul 2>&1
if not "!DEPS_RESULT!"=="OK" exit /b 0
REM Use the runner: embeddable Python ignores PYTHONPATH, so a plain
REM "import magpie" would fail there.
"%PYTHON%" "%RUNNER%" magpie.gallery --help >nul 2>&1
if errorlevel 1 (set "DEPS_OK=0") else (set "DEPS_OK=1")
exit /b 0

REM ==========================================================================
REM  :find_system_python
REM  Find a Python 3.10+ on the system and build a dedicated venv for it.
REM
REM  Why a venv instead of installing into the system Python?
REM  Because that is the user's environment and should not be polluted
REM  by our dependencies. Everything lives under
REM  %LOCALAPPDATA%\MagpieRuntime\venv, and deleting that directory
REM  restores the machine to its original state.
REM ==========================================================================
:find_system_python
set "BASE_PY="

if defined MAGPIE_PYTHON (
    call :probe_python "%MAGPIE_PYTHON%"
    if "!PY_OK!"=="1" set "BASE_PY=%MAGPIE_PYTHON%"
)

if not defined BASE_PY (
    for /f "tokens=*" %%P in ('py -3.12 -c "import sys;print(sys.executable)" 2^>nul') do (
        if not defined BASE_PY (
            call :probe_python "%%P"
            if "!PY_OK!"=="1" set "BASE_PY=%%P"
        )
    )
)
if not defined BASE_PY (
    for /f "tokens=*" %%P in ('py -3 -c "import sys;print(sys.executable)" 2^>nul') do (
        if not defined BASE_PY (
            call :probe_python "%%P"
            if "!PY_OK!"=="1" set "BASE_PY=%%P"
        )
    )
)
if not defined BASE_PY (
    for /f "tokens=*" %%P in ('python -c "import sys;print(sys.executable)" 2^>nul') do (
        if not defined BASE_PY (
            call :probe_python "%%P"
            if "!PY_OK!"=="1" set "BASE_PY=%%P"
        )
    )
)
if not defined BASE_PY (
    for /f "tokens=*" %%P in ('where python 2^>nul') do (
        if not defined BASE_PY (
            call :probe_python "%%P"
            if "!PY_OK!"=="1" set "BASE_PY=%%P"
        )
    )
)

if not defined BASE_PY (
    call :say bootstrap.no_python
    exit /b 0
)
call :say bootstrap.ok_system_python "%BASE_PY%"

REM Diagnose mode only reports - it must not create a venv.
if "%DIAGNOSE_ONLY%"=="1" (
    set "PYTHON=%BASE_PY%"
    exit /b 0
)

REM - build the dedicated venv -
if exist "%VENV_DIR%" rmdir /s /q "%VENV_DIR%" >nul 2>&1
call :say bootstrap.creating_venv
"%BASE_PY%" -m venv "%VENV_DIR%" >nul 2>&1
if not exist "%VENV_PY%" (
    call :say bootstrap.venv_failed
    set "PYTHON=%BASE_PY%"
    exit /b 0
)
call :probe_python "%VENV_PY%"
if not "!PY_OK!"=="1" (
    call :say bootstrap.venv_unusable
    set "PYTHON=%BASE_PY%"
    exit /b 0
)
set "PYTHON=%VENV_PY%"
call :say bootstrap.ok_venv "%VENV_PY%"
exit /b 0

REM ==========================================================================
REM  :download <url> <target>
REM  Fetch a URL to a file, honouring the system proxy.
REM
REM  Invoke-WebRequest picks up the Windows proxy settings on its own,
REM  but only when the URL is https AND the machine can reach the
REM  proxy - so the direct attempt is retried with an explicit proxy
REM  before giving up.
REM ==========================================================================
:download
set "DL_URL=%~1"
set "DL_TARGET=%~2"
"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -Command ^
    "$ErrorActionPreference='Stop'; try { Invoke-WebRequest -Uri '%DL_URL%' -OutFile '%DL_TARGET%' -UseBasicParsing -TimeoutSec 300; exit 0 } catch { exit 1 }"
if not errorlevel 1 exit /b 0
REM Second attempt: explicit proxy taken from the registry.
"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -Command ^
    "$ErrorActionPreference='Stop'; try { $p=(Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction SilentlyContinue).ProxyServer; if ($p) { Invoke-WebRequest -Uri '%DL_URL%' -OutFile '%DL_TARGET%' -UseBasicParsing -TimeoutSec 300 -Proxy ('http://'+$p); exit 0 } } catch { exit 1 }; exit 1"
if not errorlevel 1 exit /b 0
REM Last resort: curl (present on Windows 10 1803 and later).
curl -sSL --max-time 300 -o "%DL_TARGET%" "%DL_URL%" >nul 2>&1
if exist "%DL_TARGET%" exit /b 0
exit /b 1

REM ==========================================================================
REM  :install_embeddable
REM  Download, unzip, patch _pth, bootstrap pip
REM ==========================================================================
:install_embeddable
call :say bootstrap.dl_start
if not exist "%RUNTIME_DIR%" mkdir "%RUNTIME_DIR%" >nul 2>&1
set "EMBED_ZIP=%RUNTIME_DIR%\python-3.12.8-embed-amd64.zip"

if not exist "%EMBED_ZIP%" (
    call :download "%EMBED_ZIP_URL%" "%EMBED_ZIP%"
    if not exist "%EMBED_ZIP%" (
        call :say bootstrap.dl_fail
        call :try_winget
        exit /b 0
    )
)

call :say bootstrap.unzip
if exist "%EMBED_DIR%" rmdir /s /q "%EMBED_DIR%" >nul 2>&1
"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -Command ^
    "try { Expand-Archive -Path '%EMBED_ZIP%' -DestinationPath '%EMBED_DIR%' -Force } catch { exit 1 }"
if not exist "%EMBED_PY%" (
    call :say bootstrap.unzip_fail
    call :try_winget
    exit /b 0
)

REM - patch _pth -
REM The embeddable _pth pins sys.path to two entries and does not run
REM site.main() by default - so site-packages is not on sys.path at all
REM and packages installed by pip cannot be imported.
REM Here "import site" is uncommented and site-packages is added.
REM
REM Note: the project root CANNOT be added through PYTHONPATH or cwd -
REM the _pth file takes over sys.path completely and ignores both.
REM The project root is injected at runtime by launcher\magpie_runner.py.
call :say bootstrap.path_cfg
"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -Command ^
    "$p = Join-Path '%EMBED_DIR%' 'python312._pth'; $lines = @('python312.zip','.','import site','Lib\site-packages'); Set-Content -Path $p -Value ($lines -join [Environment]::NewLine) -Encoding ASCII"

REM - bootstrap pip -
call :say bootstrap.pip_boot
set "GETPIP=%RUNTIME_DIR%\get-pip.py"
if not exist "%GETPIP%" (
    call :download "%GETPIP_URL%" "%GETPIP%"
)
if not exist "%GETPIP%" (
    call :try_winget
    exit /b 0
)
"%EMBED_PY%" "%GETPIP%" --no-warn-script-location -q >nul 2>&1
"%EMBED_PY%" -m pip --version >nul 2>&1
if errorlevel 1 (
    call :say bootstrap.pip_fail
    call :try_winget
    exit /b 0
)

call :probe_python "%EMBED_PY%"
if "!PY_OK!"=="1" (
    set "PYTHON=%EMBED_PY%"
    call :say bootstrap.ok_embed "%EMBED_PY%"
)
exit /b 0

REM ==========================================================================
REM  :try_winget  - last resort when the embeddable route fails
REM ==========================================================================
:try_winget
where winget >nul 2>&1
if errorlevel 1 (
    call :say bootstrap.winget_none
    call :say bootstrap.manual_py
    call :say bootstrap.manual_path
    exit /b 0
)
call :say bootstrap.winget_run
winget install --id Python.Python.3.12 -e --accept-source-agreements --accept-package-agreements --silent >nul 2>&1
if errorlevel 1 (
    call :say bootstrap.winget_fail
    call :say bootstrap.winget_url
    exit /b 0
)
for /f "tokens=*" %%P in ('python -c "import sys;print(sys.executable)" 2^>nul') do (
    call :probe_python "%%P"
    if "!PY_OK!"=="1" set "BASE_PY=%%P"
)
if not defined BASE_PY (
    call :say bootstrap.winget_restart
    exit /b 0
)
"%BASE_PY%" -m venv "%VENV_DIR%" >nul 2>&1
if exist "%VENV_PY%" (set "PYTHON=%VENV_PY%") else (set "PYTHON=%BASE_PY%")
exit /b 0

REM ==========================================================================
REM  :ensure_dependencies
REM  Present -> skip. Missing -> pip install.
REM ==========================================================================
:ensure_dependencies
set "DEPS_OK=0"
REM --force means "reinstall", so run pip even when everything is present.
if not "%FORCE%"=="1" (
    call :probe_deps
    if "!DEPS_OK!"=="1" (
        call :say bootstrap.deps_ready
        exit /b 0
    )
)

call :say bootstrap.deps_missing

REM - pick an index that actually connects -
REM Trying mirrors blindly wastes time: an unreachable source burns
REM pip's full retry timeout (40s+). Probe with curl first, then start pip.
call :pick_index

REM --only-binary=:all: first - everything comes from a prebuilt wheel,
REM so no compiler is needed and it is much faster.
call :pip_install "!INDEX_URL!" 1
if "!PIP_RC!"=="0" goto :deps_verify

REM Some packages have no wheel; retry without the restriction (slower
REM because it builds from source, but it works).
call :say bootstrap.source_build
call :pip_install "!INDEX_URL!" 0

:deps_verify
call :probe_deps
if "!DEPS_OK!"=="1" (
    call :say bootstrap.deps_done
    exit /b 0
)
call :say bootstrap.deps_failed
call :say bootstrap.deps_manual "%PYTHON%" "%ROOT%\requirements.txt"
exit /b 0

REM ==========================================================================
REM  :pick_index - choose a PyPI index that responds
REM
REM  Order: environment variable, then the Tsinghua mirror, then pypi.org.
REM  The probe uses curl with a 6 second timeout so an unreachable source
REM  is skipped quickly instead of stalling pip.
REM ==========================================================================
:pick_index
set "INDEX_URL=https://pypi.org/simple"
if defined MAGPIE_PIP_INDEX (
    set "INDEX_URL=%MAGPIE_PIP_INDEX%"
    call :say bootstrap.custom_index "%INDEX_URL%"
    exit /b 0
)
call :probe_index "https://pypi.tuna.tsinghua.edu.cn/simple"
if "!INDEX_OK!"=="1" (
    set "INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple"
    call :say bootstrap.mirror
    exit /b 0
)
call :probe_index "https://pypi.org/simple"
if "!INDEX_OK!"=="1" (
    set "INDEX_URL=https://pypi.org/simple"
    call :say bootstrap.pypi
    exit /b 0
)
call :say bootstrap.index_failed
exit /b 0

REM ==========================================================================
REM  :probe_index <url> - sets INDEX_OK=1/0
REM ==========================================================================
:probe_index
set "INDEX_OK=0"
curl -s -o nul --max-time 6 -w "%%{http_code}" "%~1/pillow/" 2>nul | findstr /r "200" >nul 2>&1
if not errorlevel 1 set "INDEX_OK=1"
exit /b 0

REM ==========================================================================
REM  :pip_install <index-url> <only-binary: 1|0>
REM ==========================================================================
:pip_install
set "PIP_RC=1"
if "%~2"=="1" (
    "%PYTHON%" -m pip install --disable-pip-version-check --no-input --only-binary=:all: -i "%~1" -r "%ROOT%\requirements.txt" >nul 2>&1
) else (
    "%PYTHON%" -m pip install --disable-pip-version-check --no-input -i "%~1" -r "%ROOT%\requirements.txt" >nul 2>&1
)
if errorlevel 1 exit /b 0
REM Older requirements.txt files may not list mcp - install it too.
if "%~2"=="1" (
    "%PYTHON%" -m pip install --disable-pip-version-check --no-input --only-binary=:all: -i "%~1" "mcp>=1.0" >nul 2>&1
) else (
    "%PYTHON%" -m pip install --disable-pip-version-check --no-input -i "%~1" "mcp>=1.0" >nul 2>&1
)
set "PIP_RC=0"
exit /b 0

REM ==========================================================================
REM  :ensure_library - create the library dir, init the empty db, check
REM  that it is writable
REM ==========================================================================
:ensure_library
set "LIB_OK=0"
if not exist "%LIB_DIR%" mkdir "%LIB_DIR%" >nul 2>&1
if not exist "%LIB_DIR%\images" mkdir "%LIB_DIR%\images" >nul 2>&1

REM Writability check (same call as scripts/run-gallery.sh makes).
"%PYTHON%" "%RUNNER%" magpie.library_access "%LIB_DIR%" >nul 2>&1
if errorlevel 1 (
    call :say bootstrap.lib_bad "%LIB_DIR%"
    exit /b 0
)

if not exist "%LIB_DIR%\library.db" (
    call :say bootstrap.lib_init
    "%PYTHON%" "%RUNNER%" magpie.cli init "%LIB_DIR%" >nul 2>&1
)
if exist "%LIB_DIR%\library.db" (
    set "LIB_OK=1"
    call :say bootstrap.lib_ok "%LIB_DIR%"
) else (
    call :say bootstrap.lib_init_fail "%LIB_DIR%"
)
exit /b 0
