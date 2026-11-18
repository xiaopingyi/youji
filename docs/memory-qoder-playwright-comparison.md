# Qoder CN × YOUJI Playwright 实际对照用例

> 目标：用 Playwright 同时打开 Qoder CN 客户端与 YOUJI 客户端，对照记忆入口、字段、能力与安全性。
> 套件：`e2e/suites/q-qoder-compare.mjs`（`node e2e/run.mjs --suite q`）
> 安全边界：**Qoder 只读**。只打开设置/记忆面板、读取文本与截图；不点开关、不同步、不导入、不清空；用例前后校验 Qoder 记忆表计数与 Markdown 哈希。

## 1. 前置条件

1. Node 22（better-sqlite3 ABI）。
2. `playwright-core` 可用（默认取 `/Users/yixiaoping/node_modules/playwright-core`，或设置 `PLAYWRIGHT_CORE`）。
3. **退出 Qoder CN**，再带调试端口启动：

```bash
osascript -e 'quit app "Qoder CN"' 2>/dev/null || true
open -a "Qoder CN" --args --remote-debugging-port=9333
curl -sf http://127.0.0.1:9333/json/version
```

> Qoder 已在运行时新参数不会生效，必须先退出。启动后保持登录状态，不要操作记忆开关。

4. 确认 Qoder 记忆库存在（只读）：

```bash
ls ~/.qoder-cn/memories/db/memory.db
```

## 2. 执行

```bash
cd remote-ops-agent
export PATH="$HOME/.nvm/versions/node/v22.21.1/bin:$PATH"

# 全套（无 CDP 时 Qoder 用例自动跳过，YOUJI 快照仍执行）
QODER_CDP_URL=http://127.0.0.1:9333 node e2e/run.mjs --suite q

# 单例
node e2e/run.mjs --suite q --case Q1
node e2e/run.mjs --suite q --case Q2
node e2e/run.mjs --suite q --case Q3
node e2e/run.mjs --suite q --case Q4
```

可选环境变量：

| 变量 | 默认 | 用途 |
|---|---|---|
| `QODER_CDP_URL` | `http://127.0.0.1:9333` | Qoder 调试端点 |
| `QODER_CN_HOME` | `~/.qoder-cn` | Qoder 配置/记忆根目录 |
| `QODER_SETTINGS_LABELS` | `设置,Settings,偏好设置` | 打开设置的文本候选 |
| `QODER_MEMORY_LABELS` | `记忆,Memory` | 打开记忆面板的文本候选 |
| `QODER_E2E=0` | 空 | 强制跳过 Qoder 用例 |
| `QODER_E2E_VIEW_FILES=1` | 空 | 允许 Q5 只读查看记忆文件 |

## 3. 用例

### Q1 Qoder 记忆界面只读快照（P1）

| 步骤 | 预期 |
|---|---|
| Playwright `chromium.connectOverCDP` 连接 Qoder | 至少一个页面 |
| `Meta+,` 打开设置；失败则点击“设置” | 设置面板出现 |
| 点击“记忆” | 记忆面板出现 |
| 提取文本并截图 | `hasMemory=true`；本地全局/云端/导入/查看文件至少一项为 true |
| 保存 `qoder-snapshot.json` + `Q-qoder-memory.png` | 报告目录可查 |

Qoder 代码中可用的文本锚点：`记忆`、`本地全局记忆`、`导入本地全局记忆`、`查看云端记忆文件`、`清空…云端记忆`、`记忆更新`。

### Q2 YOUJI 记忆界面快照（P1）

| 步骤 | 预期 |
|---|---|
| 隔离后端创建“Qoder 对照记忆” | POST 201 |
| 打开知识库 Drawer → 项目记忆 | 卡片可见 |
| 提取文本并截图 | 含“项目记忆”“内核”“质量”“用户确认” |
| 保存 `youji-snapshot.json` + `Q-youji-memory.png` | 报告目录可查 |

### Q3 能力对照矩阵（P1）

同时取 Q1/Q2 快照，生成 `comparison-matrix.json`：

