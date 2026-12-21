@echo off
chcp 65001 >nul
title 钉哥联盟 AI 智盘 - 环境初始化
mode con cols=68 lines=18 >nul 2>&1

set "ROOT=%~dp0"
set "ROOT=%ROOT:~0,-1%"

if not exist "%ROOT%\data" mkdir "%ROOT%\data"
set "LOG_FILE=%ROOT%\data\setup.log"
echo === 钉哥联盟 AI 智盘 初始化日志 %date% %time% === > "%LOG_FILE%"

set "OPENCLAW_HOME=%ROOT%"
set "OPENCLAW_CONFIG_PATH=%ROOT%\config\openclaw.json"
set "OPENCLAW_STATE_DIR=%ROOT%\config"

set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"

if exist "%OPENCLAW_CONFIG_PATH%" (
    set "OPENCLAW_DISABLE_BUNDLED_PLUGIN_POSTINSTALL=1"
    set "OPENCLAW_DISABLE_PLUGIN_REGISTRY_MIGRATION=1"
    echo [SKIP] Existing config detected, setup will not overwrite it >> "%LOG_FILE%"
)

:: ── [1/4] 检查运行环境 ──
call :show_step 1 "检查运行环境..."
if not exist "%ROOT%\runtime\node.exe" (
    echo [1/4] Downloading portable Node.js... >> "%LOG_FILE%"
    powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%\scripts\setup-node.ps1" -TargetDir "%ROOT%\runtime" >> "%LOG_FILE%" 2>&1
    if errorlevel 1 (
        call :fail "[1/4] 检查运行环境（便携版 Node.js 下载失败）"
        exit /b 1
    )
)
if not exist "%ROOT%\runtime\node.exe" (
    call :fail "[1/4] 检查运行环境（未找到 runtime\node.exe）"
    exit /b 1
)

set "PATH=%ROOT%\runtime;%ROOT%\runtime\node_modules\.bin;%ROOT%\node_modules\.bin;%PATH%"

:: ── [2/4] 安装核心组件 ──
call :show_step 2 "安装核心组件（耗时约 1-3 分钟，请耐心等待）..."
cd /d "%ROOT%"

call "%ROOT%\runtime\npm.cmd" config set ignore-scripts false >> "%LOG_FILE%" 2>&1
if errorlevel 1 (
    call :fail "[2/4] 安装核心组件（npm 配置失败）"
    exit /b 1
)

call "%ROOT%\runtime\npm.cmd" install --no-audit --no-fund >> "%LOG_FILE%" 2>&1
if errorlevel 1 (
    call :fail "[2/4] 安装核心组件（npm install 失败）"
    exit /b 1
)

echo [2/4] Fetching Electron binaries... >> "%LOG_FILE%"
call "%ROOT%\runtime\node.exe" "%ROOT%\node_modules\electron\install.js" >> "%LOG_FILE%" 2>&1
if errorlevel 1 (
    call :fail "[2/4] 安装核心组件（Electron 二进制获取失败）"
    exit /b 1
)

:: ── [3/4] 应用专属补丁与校验 ──
call :show_step 3 "应用专属补丁与校验..."
call "%ROOT%\runtime\node.exe" "%ROOT%\scripts\patch-openclaw.js" >> "%LOG_FILE%" 2>&1
if errorlevel 1 (
    call :fail "[3/4] 应用专属补丁与校验（patch-openclaw.js 执行失败）"
    exit /b 1
)
if not exist "%ROOT%\node_modules\openclaw\openclaw.mjs" (
    call :fail "[3/4] 应用专属补丁与校验（缺少 openclaw 核心入口）"
    exit /b 1
)
if not exist "%ROOT%\node_modules\electron\dist\electron.exe" (
    call :fail "[3/4] 应用专属补丁与校验（缺少 electron.exe）"
    exit /b 1
)

:: ── [4/4] 创建快捷方式并启动客户端 ──
call :show_step 4 "创建桌面快捷方式并启动客户端..."
set "ICON_PATH="
if exist "%ROOT%\assets\icon.ico" (
    set "ICON_PATH=%ROOT%\assets\icon.ico"
) else if exist "%ROOT%\resources\icon.ico" (
    set "ICON_PATH=%ROOT%\resources\icon.ico"
) else if exist "%ROOT%\icon.ico" (
    set "ICON_PATH=%ROOT%\icon.ico"
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $desktop = [Environment]::GetFolderPath('Desktop'); $lnk = $ws.CreateShortcut((Join-Path $desktop '钉哥联盟 AI 智盘.lnk')); $lnk.TargetPath = '%ROOT%\Windows-Start.bat'; $lnk.WorkingDirectory = '%ROOT%'; if ('%ICON_PATH%' -ne '' -and (Test-Path '%ICON_PATH%')) { $lnk.IconLocation = '%ICON_PATH%' }; $lnk.Save()" >> "%LOG_FILE%" 2>&1
if errorlevel 1 (
    call :fail "[4/4] 创建桌面快捷方式失败"
    exit /b 1
)

echo.
echo   初始化完成！正在启动钉哥联盟 AI 智盘...
echo   详细日志已写入 data\setup.log
start "" /d "%ROOT%" cmd /c ""%ROOT%\Windows-Start.bat""
timeout /t 2 /nobreak >nul
exit /b 0

:show_step
cls
set "STEP_NUM=%~1"
set "STEP_MSG=%~2"
echo ============================================================
echo   钉哥联盟 AI 智盘 - 环境初始化
echo ============================================================
echo.
if %STEP_NUM% GTR 1 (echo   [完成] [1/4] 检查运行环境) else if %STEP_NUM% EQU 1 (echo   [进行] [1/4] 检查运行环境) else (echo   [等待] [1/4] 检查运行环境)
if %STEP_NUM% GTR 2 (echo   [完成] [2/4] 安装核心组件) else if %STEP_NUM% EQU 2 (echo   [进行] [2/4] 安装核心组件) else (echo   [等待] [2/4] 安装核心组件)
if %STEP_NUM% GTR 3 (echo   [完成] [3/4] 应用专属补丁与校验) else if %STEP_NUM% EQU 3 (echo   [进行] [3/4] 应用专属补丁与校验) else (echo   [等待] [3/4] 应用专属补丁与校验)
if %STEP_NUM% GTR 4 (echo   [完成] [4/4] 创建快捷方式并启动客户端) else if %STEP_NUM% EQU 4 (echo   [进行] [4/4] 创建快捷方式并启动客户端) else (echo   [等待] [4/4] 创建快捷方式并启动客户端)
echo.
echo   当前进度: %STEP_MSG%
echo   详细日志已写入 data\setup.log
echo ============================================================
exit /b 0

:fail
echo.
echo ============================================================
echo   [失败] %~1
echo   请查看详细日志: %LOG_FILE%
echo ============================================================
echo.
pause
exit /b 1
