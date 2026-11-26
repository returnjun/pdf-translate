@echo off
setlocal
cd /d "%~dp0"
set "PYTHONUTF8=1"
if exist ".web-runtime\Scripts\python.exe" (
    ".web-runtime\Scripts\python.exe" server\server.py %*
) else (
    python server\server.py %*
)
if errorlevel 1 pause
