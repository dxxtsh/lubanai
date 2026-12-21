#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
ROOT="$(pwd)"

mkdir -p "$ROOT/data"
LOG_FILE="$ROOT/data/setup.log"
echo "=== 钉哥联盟 AI 智盘 macOS 初始化日志 $(date "+%Y-%m-%d %H:%M:%S") ===" > "$LOG_FILE"

export OPENCLAW_HOME="$ROOT"
export OPENCLAW_CONFIG_PATH="$ROOT/config/openclaw.json"
export OPENCLAW_STATE_DIR="$ROOT/config"
export ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
export ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"

if [ -f "$OPENCLAW_CONFIG_PATH" ]; then
    export OPENCLAW_DISABLE_BUNDLED_PLUGIN_POSTINSTALL=1
    export OPENCLAW_DISABLE_PLUGIN_REGISTRY_MIGRATION=1
    echo "[SKIP] 检测到已有配置文件，跳过覆盖" >> "$LOG_FILE"
fi

CURRENT_STEP="[1/4] 检查运行环境"

show_step() {
    local step_num="$1"
    local step_msg="$2"
    clear || true
    echo "============================================================"
    echo "   钉哥联盟 AI 智盘 - macOS 环境初始化"
    echo "============================================================"
    echo ""
    for i in 1 2 3 4; do
        local label=""
        case "$i" in
            1) label="[1/4] 检查运行环境" ;;
            2) label="[2/4] 安装核心组件" ;;
            3) label="[3/4] 应用专属补丁与校验" ;;
            4) label="[4/4] 创建快捷方式并启动客户端" ;;
        esac
        if [ "$step_num" -gt "$i" ]; then
            echo "   [完成] $label"
        elif [ "$step_num" -eq "$i" ]; then
            echo "   [进行] $label"
        else
            echo "   [等待] $label"
        fi
    done
    echo ""
    echo "   当前进度: $step_msg"
    echo "   详细日志已写入 data/setup.log"
    echo "============================================================"
}

on_error() {
    echo ""
    echo "============================================================"
    echo "   [失败] $CURRENT_STEP"
    echo "   请查看详细日志: $LOG_FILE"
    echo "============================================================"
    echo ""
    read -r -p "按回车键退出..." _ || true
    exit 1
}
trap on_error ERR

# ── [1/4] 检查运行环境 ──
CURRENT_STEP="[1/4] 检查运行环境"
show_step 1 "检查运行环境..."
if [ ! -f "$ROOT/runtime/bin/node" ]; then
    echo "[1/4] 便携版 Node.js 未找到，开始自动安装..." >> "$LOG_FILE"
    bash "$ROOT/scripts/setup-node.sh" >> "$LOG_FILE" 2>&1
fi
[ -f "$ROOT/runtime/bin/node" ]

export PATH="$ROOT/runtime/bin:$ROOT/node_modules/.bin:$PATH"

# ── [2/4] 安装核心组件 ──
CURRENT_STEP="[2/4] 安装核心组件"
show_step 2 "安装核心组件（耗时约 1-3 分钟，请耐心等待）..."
npm config set ignore-scripts false >> "$LOG_FILE" 2>&1
npm install --no-audit --no-fund >> "$LOG_FILE" 2>&1
echo "[2/4] 获取 Electron 二进制文件 (镜像加速)..." >> "$LOG_FILE"
node "$ROOT/node_modules/electron/install.js" >> "$LOG_FILE" 2>&1

# ── [3/4] 应用专属补丁与校验 ──
CURRENT_STEP="[3/4] 应用专属补丁与校验"
show_step 3 "应用专属补丁与校验..."
node "$ROOT/scripts/patch-openclaw.js" >> "$LOG_FILE" 2>&1
find "$ROOT" -maxdepth 2 \( -name "*.command" -o -name "*.sh" \) -exec chmod +x {} + >> "$LOG_FILE" 2>&1 || true
chmod -R +x "$ROOT/runtime/bin" 2>/dev/null || true
xattr -cr "$ROOT" 2>/dev/null || true
[ -f "$ROOT/node_modules/openclaw/openclaw.mjs" ]

# ── [4/4] 创建快捷方式并启动客户端 ──
CURRENT_STEP="[4/4] 创建快捷方式并启动客户端"
show_step 4 "创建桌面快捷方式并启动客户端..."
SHORTCUT="$HOME/Desktop/钉哥联盟 AI 智盘.command"
cat > "$SHORTCUT" <<EOF
#!/usr/bin/env bash
TARGET_DIR="$ROOT"
if [ ! -d "\$TARGET_DIR" ]; then
    echo "[错误] 未找到钉哥联盟 AI 智盘目录: \$TARGET_DIR"
    echo "请确认 U 盘或移动硬盘已正确插入后重试。"
    read -r -p "按回车键退出..." _ || true
    exit 1
fi
cd "\$TARGET_DIR" && exec bash "./Mac-Start.command"
EOF
chmod +x "$SHORTCUT"
xattr -d com.apple.quarantine "$SHORTCUT" 2>/dev/null || true

# 若仓库存在 assets/icon.png，尝试为桌面快捷方式写入自定义图标（exFAT 等文件系统不支持时静默跳过）
if [ -f "$ROOT/assets/icon.png" ] && xcode-select -p >/dev/null 2>&1 && xcrun --find swift >/dev/null 2>&1; then
    swift -e "import AppKit; if let img = NSImage(contentsOfFile: \"$ROOT/assets/icon.png\") { NSWorkspace.shared.setIcon(img, forFile: \"$SHORTCUT\", options: []) }" >> "$LOG_FILE" 2>&1 || true
fi

echo ""
echo "   初始化完成！正在启动钉哥联盟 AI 智盘..."
echo "   详细日志已写入 data/setup.log"
if [ "${LUBANAI_FROM_START:-0}" != "1" ]; then
    if command -v open >/dev/null 2>&1; then
        open "$ROOT/Mac-Start.command" || nohup bash "$ROOT/Mac-Start.command" >/dev/null 2>&1 &
    else
        nohup bash "$ROOT/Mac-Start.command" >/dev/null 2>&1 &
    fi
fi
