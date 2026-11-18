# 运维 Runbook（Node 版）

适用于 `remote-ops-agent` 的 Node 后端（桌面内置后端、`ops-agent.mjs` CLI、开发态 `npm run dev:server`）。Python 后端已删除，回滚只依赖上一版应用包与数据库快照。

## 1. 组件与数据位置

| 组件 | 位置/入口 |
|---|---|
| 桌面主进程 | `webui/electron/main.cjs`；随安装包启动 |
| 桌面内置后端 | 开发态 `webui/.node-backend/server.mjs`；打包后 `Resources/node-backend/server.mjs` |
| CLI/服务端 | `node/dist/ops-agent.mjs`（构建产物） |
| 默认端口 | `127.0.0.1:8787`，由 `OPS_AGENT_PORT` / `OPS_AGENT_HOST` 覆盖 |
| 数据库 | 桌面 `userData/ops-agent.db`；CLI `~/.ops-agent/ops-agent.db`；`main.ts` 默认 `cwd/.data/ops-agent.db` |
| 数据目录 | 桌面 `userData/`；CLI `OPS_AGENT_DATA_DIR`（默认 `~/.ops-agent`） |
| 配置 | 桌面 `userData/.env`；CLI `OPS_AGENT_ENV_FILE` |
| 日志 | 桌面 `userData/backend.log`、`userData/desktop.log` |
| SQLite 模式 | WAL + `foreign_keys=ON`，`busy_timeout=5000ms` |

常用环境变量：`OPS_AGENT_NODE_BIN`、`OPS_AGENT_API_TOKEN`、`OPS_AGENT_API=0`（worker-only）、`OPS_AGENT_DB`、`OPS_AGENT_DATA_DIR`、`OPS_AGENT_SCHEMA`。

## 2. 启动、停止与健康检查

```bash
# 开发态
cd node && npm run dev:server

# 生产/CLI
OPS_AGENT_DATA_DIR="$HOME/.ops-agent" node dist/ops-agent.mjs serve
node dist/ops-agent.mjs worker            # 常驻 worker
node dist/ops-agent.mjs worker --once     # 至多处理一个运行后退出

# 健康检查（无需 token）
curl -fsS http://127.0.0.1:8787/api/health   # {"status":"ok"}

# 启动自检
node dist/ops-agent.mjs doctor
node dist/ops-agent.mjs doctor --json
```

停止：桌面端退出应用即可（主进程会关闭 utilityProcess）；CLI 使用 `SIGTERM`。停止后确认端口释放：`lsof -nP -iTCP:8787 -sTCP:LISTEN`。

`doctor` 检查 Node ≥20、数据库路径、可用模型 provider、启用服务器、tssh、`.env`。`ready=false` 时先修复对应项再启动桌面。

## 3. 日志与常见故障

```bash
tail -f "$HOME/Library/Application Support/<app>/backend.log"   # macOS 桌面
tail -f "$HOME/.ops-agent/ops-agent.log"                         # 如已重定向
```

| 现象 | 排查 | 处理 |
|---|---|---|
| 8787 被占用 | `lsof -nP -iTCP:8787 -sTCP:LISTEN` | 关闭旧进程或设置 `OPS_AGENT_PORT` |
| `ERR_DLOPEN_FAILED` / ABI 不匹配 | 是否用系统 Node 直接跑了 Electron 暂存后端 | 重新执行 `npm run stage:backend`，桌面只加载 `.node-backend` |
| `SQLITE_BUSY` | 是否有第二个后端/worker 写同一库 | 只保留一个写进程；等待 5s busy_timeout 或停旧进程 |
| 模型 401/404 | `doctor` 的 `model` 检查、provider key | 在设置页更新密钥或 `.env` 中的 API key |
| worker 不认领运行 | `OPS_AGENT_API=0`、模型不可用、暂停/归档工作区 | 查看 `runs` 状态与 `doctor`；恢复 provider 后重启 worker |
| 密码/堡垒机连接失败 | 本机是否安装 tssh、`OPS_AGENT_ENV_FILE` 是否加载 | 安装 tssh 并确认 `doctor` 的 `tssh` 项 |
| 桌面启动白屏 | `backend.log` 是否有启动异常 | 修复后重启；仍失败按回滚 runbook 回到上一版应用包 |

## 4. 备份与恢复

### 4.1 数据库快照

在线备份（推荐，需 sqlite3 CLI）：

```bash
sqlite3 "$DB" ".backup '$BACKUP/ops-agent-$(date +%Y%m%d-%H%M%S).db'"
sqlite3 "$BACKUP/ops-agent-*.db" "PRAGMA integrity_check;"
```

无 sqlite3 时停机复制（WAL 必须一起复制）：

```bash
launchctl stop <app>   # 或退出桌面 / kill -TERM <pid>
cp "$DB" "$DB-wal" "$DB-shm" "$BACKUP"/
```

恢复：停后端 → 备份当前库 → 用快照替换 `ops-agent.db` 并删除旧 `-wal/-shm` → 启动 → `doctor` + `/api/health` → 抽查会话/运行/项目。

### 4.2 远端文件备份

产品内“远端文件/备份”是另一条链路（SFTP + 加密本地制品），由备份规则定期执行；恢复/删除/清理走 RPC/工具，均需审批。数据库快照不能替代远端文件备份。

## 5. 升级与回退

1. 升级前做数据库快照（4.1）。
2. 桌面：替换应用包 → 启动 → `backend.log` 无异常、`/api/health` 正常、抽查会话与运行。
3. CLI：替换 `dist/` → `doctor` → 重启 `serve`/`worker`。
4. 升级失败：按 [rollback-runbook.md](./rollback-runbook.md) 回退，不要先删库。

## 6. 安全与日常检查

- 默认只监听 `127.0.0.1`；对外暴露必须配置 `OPS_AGENT_API_TOKEN` 并置于反向代理后。
- 生产建议 `launchd`/systemd 托管 `serve` 与 `worker`，日志轮转；禁止同一数据库跑两个 worker。
- 每周检查：`doctor`、`/api/health`、磁盘余量、备份成功记录、失败运行与告警投递。
- 变更执行仍受命令策略/审批/租约约束；`run_shell` 仅完全访问模式可用。
