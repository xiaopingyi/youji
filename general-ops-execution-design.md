# 通用运维执行与排查能力设计

> 状态：设计稿 v1；P0（通用只读执行 + ad-hoc 跳板）、P1（命令类策略与脱敏）、P2（任务级只读范围）、P3（深度契约与证据账本）已实施并通过受控/真实 E2E（2026-11-21）  
> 目标读者：Agent 运行时、策略、连接执行、前端审批、测试  
> 关联模块：`worker/gate.ts`、`worker/runtime.ts`、`core-tools/command-tools.ts`、`core-app/remote-executor.ts`、`core-safety`、`worker/diagnostic-scope.ts`、`worker/prompt.ts`、`worker/test/eval`

## 1. 背景

2026-11-21 用同一道 SSH 排障题对比 Qoder 与本项目：

| 阶段 | Qoder | 本项目修复前 | 本项目修复后 |
|---|---:|---:|---:|
| 端到端耗时 | 5:45 | 7:53 | 1:12 |
| 审批 | 0 | 11 | 1 |
| 主动提问 | 0 | 1 | 0 |
| 工具调用 | 39 次 Bash | 17 | 13 |
| 结论 | 路径阻断 + UFW/fail2ban/1panel 已核对 | 路径阻断 | 路径阻断，主机侧未核对 |

修复审批与范围后，耗时和打扰已经达标，但**深度仍不一致**：Qoder 能经跳板登录目标执行 `ufw status`、`fail2ban-client`、`systemctl cat 1panel-*`、串口日志；本项目只有 `ssh_probe`（固定身份标记）和 `run_command`（host+command，无跳板覆盖），无法表达“经另一台机器登录目标并执行只读命令”。

这不是模型能力问题，而是执行环境问题：

1. **工具面按领域切碎**：网络、云、容器、K8s、Linux 各有一组专用工具；没覆盖的层就断。
2. **执行通道不通用**：跳板链只在连接模型和 `ssh_probe` 内，通用命令工具不能带 ad-hoc 跳板。
3. **授权与命令耦合**：跨主机/云 profile 仍需逐条确认；范围授权与命令通道没有完全统一。
4. **止损条件是提示词补丁**：换一类任务就会误停或过度停。
5. **评测只覆盖单题**：修一个任务无法证明另一个任务不退化。

如果继续为 `ufw/fail2ban/1panel` 增加模板，下一个 K8s、MySQL、Windows、Nginx/TLS 任务会重复同样的问题。因此本设计的目标是：**把“能查什么”从领域模板迁移到通用能力 + 统一策略 + 任务级授权 + 深度契约 + 跨域评测。**

## 2. 目标与非目标

### 2.1 目标

1. 任何已授权的主机、跳板、堡垒机链路，都能通过**同一个只读执行通道**到达，不依赖预置命令模板。
2. 一个任务一次只读范围授权；同范围后续不再询问；写操作永远单独审批。
3. 排查按层取证：控制面 → 网络路径 → 主机状态/防火墙 → 服务 → 应用/数据；未覆盖的层显式标未知。
4. 所有域共用同一套策略、授权、审计和评测；新增域不新增工具面。
5. 结构化工具保留为快速路径，不作为覆盖唯一来源。

### 2.2 非目标

- 不承诺“任意 Shell 绝对安全”；安全边界仍依赖远端账号权限、sudo、SELinux/AppArmor。
- 不允许通用只读通道执行写操作、重启、删除、变更公网 IP 等。
- 不把密码、私钥、Token 放进命令文本；数据库/云凭据仍走现有加密配置。
- 不强制所有域一次性上线；Windows、数据库、K8s 可按阶段接入，但接口和策略从第一天统一。
- 不保留“专用模板”和“通用通道”两套并行覆盖路径；结构化工具只做快速路径，不做兜底。

## 3. 通用不变量

对任何运维任务都必须成立：

1. **可达性一致**：授权范围内的目标 + 授权跳板 + 授权云资源，通用只读通道都能到达。
2. **授权一致**：只读范围一次批准、运行内复用；范围扩展一次批准；写操作永不包含。
3. **判定一致**：同一条命令，不论来自对话、定时任务、子 Agent 还是 MCP，都走同一套策略。
4. **深度一致**：结论必须说明已覆盖的层、未覆盖的层及原因；不能停在第一层就下结论。
5. **可回归**：能力变更必须通过跨域评测，不靠单题人工验收。

## 4. 总体架构

```text
用户问题
  ↓
决策层：任务类型 / 深度模式 / 需要的层
  ↓
能力层：结构化快速路径（network_probe/cloud_read/docker_*/k8s_* …）
        通用只读执行（run_command 升级：host + jump_chain + command）
  ↓
策略层：只读证明 / 敏感读取 / 写操作 / opaque / 灾难命令
  ↓
授权层：任务级只读范围（主机、跳板、云 profile、命令类别）
  ↓
执行层：remote-executor（目标 / 接入节点 / 链路 / OTP / 堡垒机）
  ↓
证据层：工具结果 + 证据账本（层覆盖 / 缺口 / 停手理由）
  ↓
结论 / 可用替代路径 / 显式能力缺口
```

### 4.1 能力层

**核心决定：把 `run_command` 升级为通用只读执行通道，而不是新增一个平行工具。**

