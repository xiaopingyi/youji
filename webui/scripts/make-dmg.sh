#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

# ELECTRON_RUN_AS_NODE / NODE_OPTIONS 若被外部环境注入，会让 Electron 退化成纯 Node，
# 打包产物「点开就闪退」。这里统一清掉，避免继承污染。
unset ELECTRON_RUN_AS_NODE NODE_OPTIONS

APP_NAME="YOUJI"
VERSION=$(node -p "require('./package.json').version")
APP="release/mac-arm64/${APP_NAME}.app"
DMG="release/${APP_NAME}-${VERSION}-arm64.dmg"
STAGING="release/dmg-staging"

if [ ! -d "$APP" ]; then
  echo "未找到 ${APP}，请先执行 npm run dist:app" >&2
  exit 1
fi

# 打包后自检：aser 里的 package.json 必须能被解析，否则安装后必然启动失败。
# 直接按 asar 头部格式读取，避免依赖外部 CLI 的输出格式。
echo "→ 校验 app.asar 完整性"
node -e '
const fs = require("node:fs");
const asar = process.argv[1] + "/Contents/Resources/app.asar";
if (!fs.existsSync(asar)) {
  console.log("  ⚠️  未找到 app.asar，跳过校验");
  process.exit(0);
}
const buf = fs.readFileSync(asar);
const pickleSize = buf.readUInt32LE(4);
const headerSize = buf.readUInt32LE(12);
const headerRaw = buf.subarray(16, 16 + headerSize).toString("utf8");
const header = JSON.parse(headerRaw);
const dataStart = 8 + pickleSize;
const entry = header.files["package.json"];
if (!entry || entry.offset === undefined) throw new Error("asar 内缺少 package.json");
const start = dataStart + Number(entry.offset);
const pkg = JSON.parse(buf.subarray(start, start + entry.size).toString("utf8"));
if (!pkg.main) throw new Error("package.json 缺少 main 字段");
if (pkg.name !== "ops-agent-webui") throw new Error("package.json 内容错位：" + pkg.name);
const preload = header.files.electron.files["preload.cjs"];
const preStart = dataStart + Number(preload.offset);
const preHead = buf.subarray(preStart, preStart + 40).toString("utf8");
if (!preHead.startsWith("const { contextBridge")) {
  throw new Error("preload.cjs 内容错位：" + preHead.slice(0, 40));
}
console.log("  ✅ asar 完整：main =", pkg.main, "/ preload 正常");
' "$APP"

# adhoc 签名：本机自用足够；分发需换成 Apple Developer 证书。
# 未签名的 Electron 包在 macOS 15 上会被内核直接 SIGKILL（无日志、无窗口）。
echo "→ 移除隔离属性并重新 adhoc 签名"
xattr -cr "$APP"
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP" && echo "  ✅ 签名校验通过"

cleanup() {
  rm -rf "$STAGING"
}
trap cleanup EXIT

rm -rf "$STAGING"
mkdir -p "$STAGING"
ditto "$APP" "$STAGING/${APP_NAME}.app"
ln -s /Applications "$STAGING/Applications"

hdiutil create \
  -volname "$APP_NAME" \
  -srcfolder "$STAGING" \
  -ov \
  -format UDZO \
  "$DMG"

echo "DMG 已生成：$(pwd)/${DMG}"
