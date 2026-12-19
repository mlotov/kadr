@echo off
rem Автоматическая настройка Cloudflare и GitHub для Screen Share.
rem Двойной клик по этому файлу запускает scripts\setup-cloudflare.mjs.
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Не найден Node.js. Установите Node.js 22 или новее: https://nodejs.org/
  echo.
  pause
  exit /b 1
)
node scripts\setup-cloudflare.mjs %*
set "SS_EXIT=%ERRORLEVEL%"
if not "%SS_EXIT%"=="0" (
  echo.
  echo Настройка завершилась с кодом %SS_EXIT%. Смотрите сообщение выше.
  pause
)
exit /b %SS_EXIT%