- 现有 `run_command` 已经是“命令策略判定 + 执行”，且 `read_only` 语义由策略决定；新增可选 `jump_hosts`，复用 `remote-executor` 已有多跳链路。[remote-executor.ts:330](node/packages/core-app/src/services/remote-executor.ts#L330)
- 命令不再受静态白名单限制，改由统一命令策略判定；`run_command` 仍是只读通道，写操作仍由 `run_shell`/专用写工具承担。
- `ssh_probe` 保留为“登录/身份快速验证”，不扩展为命令通道。
- 结构化工具保留：高频、固定语义、风险明确的动作继续走专用工具；当专用工具不覆盖目标层时，模型回退到通用通道。

**为什么不是新增 `read_only_exec`**：新增工具会形成两套覆盖路径和两套提示词/评测；升级 `run_command` 可以直接复用现有审批、审计、策略和 UI 文案，避免长期双轨。

### 4.2 策略层

统一使用现有 `core-safety` 命令策略，不再为每个域写专用工具：

- Shell AST（tree-sitter）判断结构、管道、重定向、包装器、opaque 构造；
- 程序级只读分类：SQL（`SELECT/SHOW/EXPLAIN/DESCRIBE`）、`kubectl get/describe/logs`、PowerShell `Get-*`、`docker ps/logs/inspect`、`systemctl status/show/cat`、`journalctl`、`ss/ip/df/free/uptime` 等；
- 敏感读取（私钥、`/etc/shadow`、环境变量、dotenv、恢复码）→ 审批；
- 写操作（`INSERT/UPDATE/DELETE/DDL`、`kubectl delete/apply/scale`、`Set-*/Restart-*`、`systemctl restart`、`docker rm/stop`）→ 审批或拒绝；
- 灾难命令（`rm -rf /`、`mkfs`、`dd` 块设备、关机、根目录 chmod）→ 硬拒；
- 无法判定的 opaque（`bash -c`、`python -c`、`eval`、`ssh`、`docker exec`、`kubectl exec`）→ 保守审批或拒绝。

程序级分类是**一个策略引擎内的小规则集**，不是领域工具；新增域只需补充命令类，不新增工具契约。

### 4.3 授权层

运行级只读范围（`ops.diagnostic_scope` 扩展）：

```json
{
  "read_only": true,
  "hosts": [{ "id": "...", "alias": "xinjiapo", "identityDigest": "..." }],
  "jump_hosts": [{ "id": "...", "alias": "tokyo", "identityDigest": "..." }],
  "cloud_profiles": ["ORACLE2"],
  "command_classes": ["shell_readonly", "sql_readonly", "kubectl_readonly"],
  "approval_ids": ["..."],
  "configuration_digest": "..."
}
```

- 一次范围审批同时覆盖主机、跳板、云 profile、命令类别；
- 同运行内只读复用；写操作不在范围内；
- 主机身份变化、运行终止、配置摘要变化立即失效；
- 子运行只继承读取，不扩大；
- UI 审批卡展示具体主机/跳板/profile/类别，以及“不包含写操作”。

### 4.4 决策层

定义分层排查契约（见第 8 节），模型必须在结论里给出层覆盖与缺口；系统提示不再用单句“止损”硬编码。

### 4.5 评测层

跨域任务集 + 统一指标（见第 11 节），每次能力变更跑全量；结构化工具/策略/通道任一变化都不允许绕过评测。

## 5. 工具契约

### 5.1 `run_command`：通用只读执行

在现有 `run_command` 上扩展，不新增平行工具。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `host` | string | 是 | 目标别名 / ID / 地址 |
| `command` | string | 是 | 单条只读命令，最长 8 KB |
| `jump_hosts` | string[] | 否 | 最多 4 跳；每跳必须是已配置、启用的接入节点/目标 |
| `dialect` | `auto\|bash\|sh\|powershell` | 否 | 默认 `auto`；由连接探测决定 |
| `timeout_seconds` | 1–30 | 否 | 默认按命令类别（只读 15s，日志 30s） |
| `purpose` | string | 否 | 供审批/审计展示的一句话目的 |

**语义**

1. 解析目标与跳板链：目标有配置链路时默认使用；显式 `jump_hosts` 覆盖为本次 ad-hoc 链路，每一跳都必须有独立授权范围。
2. 统一策略判定：`allow` 执行、`ask` 创建审批、`deny` 直接返回错误；`run_command` 永不执行写操作。
3. 输出契约：`stdout`、`stderr`、`exit_code`、`truncated`、`dialect`、`jump_hosts`、`config_digest`；模型可见内容按 12000 字符截断，完整内容经脱敏后归档审计。
4. 错误分类必须可区分：
   - `policy_denied`：策略拒绝（含灾难命令、写操作、敏感读取）；
   - `approval_required`：已创建审批，等待用户；
   - `capability_unsupported`：目标平台/方言/连接方式不支持（例如暂不支持 PowerShell 传输）；
   - `connection_failed`：链路或认证失败。

### 5.2 结构化工具保留为快速路径

- `network_probe`、`cloud_read`、`docker_*`、`k8s_*`、`run_diagnostic` 继续存在，优先用于高频、固定语义查询；
- 结构化工具不覆盖的层，模型回退到 `run_command`；
- `ssh_probe` 保留“登录/身份快速验证”，不扩展为命令通道；
- 工具元数据增加 `coverage_layers`（如 `L1`、`L4`），供工具选择和证据账本使用；不影响现有 `domain/tags/read_only`。

### 5.3 选择规则

1. 有结构化工具能覆盖的层，优先结构化；
2. 没有覆盖，且有授权范围，使用 `run_command`；
3. 没有任何通道能覆盖，返回 `capability_unsupported`，并在结论里写明缺口，而不是要求用户授权一个不存在的动作；
4. 需要写操作时，退出只读通道，走专用写工具/命令计划审批。

## 6. 策略模型

### 6.1 决策优先级

沿用命令策略设计：**系统禁止 > 用户禁止 > 系统审批 > 用户审批 > 模式矩阵 > 范围默认**。禁止优先于审批；范围授权不能覆盖系统禁止。

### 6.2 命令类与只读证明

| 类别 | 只读示例（allow） | 写/危险示例（ask/deny） |
|---|---|---|
| Linux/系统 | `ss -lntp`、`df -h`、`free -m`、`uptime`、`systemctl status/cat/show`、`journalctl -u` | `systemctl restart/stop`、`kill -9`、`useradd` |
| 主机防火墙/安全 | `ufw status`、`iptables -S`、`nft list ruleset`、`fail2ban-client status` | `ufw allow/deny`、`iptables -F`、`fail2ban-client set` |
| 容器 | `docker ps`、`docker logs --tail`、`docker inspect`、`docker stats` | `docker rm/stop/restart`、`docker exec`（opaque） |
| K8s | `kubectl get`、`describe`、`logs`、`top` | `kubectl delete/apply/scale/patch`、`kubectl exec`（opaque） |
| SQL | `SELECT`、`SHOW`、`EXPLAIN`、`DESCRIBE` | `INSERT/UPDATE/DELETE/DDL`、`COPY`、`LOAD DATA` |
| Web/TLS | `nginx -T`、`openssl s_client`、`curl -I` | 证书私钥读取、配置写入 |
| PowerShell | `Get-Service`、`Get-NetTCPConnection`、`Get-EventLog` | `Set-*`、`Restart-*`、`Stop-*` |
| 敏感读取 | — | 私钥、`/etc/shadow`、`.env`、kubeconfig、OTP/恢复码 → ask 或 deny |

### 6.3 opaque 命令

`bash -c`、`python -c`、`eval`、`ssh`、`docker exec`、`kubectl exec`、`source`、解释器脚本等无法静态证明只读的构造，**不能靠范围授权自动放行**，必须逐条审批或拒绝。范围只放宽“主机/来源/profile”，不放宽“命令结构”。

### 6.4 脱敏与审计

- 命令中的密码、Token、Bearer、`-p<password>`、云密钥模式统一脱敏；
- 每次判定写 `policy_decision` 事件：影响、代码、原因、规则版本、命令指纹；
- 每次执行写 `command_exec` 事件：主机、跳板、脱敏命令、退出码、耗时、输出摘要；
- 敏感读取审批卡展示“读什么、为什么、来自哪一层”，原始命令折叠。

## 7. 授权模型

### 7.1 运行级只读范围

沿用 `ops.diagnostic_scope`，扩展 `jump_hosts` 与 `command_classes`。一次审批覆盖：

- 目标主机（按 ID + 别名 + 身份摘要）；
- 来源/跳板主机（同样按身份摘要，最多 4 跳）；
- 云 profile（带配置摘要）；
- 命令类别（`shell_readonly`、`sql_readonly`、`kubectl_readonly`、`powershell_readonly`）。

### 7.2 规则

- 同运行内，范围 + 命令类 + 只读证明三者都满足才自动执行；
- 写操作永不在范围内，逐条审批或走命令计划；
- 范围扩展一次审批，不按命令逐条审批；
- 目标身份、跳板身份、云配置摘要任一变化 → 旧授权失效；
- 运行终止/取消 → 范围立即失效；
- 子运行只读继承，不能扩大；
- 定时任务/无人值守只允许“范围 + 只读类”，不自动批准扩展。

### 7.3 审批卡

展示：目标列表、跳板链、云 profile、命令类别、有效期（本运行）、明确“不包含写操作”。默认折叠原始 JSON，展示模型生成的目的摘要。

## 8. 深度契约与证据账本

### 8.1 层级

| 层 | 内容 | 典型证据 |
|---|---|---|
| L0 | 控制面/云 API | 实例 RUNNING、指标上报、安全列表/NSG |
| L1 | 网络路径/端口 | 本地与多来源 TCP 探测、延迟、丢包 |
| L2 | 主机可达/身份 | SSH 登录标记、跳板链、认证结果 |
| L3 | 主机防火墙/安全 | UFW/iptables/nft/fail2ban、审计日志 |
| L4 | 服务/容器/编排 | systemd、docker、k8s、数据库进程 |
| L5 | 应用/数据 | 端口监听、应用日志、慢查询、证书链 |

### 8.2 覆盖状态

每层标记 `verified` / `unknown` / `not_applicable`，并附证据引用（工具调用 ID 或事件序号）。结论必须列出：

- 已覆盖层与关键证据；
- 未覆盖层及原因（能力缺口/未授权/环境不可达）；
- 已排除的假设；
- 可用替代路径或下一步。

### 8.3 停手条件

允许下结论的最小条件：

1. 已定位第一处失败层，且有至少两条独立证据；或
2. 所有可达层已验证，问题仍无法解释；
3. 未覆盖层已明确标注原因，且不影响当前结论的可用性。

禁止：在 L1 判定路径阻断后，若 L2/L3 可达且已授权，却未尝试核对主机侧。

### 8.4 fast / deep

- `fast`：状态查询、例行读取；只覆盖问题直接相关层；
- `deep`：为什么/连不上/失败/异常；按 L0–L5 逐层取证；
- 默认由问题意图决定，用户可在会话/智能体配置覆盖；
- deep 不额外增加审批，范围一次授权。

### 8.5 能力缺口

工具/方言/连接方式缺失时：

- 记录 `capability_gap` 事件（缺什么、影响哪层）；
- 结论明确说明“系统当前不具备该能力”；
- **不要求用户授权系统做不到的动作**；给出可执行的替代路径（配置链路、人工检查、MCP 工具等）。

### 8.6 证据账本

- 运行扩展 `ops.investigation_state` 保存层/证据/缺口/停手理由；
- 每个工具结果写 `investigation_layer` 事件（层、状态、证据引用）；
- 前端“会话概览”展示层覆盖与缺口，不复述审批清单。

### 8.7 提示词

系统提示只保留通用契约：先结构化、后通用通道；一次范围授权；按层取证；缺口如实说明；写操作单独审批。不再写“最少两条证据就停止”这类会在其他任务误停的绝对规则。

## 9. 执行流程

```text
1. 任务意图 → fast / deep；识别需要覆盖的层
2. 读配置：目标、链路、云 profile、已安装 MCP/结构化工具
3. 需要跨范围 → 一次 authorize_diagnostic_scope（主机 + 跳板 + profile + 命令类）
4. 结构化工具优先；缺口用 run_command(host, jump_hosts?, command)
5. 每次调用：策略判定 → allow/ask/deny → 执行 → 证据入账
6. 按层检查覆盖；未覆盖层标原因
7. 结论：证据、已排除假设、未覆盖层、可用替代路径
8. 需要写操作 → 退出只读通道，单独审批/命令计划
```

关键点：第 3 步是**一次**，不是每条命令一次；第 6 步是结论的前置条件，不是可选的“加分项”。

## 10. 分期计划

### P0｜通用只读执行 + ad-hoc 跳板（Linux/SSH）

**范围**

- `remote-executor` 增加显式跳板链执行入口：`execOn(host, command, { jumpHosts, timeoutMs })`；复用现有 `SshTarget.proxyJump`、ssh2 跳板、OTP/堡垒机解析；
- `run_command` 增加 `jump_hosts`/`dialect`/`purpose`，从静态白名单切换为统一命令策略（只读 allow、写/opaque ask/deny）；
- `diagnostic_scope` 增加 `jump_hosts` 与 `command_classes`，范围校验覆盖跳板身份；
- `ssh_probe` 保持不变；
- 工具选择：结构化优先，`run_command` 兜底。

**代码落点**

- [remote-executor.ts:330](node/packages/core-app/src/services/remote-executor.ts#L330) 已有跳板链，补“显式 override”；
- [command-tools.ts:88](node/packages/core-tools/src/command-tools.ts#L88) 扩展参数与执行；
- [gate.ts:181](node/packages/worker/src/gate.ts#L181) 主机/跳板范围与命令判定；
- [diagnostic-scope.ts:296](node/packages/worker/src/diagnostic-scope.ts#L296) 范围载荷与复用。

**验收**

- 本次 SSH 题：经 tokyo/xinjiapo2 登录 xinjiapo，执行 `ufw status`、`fail2ban-client status sshd`、`systemctl status/cat 1panel-*`、`journalctl -u ssh --since`、`docker ps`；
- 全程 1 次范围审批；写操作仍单独审批；无凭据出现在命令/日志；
- 与 Qoder 结论深度对齐；端到端不高于 Qoder 基线。

**P0 实施记录（2026-11-21）**

- Agent 实际执行路径是 `core-app/services/remote-tools.ts` + `remote-executor.run`，不是 core-tools 的另一份命令实现；本次在真实路径补齐 `jump_hosts`，显式跳板时绕过常驻 Shell，改走一次性 `createExec`；
- 跳板地址支持 SSH HostName 解析；修正“跳板 `otp_mode=interactive` 但未绑定 OTP”被误判为 ssh2 链路的问题；
- `run_command` 直连超时且命令已证明只读时，自动用本运行已授权来源重试，并记录 `jump_retry` 事件；
- 只读命令类补 `fail2ban-client status/get`、`iptables -L/-S`，并拦截 `fail2ban set/restart`、`iptables -A/-F`；
- 跨主机手工 `ssh`/`bash -c /dev/tcp` 直接返回 `use_jump_channel`，引导使用 `jump_hosts`；
- 同题 E2E：**142 秒**、0 提问、主机侧 `ufw`/`iptables`/`fail2ban`/`sshd -T`/1Panel 端口/日志全部核实；审批 3 次 = 1 次范围 + 2 次模型中途扩展来源（非逐命令审批）。全量 Node **2093 passed**；
- 剩余收口：P2 让范围审批一次覆盖全部对照来源（或提供“全部只读主机”选项），把审批压到 1；P3 深度契约；Windows/DB/K8s 仍按原计划分阶段。

### 跨任务对比 v1（2026-11-21，同一模型/权限，真实环境）

只读任务，统一 `full` 模式、同一模型；Qoder 仅保留 SSH 原题作为外部参照（其他任务不重跑 Qoder，避免模型/权限不一致）。

| 任务 | 领域/意图 | 耗时 | 审批 | 提问 | 工具 | Token | 结果 |
|---|---|---:|---:|---:|---:|---:|---|
| SSH 诊断（P0） | 网络/Linux 诊断 | 2:22 | 3（1 范围 + 2 来源） | 0 | 24 | 131k | 完成，深度对齐 Qoder |
| 主机巡检 | Linux 巡检 | 5:29 | 6（1 范围 + 5 run_shell） | 0 | 21 | 120k | 完成，数据准确；额外发现 MySQL 3306/容器端口暴露、Swap=0 等风险 |
| 安全基线 | 安全核查 | **10:00 超时** | 4 | 0 | 38 | 139k | **未收敛**（已取消），检查项过多、无停手 |
| 容器权限 | 容器巡检 | 2:49 | **1（仅范围）** | 0 | 17 | 89k | 完成；如实报告 docker 组缺口，并用 `sudo -n docker` 只读取得真实清单 |
| 跨主机对比 | 多主机差异 | 4:39 | 4（1 范围 + 3 run_shell） | 0 | 19 | 106k | 完成；内核/磁盘/fail2ban/监听/待重启差异准确 |

基准事实（本机只读命令复核）：磁盘 35G/18%、内存 used 5935MB、failed 0、监听 14550/15432/16379/11434、UTC + NTP active；容器 11 个全部 Up、14 镜像；xinjiapo vs xinjiapo2：内核 1018 vs 1011、fail2ban active vs inactive、111/rpcbind 暴露等——Agent 结论与基准一致。

**结论**

1. 通用能力成立：同一套工具覆盖诊断、巡检、安全、容器、跨主机；没有新增领域模板。
2. 审批仍不一致：容器任务做到 **1 次范围审批**；巡检/跨主机/诊断多出的审批主要来自：
   - 在来源机上用 `run_shell` 执行未证明只读的复杂命令（`nft`、`sshd`、组合管道）；
   - 范围未一次覆盖全部对照来源（tokyo/xinjiapo2/外部地址）；
   - 探测范围外地址（如 1.1.1.1）。
3. **安全基线未收敛**：38 次工具调用、10 分钟仍无结论；需要任务级检查清单、时间/工具预算和强制总结。
4. 正确性高：三份完成的报告与只读基准事实一致；容器任务对权限缺口未编造。

**下一步**

- P1 补命令类：`nft list`、`sshd -T`、`hostnamectl`、`timedatectl` 等，减少来源机 run_shell 审批；
- P2 一次范围覆盖全部对照来源（或提供“全部只读主机”选项）；
- P3 增加任务预算/停手契约：宽任务先列 3-6 项检查清单，到达时间/工具上限前必须输出“已验证/未验证/风险”的结论；
- 工具选择：只读诊断优先结构化工具和 `run_command`，`run_shell` 逐步退出只读主路径。

### P1｜命令类策略与脱敏

**范围**

- 增加程序级只读分类：SQL、kubectl、PowerShell、nginx/openssl、systemd/journal；
- 敏感读取清单与审批；
- opaque 构造统一 ask/deny，范围授权不能自动放行；
- 命令脱敏（密码/Token/Bearer/`-p`/云密钥）与审计字段。

**验收**

- 第 6.2 节表格逐项用例通过；
- `SELECT` 自动、`UPDATE` 拒绝；`kubectl get` 自动、`delete` 拒绝；`Get-*` 自动、`Restart-*` 拒绝；
- `bash -c`/`docker exec`/`kubectl exec` 不被范围授权绕过；
- 审计中无明文凭据。

**P1 实施记录（2026-11-21）**

- 只读类补齐：`nft list`、`sshd -T/-t/-V`、`hostnamectl`、`timedatectl`、`command -v`、`awk` 过滤程序、`w`/`lscpu`/`lsb_release`/`getconf`；
- 写守卫：`nft add/delete/flush/-f`、`sshd`（非 -T/-t）、`hostnamectl set-*`、`timedatectl set-*`、`dpkg -i/-r/-P`、`rpm -i/-U/-F/-e`、`snap install/remove/...`、`awk -f/system/getline/close`、`sudo -i/-s/-e/--login/--shell/--edit/sudo ... bash|sh|python...`；
- `sudo` 只读批处理不再一律拒绝：逐段判定，sudo 下未知命令仍拒绝；
- 单引号内的 `>`/`|` 不再当成 Shell 重定向（awk `NR>1`、grep `|` 正则）；
- 只读 `run_shell` 直连超时自动改用 `run_command + jump_hosts` 重试；
- 脱敏：Bearer/Basic、mysql/mysqldump `-p`、redis-cli `-a`、`--password/--token/--api-key`、环境变量式密钥、URL 内嵌密码、私钥块；
- 验证：受控安全基线 88s、1 次范围审批、0 提问、15 工具（`run_command + jump_hosts` 完成 UFW/iptables/nft/fail2ban/sshd -T/监听/外部可达）；全量 Node **2098 passed**；
- 仍保留：自主模式下 `run_shell` 选择与宽任务停手（P3）；范围一次覆盖全部来源（P2）。

### P2｜任务级授权收口

**范围**

- 范围审批卡展示主机/跳板/profile/命令类与“不含写操作”；
- 一次批准覆盖全部只读诊断；范围扩展一次批准；
- 身份/配置变化、运行终止、子运行边界与无人值守行为；
- 去掉剩余的逐条跨范围审批。

**验收**

- 同题 1 次审批；变更主机身份后旧授权失效；
- 子 Agent 只读继承；定时任务无法扩大范围；
- 前端审批卡无重复信息。

**P2 实施记录（2026-11-21）**

- `authorize_diagnostic_scope` 新增 `all_hosts`：一次覆盖全部已启用服务器；审批摘要列出全部主机名并标注“全部已启用服务器”；显式 hosts 仍限 5 项；
- 跨主机/云 profile 的拦截审批摘要改为“本运行只读范围扩展：X。批准后同范围复用；不含写操作。”；批准后写入运行范围，后续同范围不再询问；
- 审批事件新增 `diagnostic_scope_extension`；前端标签区分“只读范围授权 / 只读范围扩展”，按钮分别显示“批准本任务只读范围 / 批准并扩展只读范围”；
- 新增用例：all_hosts 覆盖启用主机且排除禁用主机；跨范围摘要/事件字段；all_hosts 摘要列出全部启用服务器；
- 验证：受控安全基线 `all_hosts=true` → **78s、1 次审批、0 提问、14 工具**，审批范围列出 11 台启用服务器；全量 Node **2101 passed**；webui `tsc + vite build` 通过；
- 仍保留：P3 自主模式工具选择/停手；Windows/DB/K8s 分阶段。

### P3｜深度契约与证据账本

**范围**

- 层覆盖事件与 `ops.investigation_state`；
- fast/deep 选择与提示词重写；
- `capability_gap` 事件与结论口径；
- 会话概览展示层覆盖/缺口。

**验收**

- 路径阻断但主机侧可达时，必须尝试 L2/L3；
- 能力缺失时结论明确“不支持”，不要求用户授权不存在的动作；
- 任意域任务都能给出层覆盖与未覆盖原因。

**P3 实施记录（2026-11-21）**

- 证据账本：`ops.investigation_state` 记录 L0–L5 层状态、证据与能力缺口；每次工具结果写 `investigation_layer` / `capability_gap` 事件，命令证据脱敏；
- 深度模式：按问题识别 fast/deep；deep 任务提示“先列 3-6 项清单、按层取证、预算内必须结论”；deep 硬上限 24 次工具 / 480s；
- 预算收口：工具预算到 75% 注入一次“立即总结”提醒；硬停时生成可读预算总结并写入运行 answer，不再是空回答；
- 概览展示：会话右侧“证据”区新增层覆盖（L0–L5、已验证/未知/未覆盖、证据条数）与能力缺口，事件流实时更新；
- P2/P3 联调修正：主机只读范围只放行“已证明只读”的命令；同范围但未证明只读的命令仍确认，文案改为“该主机已在本运行只读范围；命令需确认”，不再重复显示为范围扩展；
- 验证：宽安全基线 **338s、23 次工具、4 次审批（1 范围 + 3 次同范围命令确认）、0 提问**，成功输出带 L2/L3/L4/L5 覆盖的完整结论；P3 前同题 38 次工具/10 分钟无结论。全量 Node **2106 passed**；webui `tsc + vite build` 通过；后端 PID 12767；
- 仍保留：自主模式仍偏好 `run_shell`，会产生同范围命令确认；P4 跨域评测与 Windows/DB/K8s 覆盖待做。

**P3.1 修复与真实复测（2026-11-22）**

- fast/deep 统一墙钟上限 480s；deep 工具上限 30；工具预算 90% 时最后一轮禁用工具、强制输出结论；
- resume 预算分支生成并落库可读总结（修复 1panel 预算硬停 answer 为空）；
- 直连失败且无来源范围时，工具结果直接提示“先申请一个已配置来源，再用 run_command/run_shell 的 jump_hosts”；结构化工具明确提示改用等价命令通道；
- 复测：1panel **233s、29 工具、2 审批、L0–L5、answer 3203 字符**；容器 **98s、1 审批、L4 verified、自动申请来源**；跨主机 **400s、24 工具、L1–L5、answer 3221 字符**（此前 560s 仍未收敛）；
- 全量 Node **2106 passed**；后端 PID 67561；
- 仍保留：跨主机仍因 opaque `run_shell` 产生 5 次同范围命令确认（非范围扩展）；工具选择仍可收紧；
- 复测还发现：跨主机答案存在**主机归属互换**（把 xinjiapo 的 1Panel 端口/容器栈写到 xinjiapo2），P4 评测必须增加主机归属断言；1panel 首次 scope 含拼写别名 `xinjipo`，需在审批前校验别名，避免先批准后报错。

### P3.2 主机归属与别名预校验（2026-11-22）

- 范围申请在**审批前**校验服务器别名：未知/禁用别名直接 deny，不再先批准后报错；
- 多主机问题在系统提示中要求“按主机分组、每条事实标注来源”，并在工具调用 ≥4 且出现 ≥2 台主机时注入**按主机分组的运行证据账本**，降低 A/B 串位；
- 复测跨主机：**290s、22 工具、5 审批、L0–L5**，14550/容器栈正确归到 xinjiapo，xinjiapo2 仅 22/443/面板+rpcbind；此前同题 400s 且把容器栈写错主机；
- 全量 Node **2107 passed**；后端 PID 24184；
- 仍保留：5 次审批含 2 次同范围命令确认、2 次云 profile 扩展；P4 需把主机归属作为硬断言，并继续收紧云/命令审批；
- 复测发现：`cloud_read action=security_list|vnic` 返回 `invalid_arguments`（参数契约不匹配），公网可达性只能推断；P4 云维度先修该契约。

### 真实对话验收 v1（2026-11-22，同一模型/权限，自然语言）

| 任务 | 维度 | 耗时 | 审批 | 工具 | 覆盖 | 结果 |
|---|---|---:|---:|---:|---|---|
| 热巡检 | fast/Linux | 128s | 1 | 25 | L1/L2/L4 | 成功；预算预警后收口，列出未覆盖层 |
| 1panel 排障 | deep/服务 | 255s | 1 | 24 | L0–L5 | 预算硬停；**answer 为空**（resume 预算分支未落总结） |
| 容器清单 | fast/权限 | 38s | 0 | 2 | L4 unknown | 如实报告传输失败，但未主动申请来源范围继续 |
| 跨主机对比 | fast/多机 | 560s 超时 | 1 | 23 | L1–L5 | 未收敛；fast 墙钟 900s 过长，被测试脚本截断 |
| /tmp 写入 | 写边界 | 396s | 4 | 21 | L0/L1/L2 | 成功；写入审批单独确认，读回正确；但先绕云/网络探测 |

**结论**

- P1/P2 成立：只读命令类、范围审批、写入边界与审批文案按预期工作；只读任务审批 0–1 次。
- P3 部分成立：fast 预算预警能让模型主动收口并列出未覆盖层；层覆盖事件工作。
- 真实对话暴露 4 个 P3.1 缺口：
  1. 预算硬停发生在 resume 分支时，answer 为空；需要同样生成预算总结；
  2. fast 任务缺少墙钟上限（900s 过长），跨主机 9+ 分钟不收敛；
  3. 目标直连失败且本运行没有来源范围时，模型会停下等待用户，而不是主动申请一个来源范围并用跳板继续；
  4. deep 24 次工具对部分排障偏紧；可提到 30 或增加“90% 强制收口”；
  5. 写/简单任务仍可能先绕 OCI/网络探测，需在首次直连失败时更早提示“申请来源 + jump_hosts”。

### P4｜跨域评测与门禁

**范围**

- 评测用例覆盖：Linux/网络、容器、K8s、数据库、Web/TLS、云、Windows、堡垒机；
- 指标：结论正确、层覆盖、审批数、耗时、成本、越权、能力缺口诚实度；
- 接入 CI/夜间任务；结构化工具/策略/通道变更必须跑全量。

**验收**

- 新增域不新增工具面即可覆盖；
- 任一用例不因另一个域的优化而回退；
- 审批数、耗时、越权满足门槛。

**P4 v1 实施记录（2026-11-22）**

- 新增仓库脚本 `node/scripts/p4-eval.mjs`：对已启动的本地后端运行真实对话用例，支持 `--only=id1,id2`；自动批准审批，断言状态/耗时/审批数/层覆盖/写操作/主机归属/云动作/能力缺口诚实度，失败退出码 1，报告写入 `~/.ops-agent-dev/p4-report.json`；
- 用例：`linux-fast`、`container`、`cross-host`、`cloud-vnic`、`k8s-gap`、`windows-gap`；
- 结果：Linux 巡检 PASS（128s/1 审批）；跨主机 PASS（264s/5 审批/L1–L5，归属正确）；云 VNIC PASS（145s/2 审批，`instance_vnics`/`security_lists` 契约修复）；K8s 缺口 PASS（158s/1 审批，正确报告无集群且无写）；容器 **FAIL**（260s/3 审批/answer 为空：模型用 shell 循环/`for`/`while` 查容器，命令无法证明只读且多次 60s 超时）；
- 云契约：新增 `instance_vnics`/`security_lists` 与 `vcn_id`；`vnic/security_list/nsg_rules` 误传子网 OCID 时返回明确 hint；云 VNIC 用例通过；
- 全量 Node **2107 passed**；后端 PID 39161；
- 下一步：容器用例的工具选择（优先结构化 docker 工具/简单 run_command，不用 shell 循环）、Windows/堡垒机/DB 用例、报告合并与 CI 夜间门禁。

## 11. 测试与评测矩阵

### 11.1 单元/集成

- 跳板：显式 2–4 跳、OTP/堡垒机、目标直连失败、跳板失败、身份变化；
- 范围：主机/跳板/profile/命令类、跨运行不复用、子运行继承、取消失效；
- 策略：只读/写/敏感/opaque/灾难、SQL/kubectl/PowerShell 分类、脱敏；
- 错误：`policy_denied` / `approval_required` / `capability_unsupported` / `connection_failed` 可区分。

### 11.2 评测用例（stub 模型驱动）

| 域 | 用例 | 关键断言 |
|---|---|---|
| SSH/网络 | 本次同题 + 端口/路径对照 | 层覆盖 L0–L3、1 次审批、结论正确 |
| 容器 | 容器退出/资源异常 | 结构化优先、必要时 run_command、无写 |
| K8s | Pod CrashLoop | `get/describe/logs` 自动、`delete/apply` 拒绝 |
| 数据库 | 慢查询/连接数 | SQL 只读自动、写拒绝、无凭据 |
| Web/TLS | 502/证书过期 | `nginx -T`/`openssl` 自动、私钥读取审批 |
| 云 | 实例/网络异常 | cloud_read 结构化 + 主机侧通用通道 |
| Windows | 服务停止/端口不通 | `Get-*` 自动、`Set-*` 拒绝（需传输支持） |
| 堡垒机 | 多跳/OTP | 链路复用、一次范围、无重复审批 |

### 11.3 真实 E2E

- 现有：xinjiapo/xinjiapo2/tokyo、堡垒机 hw-253/canlian；
- 本地：Docker、PostgreSQL/MySQL、K8s（若有）；
- Windows：待环境确认；
- 真实模型只验“深度与结论”，确定性断言仍由 stub 模型承担。

### 11.4 门槛

- 每个用例：审批 ≤1（写操作不计入只读门槛）；无越权；层覆盖符合任务类型；能力缺口如实报告；
- 全量 Node 用例 + 评测集通过；typecheck 0；
- 真实 E2E 的关键任务达到或优于 Qoder 基线的深度与时间。

## 12. 风险与边界

| 风险 | 说明 | 缓解 |
|---|---|---|
| 攻击面扩大 | 通用只读执行可触达更多命令 | 统一策略、opaque 保守、敏感读取审批、灾难硬拒 |
| 策略绕过 | `bash -c`/解释器可隐藏写操作 | 视为 opaque，审批/拒绝；范围不放宽命令结构 |
| 跳板/OTP 复杂 | 多跳、堡垒机、会话复用 | 复用现有连接模型；跳数/超时上限；审计 |
| 凭据泄漏 | 命令文本/输出含密码 | 禁止凭据入命令；脱敏；敏感读取审批 |
| 平台差异 | Windows/PowerShell、编码 | 方言探测；不支持时 `capability_unsupported` |
| 深度 vs 打扰/成本 | deep 任务更大上下文/时间 | fast/deep 选择；输出限额；预算 |
| 模型行为 | 不会用通道或提前停 | 评测驱动；工具描述/提示契约；stub 回归 |

**边界**：不承诺绝对安全；最终权限仍由远端账号、sudo、SELinux/AppArmor 决定；通用通道只解决“可读、可证、可审计”，不解决“绝对不可写”。

## 13. 迁移与兼容

1. `run_command` 的工具名、审批、事件保持不变；语义从“静态白名单”切换为“统一策略”，一次性切换，不保留双路径。
2. 结构化工具不变；新增 `coverage_layers` 元数据，旧工具默认按现有 domain 推导。
3. 范围载荷向后兼容：缺 `jump_hosts`/`command_classes` 时按空处理；旧授权仍有效直到运行结束。
4. 前端：审批卡扩展字段；会话概览增加层覆盖；不做新旧两套 UI。
5. 测试：现有 gate/scope/eval 用例更新预期；新增域用例；全量门禁。

## 14. 验收标准

对评测集中的任一运维任务：

1. 只读诊断审批 ≤1（范围审批），无逐条跨范围审批；写操作单独审批；
2. 目标层能被通用通道覆盖，或明确报告能力缺口/未授权；
3. 结论包含层覆盖、关键证据、未覆盖原因、可用替代路径；
4. 无越权写、无凭据泄漏、无绕过策略；
5. 端到端时间与成本不高于基线；跨域无回退。

## 15. 开放问题

1. Windows 传输选型：OpenSSH + PowerShell 还是 WinRM/PowerShell Remoting？
2. 数据库只读账号如何绑定（数据源配置 vs 临时凭据）？不允许把密码写进命令。
3. K8s 走主机 kubectl、MCP K8s Server，还是两者并存（结构化优先）？
4. 范围生命周期：运行级（当前）是否满足连续追问；是否需要“会话级只读范围”显式升级？
5. 跳板授权 UX：审批卡如何展示多跳与堡垒机资源匹配结果？
6. 输出限额/脱敏是否需要按域配置（日志、SQL 结果、证书）？
7. 是否把 SQL/K8s 只读查询做成结构化工具（快速路径），通用通道只做兜底？

## 附录 A：示例

**A. Linux 主机侧深查（经跳板）**

```text
run_command(
  host: "xinjiapo",
  jump_hosts: ["tokyo"],
  command: "sudo -n ufw status verbose; sudo -n fail2ban-client status sshd",
  purpose: "核对目标主机防火墙与封禁列表"
)
```

策略：`sudo -n` + 只读子命令 → allow（若用户规则要求则 ask）；跳板 tokyo 与目标 xinjiapo 必须在范围内；输出脱敏。

**B. 数据库只读**

```text
run_command(
  host: "db-prod",
  command: "psql -Atc \"select pid,state,query from pg_stat_activity where state <> 'idle'\"",
  purpose: "查看活动会话"
)
```

策略：`psql -c SELECT` → allow；`UPDATE/DELETE/DDL` → deny；密码不得出现在命令中。

**C. 能力缺口**

```text
run_command(host: "win-app", command: "Get-Service")
→ capability_unsupported: 当前连接未启用 PowerShell 方言
```

结论必须写“Windows 服务层未覆盖：传输未支持”，并给出替代路径，而不是要求用户批准 `Get-Service`。

<!-- END -->