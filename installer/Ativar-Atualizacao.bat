@echo off
title Convenus - ativar atualizacao automatica
rem Roda uma vez nas maquinas que ja tem o Convenus. Nao reinstala nada.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Ativar-Atualizacao.ps1"
echo.
pause
