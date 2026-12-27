@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Starting PIKA.CRM on http://localhost:3000 ...
node server/index.js
pause
