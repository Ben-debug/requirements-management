@echo off
chcp 65001 >nul 2>nul
title My Workspace v2.8.2 to v2.8.2 Upgrade
color 0B
echo.
echo ================================================
echo   My Workspace
echo   Upgrade Tool  --  v2.8.2
echo   Incremental: requires v2.8.1 installed
echo ================================================
echo.
echo  What's new:
echo    1. Requirement tags, grouped parameters with search, in-app upgrade.
echo       with full names kept in hover titles.
echo    2. Read-only upgrade package check, one-click upgrade with auto restart.
echo       cross-volume trash moves, and buffer-based Excel exports.
echo    3. Unified chart axes, read-only table page without top fold.
echo       Template download and single-order assessment generation.
echo.
echo  [NOTE] No SQL migration. No database schema change.
echo  [NOTE] Please BACKUP the "data" folder before upgrading.
echo  Chinese manual: UPGRADE_v2.8.2_TMP-to-v2.8.2.md
echo.
set /p CONFIRM="Continue upgrade? (Y/N): "
if /i not "%CONFIRM%"=="Y" exit /b 0
echo.
rem ---- locate install directory ----
rem Usage 1: upgrade.bat "C:\path\to\app"
rem Usage 2: extract this package into the app folder and double-click
set "D=%~dp0"
if "%D:~-1%"=="\" set "D=%D:~0,-1%"
if not "%1"=="" set "D=%1"
rem Guard uses files NOT shipped in this package.
rem Do not require data\config.json: a custom data_dir may move it elsewhere.
if not exist "%D%\public\js\app.js" goto :not_install
if not exist "%D%\server\routes\orders.js" goto :not_install
goto :dir_ok

:not_install
echo [ERROR] "%D%" is not a valid install directory.
echo The path in quotes above is where the script tried to upgrade.
echo If you extracted the ZIP to a temp folder, run: upgrade.bat "C:\path\to\app"
echo The path must point to the folder containing start.bat, server\ and public\.
pause
exit /b 1

:dir_ok
set "BK=%D%\backup-%date:~0,4%%date:~5,2%%date:~8,2%"
for %%M in (public public\css public\js public\js\pages scripts server server\routes server\middleware) do mkdir "%BK%\%%M" 2>nul

