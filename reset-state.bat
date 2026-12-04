@echo off
rem Deletes all local data: accounts, emails, games, players, sessions, lobbies and website logins.
setlocal
cd /d "%~dp0"

echo This deletes every account, game, player and session in your local services.
choice /m "Continue"
if errorlevel 2 exit /b 0

echo Stopping services on ports 3000, 4000, 5000 and 6100...
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 3000,4000,5000,6100 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }"
timeout /t 1 /nobreak >nul

del /q data.db data.db-shm data.db-wal 2>nul
del /q account-service\accounts.db account-service\accounts.db-shm account-service\accounts.db-wal 2>nul
del /q account-service\mail\*.json 2>nul
del /q game-registration-service\registration.db game-registration-service\registration.db-shm game-registration-service\registration.db-wal 2>nul
del /q game-manager-service\manager.db game-manager-service\manager.db-shm game-manager-service\manager.db-wal 2>nul
endlocal
