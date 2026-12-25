@echo off
setlocal DisableDelayedExpansion
if not defined NODE_USE_ENV_PROXY set "NODE_USE_ENV_PROXY=1"
if not defined NO_PROXY set "NO_PROXY=127.0.0.1,localhost,::1"
set "logDir=%LOCALAPPDATA%\codescope"
set "log=%logDir%\launch.log"
if not exist "%logDir%" mkdir "%logDir%"
where node >nul 2>&1 || goto missingNode
if not exist "%~dp0packages\shared\dist\index.js" goto build
if not exist "%~dp0packages\server\dist\index.js" goto build
if not exist "%~dp0packages\web\dist\index.html" goto build
if not exist "%~dp0packages\cli\dist\index.js" goto build
goto launch

:build
pushd "%~dp0" || goto buildFailed
call pnpm build 2>>"%log%"
set "result=%errorlevel%"
popd
if not "%result%"=="0" goto buildFailed

:launch
node "%~dp0packages\cli\dist\index.js" %* 2>>"%log%"
set "result=%errorlevel%"
if not "%result%"=="0" goto launchFailed
goto exit

:missingNode
>>"%log%" echo [%date% %time%] Node.js 24 is required. node was not found on PATH.
set "result=1"
goto launchFailed

:buildFailed
>>"%log%" echo [%date% %time%] Build failed. Run pnpm install and pnpm build.
set "result=1"

:launchFailed
>&2 echo CodeScope could not start. See "%log%".

:exit
if defined CODESCOPE_VBS_RESULT if exist "%CODESCOPE_VBS_RESULT%" >"%CODESCOPE_VBS_RESULT%\exit.txt" echo %result%
exit /b %result%
