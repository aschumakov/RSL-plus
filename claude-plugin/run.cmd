@echo off
rem Starts a script of this plugin: run.cmd <script.js> [arguments].
rem Runtime: RSL_PLUS_NODE, else node from PATH, else VS Code itself
rem (Code.exe with ELECTRON_RUN_AS_NODE=1 - the same runtime VS Code uses
rem for this server). Messages are ASCII: the console code page is unknown.
setlocal
set "RT=%RSL_PLUS_NODE%"
if defined RT goto run
for %%N in (node.exe) do set "RT=%%~$PATH:N"
if defined RT goto run
if exist "%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe" set "RT=%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe"
if not defined RT if exist "%ProgramFiles%\Microsoft VS Code\Code.exe" set "RT=%ProgramFiles%\Microsoft VS Code\Code.exe"
if not defined RT (
  echo rsl-plus: no runtime found. Set RSL_PLUS_NODE to node.exe 1>&2
  exit /b 1
)
set "ELECTRON_RUN_AS_NODE=1"
:run
"%RT%" "%~dp0%~1" %2 %3 %4 %5 %6 %7 %8 %9
