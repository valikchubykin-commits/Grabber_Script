@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0pack.ps1"
if errorlevel 1 (
  echo Archive was not created.
  pause
  goto end
)
echo On the other computer, unpack it and start run-admin.bat
:end
