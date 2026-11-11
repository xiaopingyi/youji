# 系统测试矩阵与 E2E 脚手架方案

> 状态：A/B/C/D/E/F 已落地（2026-11-06）；F 的 F1/F3 自动化通过，F2/F4/F5 受环境或功能限制跳过
> 目标：把「改哪测哪」的定向验证升级为可重复的全系统测试：覆盖用户旅程、主机类型、失败注入、并发容量、平台打包。

## 1. 现状与缺口

**已覆盖**
- 后端单测/集成：`backend/tests`，889 passed / 37 skipped；多数使用 FakeRepo，真实 SQLite 由 `make_sqlite_repo` 覆盖。
- 定向 E2E：会话切换与保活、滚动定位、运行过程 UI、输出预览、持久 shell（本地 + xinjiapo 密钥 + nas 密码）、同轮批量调用。
- 构建：`tsc --noEmit` + `vite build`；真实模型运行 3 次。

**缺口**
1. 完整用户旅程未端到端验证（审批、编辑、停止、继续、重启恢复）。
2. 失败与恢复未覆盖（后端重启、SSE 重连、模型 5xx/429、工具超时、权限不足）。
3. 主机场景矩阵不全（跳板、tssh、Agent 端点、错误凭据、主机密钥变化、巨量输出、二进制输出）。
4. 产品功能矩阵未系统覆盖（goal、子 Agent、MCP、客户端工具、附件、上下文压缩、数据源、监控）。
5. 并发与容量未验收（并行运行、保活上限、大会话、长跑停止响应、内存/句柄增长）。
6. 打包与跨平台未验证（Electron 启动、子窗口、dmg、Windows）。

## 2. 测试维度

| 维度 | 说明 |
|---|---|
| 用户旅程 | 从新建会话到最终回答、审批、编辑、停止、继续、重启恢复 |
| 主机类型 | 密钥 ssh / 密码 / 跳板链 / tssh 堡垒机 / 常驻 Agent / 异常主机 |
| 失败注入 | 模型、网络、数据库、工具、审批的各种失败路径 |
| 并发容量 | 并行运行、保活上限、大会话、长跑、内存与句柄 |
| 功能矩阵 | goal、子 Agent、MCP、客户端工具、附件、压缩、数据源、监控、Wiki |
| 平台打包 | 浏览器 dev、Electron、打包产物、子窗口、Windows |

## 3. 用例矩阵

约定：优先级 P0=每轮改动必跑，P1=发布前必跑，P2=按需冒烟；自动化列中 UI=Playwright，API=HTTP 断言，DB=临时库只读查询，LOG=日志断言。

### A. 用户旅程

| ID | 场景 | 步骤 | 预期 | 自动化 | 优先级 |
|---|---|---|---|---|---|
| A1 | 新建会话单轮问答 | 新建会话 → 发送问题（桩模型）→ 等终态 | 出现助手回答；会话置顶；未读清零 | UI+API | P0 |
| A2 | 多步工具 + 审批同意 | 触发写操作 → 审批卡片 → 同意 | 命令执行；结果进入上下文；运行成功 | UI+API+DB | P0 |
| A3 | 审批拒绝 | 触发写操作 → 拒绝 | 工具不执行；模型收到拒绝并给出替代建议 | UI+API | P0 |
| A4 | 停止打断 | 长命令运行中点击停止 | 2 秒内完成取消；工具进程被杀；状态 cancelled | UI+LOG | P0 |
| A5 | 预算耗尽与继续 | 触发预算上限 → 点击继续 | 压缩后继续；上下文摘要正确 | API+DB | P1 |
| A6 | 编辑上一条消息重跑 | 编辑用户消息 → 提交 | 旧运行归档；新运行从编辑点开始 | UI+API | P1 |
| A7 | 重启恢复 | 打开 3 个会话并留草稿/展开运行块 → 重启后端与页面 | 会话恢复；保活 8 上限；草稿与展开状态保留 | UI+API | P0 |
| A8 | 会话删除 | 删除含运行的会话 | 会话与关联数据清理；其他会话不受影响 | API+DB | P1 |
| A9 | 搜索与历史定位 | ⌘F 搜索消息 → 跳转 | 定位到目标消息；滚动位置正确 | UI | P1 |
| A10 | 反馈 | 对回答点赞/点踩 | 记录写入；刷新后保持 | UI+API | P2 |

### B. 主机场景

