@echo off
setlocal EnableExtensions
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
    py -3.14 -m venv .venv >nul 2>&1
    if errorlevel 1 py -3.12 -m venv .venv >nul 2>&1
    if errorlevel 1 py -3 -m venv .venv
    if errorlevel 1 goto :failed
)
fc /b requirements.txt ".venv\installed-requirements.txt" >nul 2>&1
if errorlevel 1 (
    ".venv\Scripts\python.exe" -m pip install --disable-pip-version-check -r requirements.txt
    if errorlevel 1 goto :failed
    copy /y requirements.txt ".venv\installed-requirements.txt" >nul
    if errorlevel 1 goto :failed
)
start "" ".venv\Scripts\pythonw.exe" "%~dp0main.pyw" %*
if errorlevel 1 goto :failed
exit /b 0
:failed
echo YouSound konnte nicht gestartet werden. Fehlermeldung oben beachten.
pause
exit /b 1
