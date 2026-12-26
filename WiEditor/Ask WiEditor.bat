@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on this PC. The Prompt tab needs Node 18 or newer.
  echo You can still use "Open Editor.bat" for manual editing.
  pause
  exit /b 1
)
start "WiEditor helper (keep open)" /min cmd /c "node serve.js"
timeout /t 2 /nobreak >nul
start "" "http://localhost:8787"
