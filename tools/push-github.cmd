@echo off
chcp 65001 >nul
setlocal EnableExtensions

REM Push this project to GitHub.
REM   tools\push-github.cmd https://github.com/USER/REPO.git
REM Creates (or updates) the "origin" remote and pushes the current branch.
REM On the first push Git Credential Manager asks you to sign in to GitHub
REM once, in the browser; after that it remembers the account.

if "%~1"=="" (
  echo Usage: tools\push-github.cmd https://github.com/USER/REPO.git
  echo.
  echo The repository must already exist and be empty - do not create it with
  echo a README, or the first push will be rejected as non-fast-forward.
  exit /b 1
)

cd /d "%~dp0.."

git rev-parse --is-inside-work-tree >nul 2>nul
if errorlevel 1 (
  echo [!] This folder is not a git repository.
  exit /b 1
)

where git >nul 2>nul
if errorlevel 1 (
  echo [!] git is not in PATH.
  exit /b 1
)

git remote get-url origin >nul 2>nul
if errorlevel 1 (
  echo Adding remote origin = %~1
  git remote add origin "%~1"
) else (
  echo Updating remote origin = %~1
  git remote set-url origin "%~1"
)

for /f "delims=" %%B in ('git rev-parse --abbrev-ref HEAD') do set "BRANCH=%%B"
if "%BRANCH%"=="" set "BRANCH=main"

echo.
echo Pushing branch %BRANCH% ...
echo If a browser window opens, sign in to GitHub - this happens only once.
echo.
git push -u origin %BRANCH%
if errorlevel 1 (
  echo.
  echo [!] Push failed. Common causes:
  echo     - the repository is not empty (was created with a README)
  echo     - wrong URL or no access to it
  echo     - sign-in window was closed
) else (
  echo.
  echo Done. Future updates: tools\push-github.cmd %~1
)
pause
exit /b 0
