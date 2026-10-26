#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

mkdir -p build
TARGET="build/bootstrap.env"

# 桌面版默认使用本地 SQLite。数据库、Redis、模型密钥都不进入安装包。
cat > "$TARGET" <<'EOF'
OPS_AGENT_STORAGE=local
EOF

echo "已生成 ${TARGET}（本地 SQLite，无数据库/Redis/模型凭据）"
