#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if [ ! -x ".venv/bin/pyinstaller" ]; then
  echo "未找到 PyInstaller，尝试安装 packaging 依赖…"
  uv sync --group packaging
fi

.venv/bin/python -m PyInstaller --noconfirm --clean packaging/ops-agent-backend.spec
echo "后端 sidecar 已生成：$(pwd)/dist/ops-agent-backend/ops-agent-backend"
