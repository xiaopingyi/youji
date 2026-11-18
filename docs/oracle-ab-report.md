# 甲骨文服务器长任务 A/B 对比报告

> 2026-11-16 · Qoder CLI vs YOUJI Agent · 同一模型 DeepSeek-Flash · 真实 Oracle 服务器（`shengluosai` / 159.54.173.102）

## 1. 测试设置

- 服务器：Oracle Linux 5.15，Ubuntu 20.04，4 vCPU / 24 GB。
- 模型：两端均使用 DeepSeek-Flash（Qoder CLI `DeepSeek-Flash`，YOUJI 默认 provider `deepseek-v4.1-flash-1017`）。
- Qoder：`qodercli -p -m DeepSeek-Flash --dangerously-skip-permissions`，通过本机 `ssh shengluosai` 执行只读命令。
- YOUJI：隔离后端（复制现有 provider 配置，不污染客户端数据），会话 `permission_mode=full`、`project_aliases=[shengluosai]`。
- 两个任务一致：任务 A「只读体检」；任务 B「重启前评估」。任务 B 在修复后重跑。

## 2. 任务 A：只读体检（首次对比）

| 指标 | Qoder | YOUJI |
|---|---|---|
| 结果 | 成功 | 成功 |
| 用时 | 296 s | 143 s |
| 工具调用 | 12 次 Bash（命令合并为批次） | 24 次（诊断工具 + run_shell） |
| 审批 | 0（跳过权限） | 0 |
| 失败步骤 | 0 | 2（`host` 缺失 1 次；`journalctl --grep` 不兼容 1 次） |
| 结论质量 | 结构完整，覆盖资源/24h/端口/风险 | 同等完整，额外发现 tailscaled 404 洪泛与 mihomo 订阅证书过期 |

结论：在同一 DeepSeek-Flash 下，YOUJI 不是“明显更蠢”；任务 A 反而更快、发现更深。差距集中在少数工具行为和上下文机制。

## 3. 任务 B：重启前评估（暴露出真实差距）

### 修复前（B 首次运行）

YOUJI 在读取证书目录时被 `sensitive_read` 审批卡住：

- 会话是 `permission_mode=full`
- 命令是只读：`/root/.acme.sh/acme.sh --list`、`openssl x509` 等
- 审批原因：「读取敏感内容需要确认：访问敏感文件、密钥或凭据」
- 同一时刻 Qoder 已完成整份重启评估

这不是模型问题，是策略不一致：完全访问模式已允许任意 Shell/sudo，却仍因“只读敏感路径”逐条打断。

### 修复后（B4 重跑）

| 指标 | Qoder | YOUJI（修复后） |
|---|---|---|
| 结果 | 成功 | 成功 |
| 用时 | 386 s | 307 s |
| 工具调用 | 17 次 Bash | 23 次 |
| 审批 | 0 | **0** |
| 失败/重试 | 0 | 0 |
| 输出 | 约 11.6 KB，含检查清单/验证/回滚 | 约 200 行，含竞态、自启、证书、端口与验证步骤 |

结论：修复后 YOUJI 不再因只读敏感读取被卡住，耗时和工具数接近 Qoder，且对两个已退出容器、systemd 启动竞态的分析更细。

## 4. 找到并修复的差距

### 4.1 完全访问模式仍拦截只读敏感读取

- 修复：`run_shell` / `workspace_shell` 在 `full` 模式下对 `sensitive_read` 直接放行；写操作和灾难级命令仍由后续策略拦截。
- 文件：`node/packages/worker/src/runtime.ts`

### 4.2 单主机会话漏传 host 导致一次报错

- 修复：会话只选定一台服务器时，工具参数自动补全 `host`；系统提示明确说明可省略。
- 文件：`node/packages/core-agent/src/types.ts`、`loop.ts`、`executor.ts`、`resume.ts`、`node/packages/worker/src/runtime.ts`
- 验证：`packages/core-agent/test/loop.test.ts` 新增「会话只选一台主机时自动补全 host」。

### 4.3 OOM 诊断命令在 Ubuntu 20.04 不可用

- 原命令：`journalctl -k --grep='Out of memory'`（旧 systemd 不支持）
- 修复：`journalctl -k --since '24 hours ago' --no-pager | grep -i 'out of memory' | tail -n 50`
- 文件：`node/packages/core-tools/src/builtins.ts`

### 4.4 模型传输瞬断会直接终止长任务

- 现象：一次 `fetch failed`、一次 `terminated`，均发生在模型请求阶段。
- 修复：在还没有输出正文时，对 `fetch failed / terminated / ECONNRESET / ETIMEDOUT / socket hang up` 最多重试 2 次；已有正文不重试，避免重复输出。
- 文件：`node/packages/core-agent/src/loop.ts`

### 4.5 上下文与记忆（前置改造）

- 审批恢复改用中断前完整 messages（token 预算，默认 16K）；回退时保留最近工具结果。
- 运行结束自动沉淀任务总结/环境/坑/决策；运行开始及每 6 次工具调用自动召回 FTS5 + 向量 RRF 的相关记忆。
- 详见 [agent-memory-report.md](agent-memory-report.md)。

## 5. 仍未完全对齐的地方

