@echo off
chcp 65001 >nul
title Hack Seller
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  O Node.js nao esta instalado.
  echo  Baixe a versao LTS em https://nodejs.org , instale e abra este arquivo de novo.
  echo.
  start https://nodejs.org
  pause
  exit /b
)
rem se o Hack Seller ja estiver aberto, fecha o antigo
for /f "tokens=5" %%a in ('netstat -ano ^| findstr /r /c:"127.0.0.1:3300 .*LISTENING"') do taskkill /PID %%a /F >nul 2>&1
timeout /t 1 /nobreak >nul
start "" cmd /c "timeout /t 2 /nobreak >nul & start "" http://localhost:3300"
node server.js
pause