| ID | 场景 | 步骤 | 预期 | 自动化 | 优先级 |
|---|---|---|---|---|---|
| B1 | 密钥 ssh | `run_shell` 两条命令 | 会话保持 cwd/env；同一通道 | API+LOG | P0 |
| B2 | 密码认证 | 同上（paramiko） | 同上 | API+LOG | P0 |
| B3 | 跳板链 | 通过 ProxyJump 主机执行 | 同上；链路一次建立 | API+LOG | P1 |
| B4 | tssh 堡垒机 | 菜单登录一次后两条命令 | 菜单过后保持会话 | API+LOG | P1 |
| B5 | 常驻 Agent 端点 | 临时注册端点并启动仓库内 Agent 客户端，执行两条命令 | 输出正确；cwd/env 保持；复用同一持久会话 | API+LOG | P1 |
| B6 | 不可达主机 | 连接不存在的主机 | 明确报错；不重试风暴；运行失败可读 | API+LOG | P0 |
| B7 | 错误密钥/密码 | 故意错误凭据 | 认证失败提示；不泄露凭据；不锁账号重试 | API | P0 |
| B8 | 主机密钥变化 | 模拟 known_hosts 不匹配 | 明确拒绝并提示；不静默接受 | API | P1 |
| B9 | 巨量输出 | 输出 > max_output_chars | 头部截断 + 标记；不阻塞 | API | P1 |
| B10 | 长命令超时 | `sleep` 超过工具超时 | 终止并返回部分输出；会话重建 | API+LOG | P1 |
| B11 | sudo 无 NOPASSWD | `sudo -n` 失败 | 错误分类为权限类；模型给出建议 | API | P1 |
| B12 | 二进制输出 | 读取二进制文件 | 不损坏协议；预览可读 | API | P2 |
| B13 | 只读白名单 | `run_command` 执行管道/串联/写操作 | 拒绝并说明原因 | API | P1 |
| B14 | 目录/环境保持 | 多命令验证 cwd/env | 保持；显式 cwd 生效 | API | P0 |
| B15 | 同主机并发运行 | 两个运行同时连同一主机 | 各自独立会话；互不干扰 | API+DB | P1 |
| B16 | Agent 命令取消传播 | Agent 会话执行长命令时点击停止 | 任务标记 cancelled；8 秒内结束；后续命令重建会话可继续 | API+DB | P1 |

### C. 失败注入

| ID | 场景 | 步骤 | 预期 | 自动化 | 优先级 |
|---|---|---|---|---|---|
| C1 | 模型 5xx | 桩模型返回 500 | 运行失败；错误可读；可重试 | API | P0 |
| C2 | 模型 429/超时 | 桩模型限流/挂起 | 退避或超时终止；不无限重试 | API | P1 |
| C3 | 运行中重启后端 | 长命令中重启后端 | SSE 重连；运行被标记中断/失败；无脏状态 | UI+API+DB | P0 |
| C4 | 数据库被占用 | 外部持有写锁超过 busy_timeout | 写入报错可读；恢复后正常 | API | P2 |
| C5 | 磁盘不足 | 数据目录配额（可选模拟） | 写入失败提示；不损坏库 | API | P2 |
| C6 | 工具异常分类 | 工具抛不同异常 | 映射为 timeout/policy/permanent 等 | 单测 | P1 |
| C7 | 审批过期 | 等待超过 TTL | 运行结束或标记过期；卡片状态正确 | API+DB | P1 |
| C8 | SSE 断线重连 | 断网/关闭连接后恢复 | 用 Last-Event-ID 补齐；无重复渲染 | API+UI | P1 |

### D. 并发与容量

| ID | 场景 | 步骤 | 预期 | 自动化 | 优先级 |
|---|---|---|---|---|---|
| D1 | 3 个并行运行 | 同时发起 3 个任务 | 全部完成；事件不串会话 | API+DB | P1 |
| D2 | 保活上限 | 连开 10 个会话 | 固定 8 个面板；逐出最久未用 | UI+DB | P1 |
| D3 | 大会话 | 320 条消息（160 轮）会话切换 | 首次打开 < 8s；DOM 行数 < 120；再切回 < 4s | UI | P1 |
| D4 | 大事件量 | 5200 个事件的运行 | 快照 < 6s；思考快照折叠到 < 3000 条；UI 渲染 < 8s | API+UI | P1 |
| D5 | 高频切换 | 20 次来回切换 | 监听器/节点不增长；堆稳定 | UI | P1 |
| D6 | 长跑停止 | 60s 命令运行中停止 | 停止响应 < 2s；无残留进程 | UI+LOG | P0 |

### E. 功能矩阵

