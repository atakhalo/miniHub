@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
set "PY_CMD=python"
where python >nul 2>nul
if errorlevel 1 set "PY_CMD=py -3"
%PY_CMD% "%~dp0generate.py" --open %*
if errorlevel 1 (
  echo.
  echo [错误] 生成失败，请查看上面的输出信息。
  pause
  exit /b 1
)
endlocal
