@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js kurulu degil. nodejs.org adresinden indirip kurun, sonra bu dosyayi tekrar acin.
  pause
  exit /b
)
echo Eski sunucu varsa kapatiliyor...
for /f "tokens=5" %%a in ('netstat -aon ^| findstr :3000 ^| findstr LISTENING') do taskkill /F /PID %%a >nul 2>nul
if not exist node_modules call npm install
start "" /min cmd /c "timeout /t 4 >nul && start http://localhost:3000"
echo Site aciliyor... Bu pencereyi KAPATMAYIN.
node server.js
pause
