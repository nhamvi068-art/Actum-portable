@echo off
REM ==========================================================================
REM  Magpie launcher - project root entry point.
REM
REM  The real logic lives in launcher\start.bat (see launcher\bootstrap.cmd
REM  for why a batch file must stay pure ASCII). This thin wrapper only
REM  forwards the arguments, so that a double-clickable file sits right
REM  in the project root.
REM ==========================================================================

call "%~dp0launcher\start.bat" %*
exit /b %ERRORLEVEL%
