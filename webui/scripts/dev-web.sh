#!/usr/bin/env bash
# 本地网页联调：独立 dev 后端 + Vite 热更新；不会读写正式桌面端数据。
set -euo pipefail

WEBUI_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(cd "$WEBUI_DIR/.." && pwd)"
NODE_DIR="$ROOT/node"
DATA_DIR="${OPS_AGENT_DEV_DATA_DIR:-$HOME/.ops-agent-dev}"
BACKEND_PORT="${OPS_AGENT_DEV_PORT:-8899}"
ENV_FILE="${OPS_AGENT_DEV_ENV_FILE:-$ROOT/.env}"
BACKEND_PID=""

# better-sqlite3 按 Node 22 ABI 编译；默认 node 版本过新时会报 ERR_DLOPEN_FAILED。
NODE_BIN="${OPS_AGENT_NODE_BIN:-}"
if [[ -z "$NODE_BIN" ]]; then
  if [[ -x "$HOME/.nvm/versions/node/v22.21.1/bin/node" ]]; then
    NODE_BIN="$HOME/.nvm/versions/node/v22.21.1/bin/node"
  else
    NODE_BIN="$(command -v node)"
  fi
fi

cleanup() {
  if [[ -n "$BACKEND_PID" ]]; then
    kill "$BACKEND_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

mkdir -p "$DATA_DIR"

if ! curl -fsS "http://127.0.0.1:${BACKEND_PORT}/api/health" >/dev/null 2>&1; then
  echo "构建并启动 dev 后端：http://127.0.0.1:${BACKEND_PORT}（数据目录 ${DATA_DIR}）"
  (cd "$NODE_DIR" && "$NODE_BIN" scripts/build.mjs) >"$DATA_DIR/backend-build.log" 2>&1
  (
    cd "$NODE_DIR"
    OPS_AGENT_ENV_FILE="$ENV_FILE" \
    OPS_AGENT_DATA_DIR="$DATA_DIR" \
    OPS_AGENT_DB="$DATA_DIR/ops-agent.db" \
    OPS_AGENT_PORT="$BACKEND_PORT" \
    OPS_AGENT_STORAGE=local \
    "$NODE_BIN" dist/server.mjs
  ) >"$DATA_DIR/backend.log" 2>&1 &
  BACKEND_PID=$!

  ready=0
  for _ in $(seq 1 60); do
    if curl -fsS "http://127.0.0.1:${BACKEND_PORT}/api/health" >/dev/null 2>&1; then
      ready=1
      break
    fi
    if ! kill -0 "$BACKEND_PID" 2>/dev/null; then
      break
    fi
    sleep 0.5
  done
  if [[ "$ready" != "1" ]]; then
    echo "dev 后端启动失败，日志：$DATA_DIR/backend.log" >&2
    tail -n 30 "$DATA_DIR/backend.log" >&2 || true
    exit 1
  fi
else
  echo "复用已运行的 dev 后端：http://127.0.0.1:${BACKEND_PORT}"
fi

echo "网页地址：http://127.0.0.1:5174/"
echo "正式桌面端数据不受影响；按 Ctrl+C 同时停止 dev 后端和 Vite。"
cd "$WEBUI_DIR"
# Vite 代理需要从同一个数据目录读取 api-token，否则所有 API 会 401（看起来像数据丢失）
OPS_AGENT_DATA_DIR="$DATA_DIR" VITE_API_TARGET="http://127.0.0.1:${BACKEND_PORT}" npm run dev