| 维度 | Qoder 预期 | YOUJI 预期 |
|---|---|---|
| 记忆入口 | 设置 → 记忆（本地/云端） | 知识库 → 项目记忆 |
| 本地记忆 | `本地全局记忆` 开关/说明 | scope + tenant/user/agent、项目/全局 |
| 云端记忆 | `云端记忆文件`、按 Agent 区分 | 无云端概念（本地 DB 为真相） |
| 导入/同步 | `导入本地全局记忆` | Markdown import/export + 冲突处理 |
| 质量/时效 | UI 不直接展示（schema 有） | 质量分、来源等级、需核实标签 |
| 短期任务记忆 | 会话内“记忆更新”事件 | “最近任务记忆”区块 |
| 镜像 | Markdown 平铺 | tenant/user/agent/scope 分层 + `_trash` |
| 向量 | 原生 vec0 512 | 可配 dim/model + VectorStore 接口 |

断言：两端都有记忆界面；YOUJI 质量/来源可见；Qoder 本地或云端入口至少一个可见。

### Q4 Qoder 只读安全性（P0）

用例开始/结束分别读取：

```bash
sqlite3 -readonly ~/.qoder-cn/memories/db/memory.db \
  "select count(*) from long_term_memory;
   select count(*) from short_term_memory;
   select count(*) from operation_log;
   select count(*) from system_category;"
```

并计算 `~/.qoder-cn/memory/**/*.md` 的数量与内容哈希。

断言：计数、Markdown 数量、Markdown 哈希完全不变。任何变化即失败，先停止测试并人工检查。

### Q5 Qoder 记忆文件只读查看（P2，默认跳过）

设置 `QODER_E2E_VIEW_FILES=1` 后：

1. 打开记忆面板；
2. 点击“查看云端记忆文件/查看记忆文件/查看”；
3. 截图 `Q-qoder-memory-files.png`；
4. 再次校验 Qoder 数据签名不变。

### 与 YOUJI 行为用例的配对

| 对照行为 | Qoder | YOUJI |
|---|---|---|
| 自动召回附件 | 新建会话，开启本地全局记忆，发送能命中记忆的问题；看“记忆更新/召回”与 `~/.qoder/logs/sessions/**/segments/*.jsonl` 中 `getRelevantMemoriesAttachments`（只读） | A19：`node e2e/run.mjs --suite a --case A19` |
| 编辑生成新版本 | 记忆文件由 Qoder 管理，默认不写 | A20：编辑 → revision≥2 + core 同步 |
| 镜像冲突处理 | 不适用（无 DB/md 双真相冲突 UI） | A21：双方修改 → 选择数据库为准 |
| 质量/时效展示 | schema 有，UI 不直接展示 | Drawer 质量/来源/需核实 |

## 4. 输出物

`e2e/reports/<runId>/`：

- `Q-qoder-memory.png`
- `qoder-snapshot.json`（仅标志位、签名、路径，不保存 Qoder 正文）
- `Q-youji-memory.png`
- `youji-snapshot.json`（截断的 UI 文本）
- `comparison-matrix.json`（能力矩阵与 knownDeltas）
- `report.md` / `report.json`

## 5. 本机 Qoder 实测基线（只读）

| 项 | 实测 |
|---|---|
| 长期/短期记忆表 | 0 / 0 行 |
| system_category / system_rule | 49 / 18 |
| anchor / binding | 13 / 13 |
| Markdown | 94 个 `.md`（平铺） |
| FTS | trigram，memory_id UNINDEXED |
| 向量 | `vec0 FLOAT[512] cosine` |
| 应用 | Qoder CN 0.5.12（`/Applications/Qoder CN.app`） |

因此 Qoder 侧 UI 可能显示“云端记忆文件/本地全局记忆”，但本地长期/短期表为空；对照重点放在入口、字段与规则，不比较条数。

## 6. 限制与安全

- Qoder 必须手动以调试端口重启；套件无法也不应结束用户正在运行的客户端。
- 文本选择器随版本变化；失败时设置 `QODER_*_LABELS` 或查看 `Q-qoder-memory.png` 更新锚点。
- **默认不做 Qoder 写操作**（新增/编辑/删除/导入/同步/清空），也不把 Qoder 记忆复制进 YOUJI。
- 需要在 Qoder 侧做写入对照时，必须使用可丢弃的配置目录并显式授权；本套件不提供该模式。
- Qoder 会话召回会写入会话记录，默认不自动执行；A19 只验证 YOUJI 侧，Qoder 侧按上表人工只读观察日志。
