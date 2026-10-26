#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

APP_NAME="Ops Agent Studio"
VERSION=$(node -p "require('./package.json').version")
APP="release/mac-arm64/${APP_NAME}.app"
DMG="release/${APP_NAME}-${VERSION}-arm64.dmg"
STAGING="release/dmg-staging"

if [ ! -d "$APP" ]; then
  echo "未找到 ${APP}，请先执行 npm run dist:app" >&2
  exit 1
fi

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