:rem ---- 1/3 backup existing files ----
echo [1/3] Backing up old files to %BK% ...
if exist "%D%\CHANGELOG.md" copy "%D%\CHANGELOG.md" "%BK%\.\" >nul 2>&1
if exist "%D%\server\schema.js" copy "%D%\server\schema.js" "%BK%\server\" >nul 2>&1
if exist "%D%\server\index.js" copy "%D%\server\index.js" "%BK%\server\" >nul 2>&1
if exist "%D%\server\apply-upgrade.js" copy "%D%\server\apply-upgrade.js" "%BK%\server\" >nul 2>&1
if exist "%D%\server\routes\upgrade.js" copy "%D%\server\routes\upgrade.js" "%BK%\server\routes\" >nul 2>&1
if exist "%D%\server\routes\config-routes.js" copy "%D%\server\routes\config-routes.js" "%BK%\server\routes\" >nul 2>&1
if exist "%D%\server\routes\assessment.js" copy "%D%\server\routes\assessment.js" "%BK%\server\routes\" >nul 2>&1
if exist "%D%\public\js\pages\config.js" copy "%D%\public\js\pages\config.js" "%BK%\public\js\pages\" >nul 2>&1
if exist "%D%\package.json" copy "%D%\package.json" "%BK%\.\" >nul 2>&1
if exist "%D%\start.bat" copy "%D%\start.bat" "%BK%\.\" >nul 2>&1
if exist "%D%\public\css\style.css" copy "%D%\public\css\style.css" "%BK%\public\css\" >nul 2>&1
if exist "%D%\public\index.html" copy "%D%\public\index.html" "%BK%\public\" >nul 2>&1
if exist "%D%\public\js\app.js" copy "%D%\public\js\app.js" "%BK%\public\js\" >nul 2>&1
if exist "%D%\public\js\api.js" copy "%D%\public\js\api.js" "%BK%\public\js\" >nul 2>&1
if exist "%D%\public\js\components.js" copy "%D%\public\js\components.js" "%BK%\public\js\" >nul 2>&1
if exist "%D%\public\js\pages\dashboard.js" copy "%D%\public\js\pages\dashboard.js" "%BK%\public\js\pages\" >nul 2>&1
if exist "%D%\public\js\pages\meetings.js" copy "%D%\public\js\pages\meetings.js" "%BK%\public\js\pages\" >nul 2>&1
if exist "%D%\public\js\pages\orders.js" copy "%D%\public\js\pages\orders.js" "%BK%\public\js\pages\" >nul 2>&1
if exist "%D%\scripts\run-tests.js" copy "%D%\scripts\run-tests.js" "%BK%\scripts\" >nul 2>&1
if exist "%D%\server\config.js" copy "%D%\server\config.js" "%BK%\server\" >nul 2>&1
if exist "%D%\server\utils.js" copy "%D%\server\utils.js" "%BK%\server\" >nul 2>&1
if exist "%D%\server\word-generator.js" copy "%D%\server\word-generator.js" "%BK%\server\" >nul 2>&1
if exist "%D%\server\middleware\error-handler.js" copy "%D%\server\middleware\error-handler.js" "%BK%\server\middleware\" >nul 2>&1
if exist "%D%\server\middleware\upload.js" copy "%D%\server\middleware\upload.js" "%BK%\server\middleware\" >nul 2>&1
if exist "%D%\server\routes\dashboard.js" copy "%D%\server\routes\dashboard.js" "%BK%\server\routes\" >nul 2>&1
if exist "%D%\server\routes\db-inspect.js" copy "%D%\server\routes\db-inspect.js" "%BK%\server\routes\" >nul 2>&1
if exist "%D%\server\routes\files.js" copy "%D%\server\routes\files.js" "%BK%\server\routes\" >nul 2>&1
if exist "%D%\server\routes\import-export.js" copy "%D%\server\routes\import-export.js" "%BK%\server\routes\" >nul 2>&1
if exist "%D%\server\routes\ledgers.js" copy "%D%\server\routes\ledgers.js" "%BK%\server\routes\" >nul 2>&1
if exist "%D%\server\routes\meetings.js" copy "%D%\server\routes\meetings.js" "%BK%\server\routes\" >nul 2>&1
if exist "%D%\server\routes\orders.js" copy "%D%\server\routes\orders.js" "%BK%\server\routes\" >nul 2>&1
if exist "%D%\server\routes\schedules.js" copy "%D%\server\routes\schedules.js" "%BK%\server\routes\" >nul 2>&1
if exist "%D%\server\routes\specs.js" copy "%D%\server\routes\specs.js" "%BK%\server\routes\" >nul 2>&1
if exist "%D%\server\workflow-stages.js" copy "%D%\server\workflow-stages.js" "%BK%\server\" >nul 2>&1