| ID | 场景 | 预期 | 优先级 |
|---|---|---|---|
| E1 | Goal 模式 | 自动多轮推进直到完成或上限 | P2 |
| E2 | 子 Agent / 后台委派 | 子运行独立；结果回传正确 | P2 |
| E3 | 客户端工具（向用户提问） | 问题卡片可提交；答案进入上下文 | P2 |
| E4 | MCP 工具 | 工具发现与调用成功；失败可读 | P2 |
| E5 | 附件 | 上传/下载/预览；模型可读取 | P2 |
| E6 | 上下文压缩 | 压缩事件出现在过程里；回答不丢信息 | P1 |
| E7 | 模型切换 | 会话级切换生效；不影响其他会话 | P1 |
| E8 | 工作区隔离 | 不同工作区文件工具互不可见 | P1 |
| E9 | 数据源 | MySQL/PG/SQLite/Redis 只读查询与限额 | P2 |
| E10 | 监控采集 | Prometheus/Zabbix 采集与告警闭环 | P2 |
| E11 | Wiki 检索 | 检索命中与页面读取 | P2 |
| E12 | 智能体专家 / 技能 | 选择后提示词生效 | P2 |

E 套件落地口径：E1 同时验证 `complete_goal` 停止与 `goal_max_rounds`；E2 用后台派发并等待子运行；E3 走界面发送与卡片提交；E4 使用仓库内 stdio MCP 桩；E5 附件经 API 上传、界面断言附件名；E6 用 60 条消息的真实会话避免“短摘要比原文长”；E9 仅覆盖 SQLite；E10 用本地假 Prometheus；E11 播种 Wiki 页面后走 `search_wiki`。

### F. 平台与打包

| ID | 场景 | 预期 | 优先级 |
|---|---|---|---|
| F1 | Electron dev 启动 | 窗口正常、token 注入、CSP 生效 | P1 |
| F2 | 打包产物 | `dist:dmg` 后可启动；后端随包运行 | P2 |
| F3 | 子窗口 `?session=` | 独立会话视图；不覆盖主窗口保活列表 | P1 |
| F4 | Windows 构建 | `dist:win` 产物可启动；路径/PowerShell 正常 | P2 |
| F5 | 自动更新 | 未实现（暂缓） | — |

F 套件落地口径：桌面端后端固定 8787，端口被占用时跳过，避免连接用户正在运行的客户端；通过临时 `userData` + 临时 env 文件隔离数据；F1 校验构建产物页面、CSP meta、token 注入与内置后端完整跑一轮；F3 通过 `openSessionWindow` 打开 `?session=` 子窗口，断言 sessionStorage 隔离且主窗口 localStorage 不被改写。F2 仅在存在 `webui/release/mac-arm64/*.app` 时运行（打包由用户决定）；F4 需要 Windows/Wine；F5 未实现。

### 当前落地情况（2026-11-06）

| 套件 | 结果 | 说明 |
|---|---|---|
| A | 4/4 | A1、A2、A4、A7 |
| B | 8 通过 / 6 跳过 | B1/B6/B9/B10/B11/B12/B13/B15；跳过项均需专用主机（密码/跳板/tssh/Agent/错误凭据/密钥变更） |
| C | 3 通过 / 3 跳过 | C1/C2/C3；C4/C5/C7 需要锁/磁盘/长等待环境 |
| D | 5/5 | D1、D2、D3、D4、D5 |
| E | 12/12 | E1–E12；E9 只覆盖 SQLite，E4/E10 用仓库内桩进程 |
| F | 2 通过 / 3 跳过 | F1 Electron 启动、F3 子窗口隔离；F2 需打包产物、F4 需 Windows、F5 未实现 |

测试暴露并修复的问题：
- 后端重启后 `fail_orphaned_runs` 只写事件、不写 `runs.error`，界面拿不到中断原因 → 已补写。
- 桩模型单个 error 步骤会被 SDK 重试绕过（第二次拿到下一条脚本并“成功”）→ 增加 `repeat`，失败类用例必须连重试一起失败。
- 侧栏默认只展示 5 条，批量建会话的用例需要先点「查看更多」→ UI 助手自动展开。
- `AskUserQuestionCard` 的选项 ref 在重置后仍被旧节点清理写入，切换/卸载时抛 `Cannot set properties of undefined` 并打崩页面 → 在 ref 回调内重新初始化当前题目的数组。
- MCP 工具即使声明 `readOnlyHint`，也必须把工具加入 `allowed_tools` 并开启 `trust_readonly_annotations` 才免审批（annotations 由 Server 自报，不能单独作为放行依据）。
- Electron 开发模式此前只会落到固定 userData，E2E 无法隔离真实数据 → 新增 `OPS_AGENT_USER_DATA_DIR` 覆盖；开发模式的配置文件也改为优先读 `OPS_AGENT_ENV_FILE`（与后端一致）。
- 同源窗口共享 localStorage，子窗口读取主窗口保活是正常现象；F3 改为断言“子窗口只写 sessionStorage、不改写 main 的 localStorage”。

