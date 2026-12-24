@echo off
title TuWenQuZi - local OCR service
cd /d "%~dp0"
if not exist "%~dp0server.ps1" (
  echo server.ps1 not found. Please keep this file next to the folder.
  pause
  exit /b 1
)
echo Starting local service ...
echo If the browser does not open, visit: http://127.0.0.1:8737/index.html
echo Keep this window open; closing it stops the service.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0server.ps1"
echo.
echo Service stopped.
pause
