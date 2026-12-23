@echo off
cd /d "%~dp0"
set "NODE=%~dp0node\node.exe"
if not exist "%NODE%" set "NODE=%~dp0..\bros-mtt-pack\node\node.exe"
if not exist "%NODE%" set "NODE=node"
"%NODE%" -v >nul 2>&1
if errorlevel 1 (
  echo Node.js was not found next to the app and is not installed.
  echo Keep the node folder inside this archive, or install Node.js.
  pause
  goto end
)
set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" set "EDGE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" set "EDGE=%LocalAppData%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" (
  echo Microsoft Edge was not found.
  pause
  goto end
)
set "PROFILE=%~dp0output\room-window"
if not exist "%PROFILE%" mkdir "%PROFILE%"
netstat -ano | find ":8741" | find "LISTENING" >nul
if not errorlevel 1 goto window
start "table parser" "%NODE%" server-runner.js
set /a TRIES=0
:wait
timeout /t 1 /nobreak >nul
netstat -ano | find ":8741" | find "LISTENING" >nul
if not errorlevel 1 goto window
set /a TRIES+=1
if %TRIES% lss 15 goto wait
echo The app did not start. Read the table parser window.
pause
goto end
:window
powershell -NoProfile -Command "if (Get-CimInstance Win32_Process -Filter \"Name = 'msedge.exe'\" | Where-Object { $_.CommandLine -like '*room-window*' }) { exit 0 } else { exit 1 }"
if not errorlevel 1 goto end
start "" "%EDGE%" --app=http://127.0.0.1:8741/ --user-data-dir="%PROFILE%" --no-first-run --no-default-browser-check --disable-extensions --disable-sync
:end
