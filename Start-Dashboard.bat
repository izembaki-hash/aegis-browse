@echo off
chcp 65001 >nul
cd /d "%~dp0"
start "" "http://127.0.0.1:9330"
node src/dashboard.mjs 9330
