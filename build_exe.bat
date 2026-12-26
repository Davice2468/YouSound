@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title YouSound - Windows EXE Builder

echo ========================================
echo   YouSound - Windows EXE Builder
echo ========================================
echo.

rem Reuse the existing virtual environment, otherwise try installed Python versions.
if exist ".venv\Scripts\python.exe" goto :python_ready
where py >nul 2>&1
if errorlevel 1 goto :try_python
py -3.14 -m venv ".venv" >nul 2>&1
if exist ".venv\Scripts\python.exe" goto :python_ready
py -3.12 -m venv ".venv" >nul 2>&1
if exist ".venv\Scripts\python.exe" goto :python_ready
py -3.13 -m venv ".venv" >nul 2>&1
if exist ".venv\Scripts\python.exe" goto :python_ready
py -3.11 -m venv ".venv" >nul 2>&1
if exist ".venv\Scripts\python.exe" goto :python_ready
py -3 -m venv ".venv" >nul 2>&1
if exist ".venv\Scripts\python.exe" goto :python_ready

:try_python
where python >nul 2>&1
if errorlevel 1 goto :no_python
python -m venv ".venv"
if not exist ".venv\Scripts\python.exe" goto :no_python

:python_ready
rem Explicit interpreter prevents pip and PyInstaller using different Pythons.
if not exist "build" mkdir "build"
".venv\Scripts\python.exe" -m pip --log "build\pip-install.log" install --disable-pip-version-check -r requirements.txt
if errorlevel 1 goto :pip_failed
".venv\Scripts\python.exe" build_windows.py %*
if errorlevel 1 goto :build_failed

echo.
echo Fertig! Beide EXE-Dateien befinden sich im dist-Ordner.
echo.
pause
exit /b 0

:no_python
echo FEHLER: Kein funktionsfaehiges Python gefunden. Installiere Python 3.14 x64 von python.org.
goto :failed
:pip_failed
echo FEHLER: Paketinstallation fehlgeschlagen. Diagnose: build\pip-install.log
echo Pruefe deine Internetverbindung und Python-Version.
goto :failed
:build_failed
echo FEHLER: Build fehlgeschlagen. Diagnose: build\build.log
goto :failed
:failed
echo.
pause
exit /b 1
