#!/usr/bin/env bash
# WorkDaddy.app 壳组装（CI/本地通用，替代手工分发壳 zip）
# ============================================================
# 从仓库源码组装出仓库根目录的 WorkDaddy.app 壳：
# - 骨架（launcher / Info.plist / AppIcon.icns）取自 scripts/macos-shell/
# - 运行时代码取自 scripts/（排除 Windows 构建物料与测试文件）
# - 壁纸、主题、内置自动化、node_modules/ws 随仓库同步
# 产物壳再交给 scripts/build-mac-dmg.sh 做 profile 化与 DMG 打包；
# build-mac-dmg.sh 会按白名单覆盖运行时文件，并保留 launcher/
# Info.plist/壁纸/node_modules/theme-audit.js（壳子不动原则）。
# 用法: bash scripts/build-mac-app.sh
# ============================================================
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"

SHELL_DIR="$DIR/scripts/macos-shell"
APP="$DIR/WorkDaddy.app"

for f in Info.plist launcher AppIcon.icns theme-audit.js tls-ca.js; do
  if [ ! -f "$SHELL_DIR/$f" ]; then
    echo "错误：缺少壳骨架 $SHELL_DIR/$f" >&2
    exit 1
  fi
done

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

# 1) 骨架
cp "$SHELL_DIR/Info.plist" "$APP/Contents/Info.plist"
cp "$SHELL_DIR/launcher" "$APP/Contents/MacOS/launcher"
chmod 755 "$APP/Contents/MacOS/launcher"
cp "$SHELL_DIR/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
chmod 644 "$APP/Contents/Resources/AppIcon.icns"

# 2) 运行时代码：整树同步 scripts/，排除与 macOS 产物无关的物料
mkdir -p "$APP/Contents/Resources/scripts"
rsync -a --delete \
  --exclude 'win/' \
  --exclude 'windows-native/' \
  --exclude 'test/' \
  --exclude 'macos-shell/' \
  --exclude 'builtin-overrides/' \
  --exclude 'assets/dmg-layout/' \
  --exclude 'assets/macos-dmg-background.svg' \
  --exclude '.DS_Store' \
  --exclude 'node_modules/' \
  --exclude '*.ps1' \
  --exclude '*.cmd' \
  --exclude '*.iss' \
  --exclude '*.isl' \
  --exclude '*.sed' \
  --exclude '*.vbs' \
  --exclude 'build-*' \
  --exclude 'make-icon.py' \
  --exclude 'WorkDaddy-*.ico' \
  --exclude 'install-win*' \
  --exclude 'uninstall-win*' \
  --exclude 'verify-win*' \
  --exclude 'make-setup*' \
  --exclude 'prepare-win-install*' \
  --exclude 'apply-update.vbs' \
  --exclude 'launcher.cmd' \
  --exclude 'launcher-hidden.vbs' \
  --exclude 'Start-WorkDaddy.cmd' \
  --exclude 'Stop-WorkDaddy.cmd' \
  --exclude 'windows-relaunch-standard.ps1' \
  --exclude 'windows-process-boundary.ps1' \
  --exclude '*-linux.sh' \
  --exclude 'install-desktop-linux.sh' \
  "$DIR/scripts/" "$APP/Contents/Resources/scripts/"

# node_modules 只带运行时依赖（ws）
mkdir -p "$APP/Contents/Resources/scripts/node_modules"
cp -R "$DIR/scripts/node_modules/ws" "$APP/Contents/Resources/scripts/node_modules/ws"

# 3) 壳专属运行时文件（build-mac-dmg.sh 不覆盖，必须由壳自带）
cp "$SHELL_DIR/theme-audit.js" "$APP/Contents/Resources/scripts/theme-audit.js"
chmod 644 "$APP/Contents/Resources/scripts/theme-audit.js"
cp "$SHELL_DIR/tls-ca.js" "$APP/Contents/Resources/scripts/tls-ca.js"
chmod 644 "$APP/Contents/Resources/scripts/tls-ca.js"

# 4) 壳完整性自检
bash -n "$APP/Contents/MacOS/launcher" || { echo "错误：launcher 语法校验失败" >&2; exit 1; }
for f in Contents/Info.plist \
         Contents/MacOS/launcher \
         Contents/Resources/AppIcon.icns \
         Contents/Resources/scripts/daemon.js \
         Contents/Resources/scripts/node_modules/ws/index.js \
         Contents/Resources/scripts/theme-audit.js \
         Contents/Resources/scripts/tls-ca.js; do
  [ -e "$APP/$f" ] || { echo "错误：组装后的壳缺少 $f" >&2; exit 1; }
done
if [ "$(find "$APP/Contents/Resources/scripts/builtin/automations" -type f -name '*.json' 2>/dev/null | wc -l | tr -d '[:space:]')" -lt 1 ]; then
  echo "错误：组装后的壳缺少内置自动化任务定义" >&2
  exit 1
fi

echo "==> WorkDaddy.app 壳组装完成: $(du -sh "$APP" | cut -f1)"