## 4. 执行批次

1. **P0 回归（每轮改动）**：A1–A4、A7、B1–B2、B6–B7、B14、C1、C3、D6。
2. **P1（发布前）**：A5–A6、A8–A9、B3–B4、B8–B11、B13、B15、C2、C6–C8、D1–D5、E6–E8、F1、F3。
3. **P2（按需/季度）**：其余功能矩阵与打包项。

## 5. E2E 脚手架方案

### 5.1 目录

```
e2e/
  README.md                 # 如何运行、环境变量、主机矩阵配置
  config/
    hosts.example.env       # 各场景主机别名（key/password/jump/tssh/agent），按需填写
    hosts.env               # 本机真实别名（gitignore）
  fixtures/
    model-stub.mjs          # OpenAI 兼容桩模型：脚本化回答/工具调用/错误/repeat
    mcp-echo-server.mjs     # 最小 MCP stdio Server（echo，免外部依赖）
  lib/
    harness.mjs             # 隔离后端 + 独立 vite + 浏览器，提供 restartBackend/cleanup
    ui.mjs                  # Playwright 页面助手（会话、输入框、运行块、侧栏展开）
    api.mjs                 # API 助手（带 token）
    seed.py / seed.mjs      # 大会话/Wiki 播种：直接写临时库
    electron.mjs            # Electron 隔离启动（临时 userData/env、8787 端口检查）
    report.mjs              # JSON + Markdown 汇总
    util.mjs                # 端口/等待/延时
  suites/
    a-journey.mjs
    b-hosts.mjs
    c-failures.mjs
    d-scale.mjs
    e-features.mjs
    f-packaging.mjs
  run.mjs                   # 入口：--suite/--batch/--case，失败退出码非 0
```

### 5.2 隔离与数据安全
- 每次运行建临时目录 `OPS_AGENT_DATA_DIR=/tmp/ops-e2e-<时间戳>`，独立端口（8899+n），结束删除。
- 不写用户真实库；DB 断言只读临时库。
- 除显式标记的用例，所有非 GET 请求默认拦截，避免误触真实写操作。
- 真实主机用例从 `config/hosts.env` 读取别名，未配置则跳过并在报告中标注 skipped。

### 5.3 桩模型（关键）
- `model-stub.mjs` 实现 OpenAI 兼容 `POST /v1/chat/completions`（流式与非流式）：
  - 按脚本返回：纯文本、单个工具调用、同轮多个工具调用、错误码（500/429/超时）。
  - 支持按运行次数切换脚本，模拟「先工具后回答」的多轮。
- 用例通过 `OPS_AGENT_BASE_URL=http://127.0.0.1:<port>/v1` 指向桩模型，保证确定性、零成本。
- 另设 `--real-model` 子集：用真实模型跑 A1/A2 冒烟，需显式开启并限制轮次与 token。

### 5.4 断言层次
1. UI：标题、运行块、审批卡片、错误提示、滚动位置。
2. API：运行状态、事件顺序、快照内容。
3. DB：临时库中的运行/事件/审批/反馈行。
4. 日志：进程被杀、SSE 重连、认证失败等关键行。

### 5.5 运行方式
```
node e2e/run.mjs --suite a --batch p0
node e2e/run.mjs --suite b --hosts config/hosts.env
node e2e/run.mjs --suite e
node e2e/run.mjs --suite f          # 需要 8787 空闲
node e2e/run.mjs --suite a --real-model --case A1
```
CI 可选：需要 Chrome、Node ≥ 20、后端依赖；桩模型套件（A/C/D/E）可在无网络环境运行；F 需要 macOS + Electron（F2 还需要打包产物）。

### 5.6 报告
- 每个用例输出：ID、状态（passed/failed/skipped）、耗时、失败摘要（截图 + 日志尾部）。
- 汇总：Markdown（人读）+ JSON（机器），失败项置顶。

## 6. 验收口径
- P0 全部自动化且全绿后，才允许合并影响运行链路的改动。
- P1 覆盖率 ≥ 80%，未自动化项在报告中列明原因。
- 每轮回归保留报告存档（`e2e/reports/<时间戳>/`）。

## 7. 风险与前置
- 真实主机用例依赖 VPN/堡垒机状态，账号锁定或网络不通时只能 skipped；需在报告中显式标注，不能用跳过冒充通过。
- 桩模型只能覆盖协议与编排，不能替代真实模型的决策质量；真实模型冒烟必须单列。
- 打包用例需要 macOS/Windows 构建环境，Windows 侧未验证前不宣称支持。