:rem ---- 2/3 deploy new files ----
echo [2/3] Deploying new files...
for %%M in (public public\css public\js public\js\pages scripts server server\routes server\middleware) do mkdir "%D%\%%M" 2>nul
copy /Y "%~dp0CHANGELOG.md" "%D%\CHANGELOG.md" >nul
copy /Y "%~dp0server\schema.js" "%D%\server\schema.js" >nul
copy /Y "%~dp0server\index.js" "%D%\server\index.js" >nul
copy /Y "%~dp0server\apply-upgrade.js" "%D%\server\apply-upgrade.js" >nul
copy /Y "%~dp0server\routes\upgrade.js" "%D%\server\routes\upgrade.js" >nul
copy /Y "%~dp0server\routes\config-routes.js" "%D%\server\routes\config-routes.js" >nul
copy /Y "%~dp0server\routes\assessment.js" "%D%\server\routes\assessment.js" >nul
copy /Y "%~dp0public\js\pages\config.js" "%D%\public\js\pages\config.js" >nul
copy /Y "%~dp0package.json" "%D%\package.json" >nul
copy /Y "%~dp0start.bat" "%D%\start.bat" >nul
copy /Y "%~dp0public\css\style.css" "%D%\public\css\style.css" >nul
copy /Y "%~dp0public\index.html" "%D%\public\index.html" >nul
copy /Y "%~dp0public\js\app.js" "%D%\public\js\app.js" >nul
copy /Y "%~dp0public\js\api.js" "%D%\public\js\api.js" >nul
copy /Y "%~dp0public\js\components.js" "%D%\public\js\components.js" >nul
copy /Y "%~dp0public\js\pages\dashboard.js" "%D%\public\js\pages\dashboard.js" >nul
copy /Y "%~dp0public\js\pages\meetings.js" "%D%\public\js\pages\meetings.js" >nul
copy /Y "%~dp0public\js\pages\orders.js" "%D%\public\js\pages\orders.js" >nul
copy /Y "%~dp0scripts\run-tests.js" "%D%\scripts\run-tests.js" >nul
copy /Y "%~dp0server\config.js" "%D%\server\config.js" >nul
copy /Y "%~dp0server\utils.js" "%D%\server\utils.js" >nul
copy /Y "%~dp0server\word-generator.js" "%D%\server\word-generator.js" >nul
copy /Y "%~dp0server\middleware\error-handler.js" "%D%\server\middleware\error-handler.js" >nul
copy /Y "%~dp0server\middleware\upload.js" "%D%\server\middleware\upload.js" >nul
copy /Y "%~dp0server\routes\dashboard.js" "%D%\server\routes\dashboard.js" >nul
copy /Y "%~dp0server\routes\db-inspect.js" "%D%\server\routes\db-inspect.js" >nul
copy /Y "%~dp0server\routes\files.js" "%D%\server\routes\files.js" >nul
copy /Y "%~dp0server\routes\import-export.js" "%D%\server\routes\import-export.js" >nul
copy /Y "%~dp0server\routes\ledgers.js" "%D%\server\routes\ledgers.js" >nul
copy /Y "%~dp0server\routes\meetings.js" "%D%\server\routes\meetings.js" >nul
copy /Y "%~dp0server\routes\orders.js" "%D%\server\routes\orders.js" >nul
copy /Y "%~dp0server\routes\schedules.js" "%D%\server\routes\schedules.js" >nul
copy /Y "%~dp0server\routes\specs.js" "%D%\server\routes\specs.js" >nul
copy /Y "%~dp0server\workflow-stages.js" "%D%\server\workflow-stages.js" >nul

:rem ---- verify deployment, avoid false success ----
if not exist "%D%\public\js\pages\dashboard.js" goto :deploy_failed
if not exist "%D%\server\routes\dashboard.js" goto :deploy_failed
if not exist "%D%\server\workflow-stages.js" goto :deploy_failed
if not exist "%D%\server\utils.js" goto :deploy_failed
findstr /C:"page-dashboard" "%D%\public\index.html" >nul
if errorlevel 1 goto :deploy_failed
findstr /C:"2.8.2" "%D%\package.json" >nul
if errorlevel 1 goto :deploy_failed
findstr /C:"fully_scheduled" "%D%\server\workflow-stages.js" >nul
if errorlevel 1 goto :deploy_failed
findstr /C:"axis-label" "%D%\public\css\style.css" >nul
if errorlevel 1 goto :deploy_failed
goto :deploy_ok

:deploy_failed
echo [ERROR] Deployment verification failed: v2.8.2 files not found in "%D%".
echo Your real installation was not changed. Check the target path.
pause
exit /b 1

:deploy_ok

:rem ---- 3/3 done ----
echo [3/3] Done.
echo.
echo ================================================
echo   Upgrade finished successfully!
echo.
echo   Next steps:
echo     1. Restart the service with start.bat
echo     2. Open http://localhost:3000 and press Ctrl+F5
echo     3. Log in with your existing admin password
echo     4. Optional: run "npm test" (216 cases)
echo ================================================
echo   Backup folder: %BK%
pause
