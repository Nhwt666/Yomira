@echo off
setlocal
where node >nul 2>nul
if errorlevel 1 (
  echo Can Node.js ^>= 20 de chay ComicLens installer. Tai tai: https://nodejs.org
  exit /b 1
)
node "%~dp0cli\comiclens.mjs" install %*
exit /b %errorlevel%
