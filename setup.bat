@echo off
title Crystal Park setup
cd /d "%~dp0"
where node >nul 2>nul || (echo. & echo Node.js is not installed. Please install the LTS version from https://nodejs.org then double-click setup.bat again. & echo. & start https://nodejs.org & pause & exit /b)
node scripts\setup.mjs
echo.
pause
