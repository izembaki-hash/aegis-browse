@echo off
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-browser.ps1" -Plane dev
if errorlevel 1 pause
