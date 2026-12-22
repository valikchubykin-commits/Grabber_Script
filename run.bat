@echo off
title Bros check
cd /d "%~dp0"
set "NODE=%~dp0..\bros-mtt-pack\node\node.exe"
if not exist "%NODE%" set "NODE=node"
echo Bros check: MTT и Cash, логи с Grafana
"%NODE%" bros-check.js
pause
