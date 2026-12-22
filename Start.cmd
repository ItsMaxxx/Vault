@echo off
chcp 65001 >nul
title Vault
where node >nul 2>nul || goto node
where cargo >nul 2>nul || goto rust
rem Steht im Namen des Ordners ein Und-Zeichen, käme als Parameter nur der Anfang an. start.mjs liest deshalb die ganze Zeile.
rem Am Ende überall exit ohne /b, sonst führt Windows den Rest des Namens als Befehl aus.
cd /d "%~dp0"
rem Aus einem offenen Fenster gestartet, steht der Ordner nicht in der Zeile, sondern nur im Parameter.
set "VAULT_ARG=%~1"
setlocal EnableDelayedExpansion
set "VAULT_LINE=!cmdcmdline!"
node start.mjs
pause
exit

:node
echo.
echo   Es fehlt Node.js. Bitte von https://nodejs.org installieren und Start.cmd noch einmal öffnen.
echo.
pause
exit

:rust
echo.
echo   Es fehlt Rust. Bitte von https://rustup.rs installieren und Start.cmd noch einmal öffnen.
echo   Fragt das Programm nach den "Visual Studio C++ Build Tools", diese ebenfalls installieren.
echo.
pause
exit