1. **工具粒度**：Qoder 倾向把多条命令合并成一次 Bash；YOUJI 更细，工具调用多 40%~90%，但耗时接近。可在提示中鼓励“同一目的合并只读命令”，减少往返。
2. **证书结论差异**：Qoder 用 SNI 检查 443，得到 `*.oracle.sysox.de`；YOUJI 读文件后判断为 Lucky 自签证书。实际两者都存在（带 SNI 是 ZeroSSL 通配符，不带 SNI 是 Lucky 自签）。建议在证书检查提示中强制带 `-servername`，避免误导。
3. **模型服务稳定性**：同一模型名下，Qoder 自有服务本次未中断；YOUJI 使用的第三方 provider 出现 2 次传输中断。重试已缓解“无正文时”的中断，但流式中断仍会失败。
4. **运行时 Node 版本**：本机默认 Node 变化会导致 better-sqlite3 ABI 不匹配；E2E/后端应固定 Node 22（`OPS_AGENT_NODE_BIN`）。
5. **任务总结未在本次 A/B 中触发**：为避免记忆整理消耗同一个模型桩，E2E/对比环境把整理间隔调大；真实客户端会按 30s 间隔运行，需在后续真实会话中观察。

## 5.1 任务 C：只读安全审计（第三个不同长任务）

| 指标 | Qoder | YOUJI |
|---|---|---|
| 结果 | 成功 | 成功 |
| 用时 | 399 s | 272 s |
| 工具/迭代 | 11 次 Bash，5 轮模型循环 | 18 次 run_shell，约 10 轮模型调用 |
| 上下文 | 每轮附件：技能/日期/记忆/团队/变更文件；请求消息 1→9，基础历史 4→35 | 自动召回在 0/6/12/18 次工具调用触发；prompt 21,341→37,125 tokens（预算 1M，占 3.7%），无裁剪/压缩 |
| 核心结论 | 无入侵；扫描噪音；Docker 绕过 UFW；两个成功来源 IP 待确认；root 服务风险 | 无入侵；扫描噪音；Docker 绕过 UFW；220.192.33.244 每 60 秒自动登录需确认；ubuntu NOPASSWD + RSA key 提权链；root 服务风险 |

**思路是否一致：**

- 两边都按「身份/时间 → SSH 失败与成功登录 → sudo → cron/systemd → 暴露面」推进，最终风险排序高度一致：先确认异常成功登录与密钥，再处理 Docker 端口绕过 UFW、1Panel/qBittorrent/8787 暴露、SSH 加固与 root 运行第三方代码。
- Qoder 更偏“批处理 + 结论”：11 条命令合并执行，输出更短、决策导向；YOUJI 更偏“逐项取证”：18 条命令，读到 `TTY=unknown` 的 sudo、`ubuntu` NOPASSWD 提权链、`220.192.33.244` 的自动化登录特征，覆盖更深，但更啰嗦。
- 统计口径不同导致数字差异：Qoder 7 天 7,103 次失败、303 个 IP；YOUJI 16,106 条失败类事件、387 个 IP。两边结论相同（扫描噪音、无攻击源成功登录），差异来自正则/窗口与是否计入 `Invalid user`/连接关闭。
- 证书类任务 B 中，Qoder 用 SNI 得到 `*.oracle.sysox.de`，YOUJI 读文件判断为 Lucky 自签；实际两者都存在。已加入提示：检查 HTTPS 证书必须先带 `-servername` 获取线上证书。

## 5.2 上下文处理对比

| 维度 | Qoder | YOUJI |
|---|---|---|
| 会话上下文 | 真实 loop 历史逐轮增长，5 轮请求 1→9 条消息，base history 4→35 | 全量 messages 保留，prompt 从 21k 增至 37k tokens，未触发丢弃/折叠/截断 |
| 每轮附加 | 每轮自动生成技能清单、日期变化、相关记忆、团队上下文、变更文件、@文件 | 运行开始 + 每 6 次工具调用自动召回记忆/历史/知识，合并进首个 system |
| 工具结果 | 多条命令合并成一条 Bash，减少工具往返 | 每次命令一条结果，全文保留；模型需更多轮次读取 |
| 压缩/预算 | 日志显示逐轮附件与历史增长，未观察到本地压缩阶段 | 1M token 预算，任务 C 仅用 3.7%，自动压缩未触发；累计 run tokens 258k |
| 审批恢复 | 同一 loop 内完成，权限事件不重建上下文 | 已改为缓存中断前完整 messages（16K token 预算），回退时保留最近工具结果 |
| 成本/延迟 | 工具少、上下文更紧凑，整体 399 s | 工具多、上下文更完整，整体 272 s；thinking 3,667 段，token 消耗更高 |

结论：**思路基本一致，上下文策略不同。** Qoder 用“每轮附件 + 命令批处理”做精选上下文；YOUJI 用“全量历史 + 定期召回”保证不丢证据。前者更省 token、更简洁，后者更不容易漏信息但更重。

## 6. 验证状态

- 后端：142 个测试文件、**1076 项通过**（Node 22）。
- 浏览器 E2E：A 套件 **13/13**（含记忆自动召回、记忆面板、审批恢复、长消息折叠）。
- 真实环境：Oracle 任务 A、任务 B4 均成功，修复后审批为 0。
- 运行环境：隔离后端已停止，未改动你的客户端数据库。

## 7. 结论

“同一个模型 Qoder 顺畅、YOUJI 不行”在本次实测中主要不是模型能力差异，而是：

1. 审批恢复曾丢弃工作记忆（已修）；
2. 完全访问仍对只读敏感读取审批（已修）；
3. 单主机 host 缺失、诊断命令不兼容、模型瞬断不重试（已修）；
4. 记忆不自动沉淀/召回（已修）。

修复后，YOUJI 在两个不同长任务上都能在 2.5~5 分钟内完成，审批为 0，结论深度与 Qoder 相当；剩余差异主要是工具批处理习惯、证书检查细节和第三方模型服务稳定性。
