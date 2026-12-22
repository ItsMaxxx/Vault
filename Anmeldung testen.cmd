@echo off
chcp 65001 >nul
rem Beispielnotizen mit Anmeldung, nur auf diesem PC. Eigene Notizen und die anderen Beispielnotizen bleiben unberührt.
set "VAULT_LOGIN=1"
call "%~dp0Start.cmd"
