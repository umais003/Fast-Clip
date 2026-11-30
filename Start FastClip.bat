@echo off
title FastClip - local clip cutter
cd /d "%~dp0"
echo.
echo   FastClip - checking setup...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1"
if errorlevel 1 (
  pause
  exit /b 1
)
set "NODE=node"
where node >nul 2>nul
if errorlevel 1 set "NODE=%~dp0bin\node.exe"
"%NODE%" server.js --open
pause
