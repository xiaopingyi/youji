# 回滚 Runbook（Node 版本回退，RTO ≤ 15 分钟）

目标：Node 后端出现安全不变量失败、数据校验失败、启动/升级失败时，在 15 分钟内回到上一版应用包（或上一份 Node 产物），保留现场证据。

> Python 后端已删除，不再提供“切回 Python”的回滚路径。回退对象是上一版 Electron 应用包 / `node/dist` 产物与数据库快照。
> 数据默认不回滚：只回退进程与代码；只有确认数据损坏或 schema 不兼容时才恢复快照。

## 1. 触发条件

满足任一即启动：

- 安全不变量失败（命令策略/审批/租约/越权读写）。
- 数据库完整性检查失败、关键表数据异常、升级后无法启动。
- 桌面冷启动持续失败且 `backend.log` 指向当前版本的 Node 后端缺陷。

## 2. 15 分钟时间线

| 时间 | 动作 |
|---|---|
| 0–2 min | 确认触发、记录时间/版本/现象，通知相关人 |
| 2–5 min | 停止后端/worker，确认端口释放 |
| 5–8 min | 保存现场日志；按需恢复数据库快照 |
| 8–12 min | 用上一版应用包或 `node/dist` 替换当前版本并启动 |
| 12–15 min | 健康检查、抽查读写、记录 RTO 与证据 |

## 3. 操作步骤

### 3.1 记录现场

```bash
date -u +%FT%TZ
# 桌面
cp "$HOME/Library/Application Support/<app>/backend.log" "$EVIDENCE/backend.log"
cp "$HOME/Library/Application Support/<app>/desktop.log" "$EVIDENCE/desktop.log"
# CLI
cp "$OPS_AGENT_DATA_DIR/ops-agent.log" "$EVIDENCE/" 2>/dev/null || true
```

同时保存当前数据库与运行报告：

```bash
sqlite3 "$DB" ".backup '$EVIDENCE/ops-agent-before-rollback.db'"
sqlite3 "$EVIDENCE/ops-agent-before-rollback.db" "PRAGMA integrity_check;"
cp e2e/reports/<runId>/report.md "$EVIDENCE/"
```

### 3.2 停止后端

```bash
# 桌面：退出应用（主进程会关闭 utilityProcess）
# CLI/systemd/launchd：
kill -TERM <node-pid>
lsof -nP -iTCP:8787 -sTCP:LISTEN   # 应无输出
```

确认没有残留 worker：`pgrep -fl "server.mjs|agent-client.mjs"`。

### 3.3 决定是否恢复数据

- **仅进程回滚（默认）**：保留当前数据库，跳过 3.4。
- **数据/升级失败**：用升级前快照恢复。
- 当前版本若已写入旧版本不认识的 schema，必须恢复升级前快照，不能只换代码。

### 3.4 恢复数据库快照（可选）

```bash
cp "$DB" "$EVIDENCE/ops-agent-current.db"
rm -f "$DB-wal" "$DB-shm"
cp "$SNAPSHOT" "$DB"
sqlite3 "$DB" "PRAGMA integrity_check;"
```

### 3.5 回退到上一版

**桌面**：退出应用后，用上一版 `.app` / 安装包覆盖安装；`userData`（数据库、`.env`、`settings.key`）保持不变。

**CLI / 服务端**：用上一版 `node/dist` 替换当前目录，或用版本库中已标记的发布 tag 重新构建：

```bash
cd node && npm run build:backend
OPS_AGENT_DATA_DIR="$(dirname "$DB")" OPS_AGENT_DB="$DB" node dist/server.mjs
```

### 3.6 验证

```bash
curl -fsS http://127.0.0.1:8787/api/health
cd node && node dist/ops-agent.mjs doctor
```

抽查：

1. 打开一个既有会话，历史消息与运行事件完整。
2. 新建只读运行（如 `df -h`）成功；写操作正常进入审批。
3. 项目/Wiki/检查规则/通知配置可读。
4. 查看 `backend.log` 无持续异常。

### 3.7 收尾

- 在事件记录中写明：触发原因、回滚方式（仅进程/含数据）、RTO、丢失数据范围、证据路径。
- 保留快照与日志至少 30 天。
- 修复后在修复分支跑 `npm test`、`npm run coverage:routes` 与相关 E2E，再发布新版本。

## 4. 演练清单（RTO 记录）

- [ ] 升级前快照可用且 `integrity_check=ok`
- [ ] 停后端后 8787 释放
- [ ] 仅进程回滚与含数据回滚各演练一次
- [ ] 上一版应用包/产物启动成功且 `doctor` 通过
- [ ] 会话/运行/审批/项目读写抽查通过
- [ ] 证据目录完整（日志、前后快照、报告）
- [ ] RTO 实测：____ 分钟（目标 ≤15）
