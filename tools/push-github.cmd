@echo off
chcp 65001 >nul
setlocal EnableExtensions

REM Push this project to GitHub.
REM   tools\push-github.cmd https://github.com/USER/REPO.git
REM
REM Creates (or updates) the "origin" remote, integrates whatever the remote
REM already has (for example a LICENSE added on the website) and pushes the
REM current branch. On the first run Git Credential Manager asks you to sign in
REM to GitHub once, in the browser; after that it remembers the account.

if "%~1"=="" (
  echo Usage: tools\push-github.cmd https://github.com/USER/REPO.git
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
echo Contacting GitHub. If a browser window opens, sign in - this happens only once.
echo.
git fetch origin
if errorlevel 1 (
  echo.
  echo [!] Could not read from %~1
  echo     - wrong URL, no access, or the sign-in window was closed
  goto :fail
)

REM The repository may already contain commits (a LICENSE added on the website,
REM for example). Our history is unrelated to them, so replay our commits on top
REM of theirs instead of forcing anything over them.
git show-ref --verify --quiet "refs/remotes/origin/%BRANCH%"
if not errorlevel 1 (
  echo Remote %BRANCH% already has commits; replaying ours on top of it.
  git rebase "origin/%BRANCH%"
  if errorlevel 1 (
    echo.
    echo [!] Rebase stopped - most likely the same file exists on both sides.
    echo     Resolve it in the editor, then run:
    echo       git rebase --continue
    echo       tools\push-github.cmd %~1
    echo     To give up and return to the previous state:
    echo       git rebase --abort
    goto :fail
  )
)

echo.
echo Pushing branch %BRANCH% ...
git push -u origin %BRANCH%
if errorlevel 1 (
  echo.
  echo [!] Push failed. Check the URL and your access to the repository.
  goto :fail
)

echo.
echo Done. Future updates: tools\push-github.cmd %~1
pause
exit /b 0

:fail
pause
exit /b 1
