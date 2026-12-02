@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul 2>nul
title My Workspace
color 0B

rem Always start from the folder containing this script
set "APP_DIR=%~dp0"
cd /d "%APP_DIR%"
if errorlevel 1 goto :fail_cd

echo ============================================
echo   My Workspace v2.5.0
echo ============================================
echo.

rem ---- precheck: Node.js ----
where node >nul 2>nul
if errorlevel 1 (
    call :show_error "Node.js not found. Cannot start the service."
    echo Install Node.js first: https://nodejs.org/
    goto :fail
)

rem ---- precheck: entry file ----
if not exist "server\index.js" (
    call :show_error "server\index.js is missing. Installation is incomplete."
    echo Re-extract the full package, or check the current folder.
    goto :fail
)

if not exist "data" mkdir data
if errorlevel 1 (
    call :show_error "Cannot create the data folder. Check write permission."
    goto :fail
)

rem ---- dependencies ----
if not exist "node_modules" (
    echo [INFO] Installing dependencies, please wait...
    call npm install --production --no-audit --no-fund 2>&1
    if errorlevel 1 (
        call :show_error "Dependency installation failed. Check Node.js/npm and network."
        goto :fail
    )
    echo [INFO] Dependencies installed.
)

echo.
echo [INFO] Starting service...
echo [INFO] Open http://localhost:3000 in your browser
echo [INFO] Press Ctrl+C to stop
echo.
node server\index.js
set "EXITCODE=!ERRORLEVEL!"
if not "!EXITCODE!"=="0" (
    call :show_error "Service exited with code !EXITCODE!. Check port 3000 or data folder permissions."
)

echo.
echo [INFO] Service stopped. The window stays open so you can read the messages above.
pause
exit /b !EXITCODE!

:show_error
echo.
echo ============================================
echo   [ERROR] %~1
echo ============================================
echo.
goto :eof

:fail_cd
echo [ERROR] Cannot enter script folder: %APP_DIR%
goto :fail

:fail
echo.
echo ============================================
echo   Startup failed. Window stays open. Fix the issue above and retry.
echo ============================================
echo.
pause
exit /b 1
