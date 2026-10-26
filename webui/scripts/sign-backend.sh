#!/usr/bin/env bash
# 递归签 sidecar；未设置 CSC_NAME 或证书不在钥匙串时跳过。
set -euo pipefail

cd "$(dirname "$0")/.."

BUNDLE="../backend/dist/ops-agent-backend"
IDENTITY="${CSC_NAME:-}"

if [ -z "$IDENTITY" ]; then
  echo "跳过 sidecar 签名：未设置 CSC_NAME"
  exit 0
fi
if ! security find-identity -v -p codesigning 2>/dev/null | grep -qF "$IDENTITY"; then
  echo "跳过 sidecar 签名：钥匙串中找不到证书 $IDENTITY"
  exit 0
fi
if [ ! -d "$BUNDLE" ]; then
  echo "跳过 sidecar 签名：未找到 $BUNDLE" >&2
  exit 0
fi

echo "签名 sidecar：$BUNDLE"
find "$BUNDLE" -type f \( -name '*.dylib' -o -name '*.so' -o -perm -111 \) -print0 |
  while IFS= read -r -d '' file; do
    codesign --force --timestamp --options runtime --sign "$IDENTITY" "$file"
  done
codesign --force --timestamp --options runtime --sign "$IDENTITY" \
  "$BUNDLE/ops-agent-backend"
echo "sidecar 签名完成"
