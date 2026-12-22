@echo off
chcp 65001 >nul
title Vault
where node >nul 2>nul || goto node
where cargo >nul 2>nul || goto rust
node "%~dp0start.mjs" %1
pause
exit /b

:node
echo.
echo   Es fehlt Node.js. Bitte von https://nodejs.org installieren und Start.cmd noch einmal öffnen.
echo.
pause
exit /b

:rust
echo.
echo   Es fehlt Rust. Bitte von https://rustup.rs installieren und Start.cmd noch einmal öffnen.
echo   Fragt das Programm nach den "Visual Studio C++ Build Tools", diese ebenfalls installieren.
echo.
pause
