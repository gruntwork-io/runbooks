@echo off
:: Template for the `runbooks` command that Runbooks installs as
:: %LOCALAPPDATA%\Runbooks\bin\runbooks.cmd on Windows. renderWindowsLauncher
:: in packages/app-main/src/system/cliInstall.ts fills in each {{name}}, drops every line
:: that starts with ::, so these notes never reach the installed file, and
:: writes it with the CRLF line endings cmd.exe needs. Keep this file LF (see
:: .gitattributes).
::
:: Like the macOS/Linux launcher, it returns at once: a batch file would
:: otherwise wait for the app to quit, even though it is a GUI program.
::
:: {{marker}} is LAUNCHER_MARKER, which marks the file as written by Runbooks.
rem {{marker}}
:: Keeps ELECTRON_NO_ATTACH_CONSOLE, set below, out of the caller's shell, and
:: a ! in an argument as it is where the caller has delayed expansion on.
setlocal DisableDelayedExpansion
:: `mcp`, `test` and `validate`, as the first word and exactly as written, run
:: the program that ships in the app, here in the console.
if "%~1"=="mcp" goto program
if "%~1"=="test" goto program
if "%~1"=="validate" goto program
:: {{verboseFlag}} anywhere in the arguments runs the app in the foreground
:: instead, attached to the console (see VERBOSE_FLAG in cliInstall.ts).
:: It is looked for with `shift`, which leaves %* as it was. A
:: `for %%a in (%*)` loop would treat the `?` in a go-getter `?ref=` as a
:: wildcard and expand it against the working directory.
:scan
if "%~1"=="" goto detach
if /i "%~1"=="{{verboseFlag}}" goto verbose
shift
goto scan
:: {{exe}} is the app's executable, escaped for cmd.exe by
:: renderWindowsLauncher.
::
:: cmd.exe reads this file line by line as it runs, and an update may replace it
:: while the app or the program runs, so the exit is on the line that starts it.
:: `call set` reads the result once it has ended, and `exit /b` needs the number:
:: alone it gives back 0. A quote left open in the arguments takes in the rest of
:: the line, and then the next one exits.
:verbose
"{{exe}}" %* & call set "runbooks_code=%%ERRORLEVEL%%" & setlocal EnableDelayedExpansion & exit /b !runbooks_code!
exit /b %ERRORLEVEL%
:: {{program}} is that program, escaped as {{exe}} is. Every path stays in quotes
:: and outside any ( ) block, for folders such as `Program Files (x86)` or `R&D`.
:program
if exist "{{program}}" goto run
>&2 echo runbooks: Runbooks was not found at "{{program}}". If you moved or reinstalled it, open Runbooks and install the 'runbooks' command again.
exit /b 127
:run
"{{program}}" %* & call set "runbooks_code=%%ERRORLEVEL%%" & setlocal EnableDelayedExpansion & exit /b !runbooks_code!
exit /b %ERRORLEVEL%
:: `start` keeps the caller's working directory and environment.
:: ELECTRON_NO_ATTACH_CONSOLE stops Electron from attaching to the caller's
:: console and printing the app's logs there.
:detach
set "ELECTRON_NO_ATTACH_CONSOLE=1"
start "" "{{exe}}" %*
