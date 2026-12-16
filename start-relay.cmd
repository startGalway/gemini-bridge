@echo off
chcp 65001 >nul
node "%~dp0relay\server.mjs" %*
