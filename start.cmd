@echo off
rem Starts ScoreSphere on Windows: Postgres (Docker), the API and the web app.
rem Usage: start.cmd [--no-docker] [--skip-install] [--keep-db] [--help], or double-click it.
rem The work is done by scripts\start-local.mjs; this only makes sure Node.js can run it.

setlocal
rem UTF-8, so names and symbols print correctly.
chcp 65001 >nul 2>nul

cd /d "%~dp0" 2>nul
if errorlevel 1 goto :no_folder

where node >nul 2>nul
if errorlevel 1 goto :no_node

node scripts\start-local.mjs %*
if errorlevel 1 goto :failed
exit /b 0

:no_folder
echo [X] Could not open the ScoreSphere folder: %~dp0
goto :failed

:no_node
echo [X] Node.js is not installed, or it is not on your PATH.
echo.
echo How to fix it:
echo   - Install Node.js 24 LTS from https://nodejs.org, then open a new terminal.
echo   - Or with nvm-windows: nvm install 24, then: nvm use 24
goto :failed

:failed
echo.
rem Keeps the window open when the file was double-clicked, so the message can be read.
pause
exit /b 1
