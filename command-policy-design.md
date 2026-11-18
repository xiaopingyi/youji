# 命令执行策略（Command Policy）设计

> 状态：设计稿 v2（已评审修订）；Phase 1–3 已实现，Phase 4 已完成服务/Docker/Kubernetes 结构化工具；AI 风险审查 Phase 1 已实现  
> 目标读者：后端、前端、测试  
> 关联模块：`permission_gate.py`、`shell_policy.py`、`leases.py`、`executor.py`、`graph.py`、`runs.py`、`tssh_compat.py`、设置中心

## 1. 背景与目标

当前系统已经有：

- `run_command`：只读命令白名单、路径限制、Shell 控制字符拒绝；
- `run_shell`：完全访问模式可用，靠 `dangerous_command_reason()` 做启发式检测，命中后请求审批；
- `permission_gate.py`：统一 allow / ask / deny 入口；
- 审批记录：绑定 tool call 参数，恢复执行时消费审批。

现状的问题：

1. Shell 危险判断分散在 `permission_gate.py` 和 `shell_policy.py`，没有统一的策略决策结果。
2. 黑名单命中后是 **ask**，不是 **deny**；未命中则直接放行。
3. 用户无法配置“哪些命令禁止、哪些必须审批、哪些主机适用”。
4. 审批只绑定参数，不绑定策略、规则版本和命令指纹；恢复执行时不重新判定策略。
5. 命令策略决策没有进入运行事件/审计，出了问题无法解释“为什么放行/拦截”。

本模块要解决的是：

- 让用户用**结构化规则**表达命令策略；
- 让后端在运行时**强制执行**策略，而不是依赖提示词；
- 让审批、恢复执行、审计和策略决策使用同一份决策结果。

### 1.1 必须明确的两层保证

**策略保证**

命令被解析并匹配到规则后，运行时一定执行该规则：

```text
系统禁止 > 用户禁止 > 需审批 > 模式默认
```

禁止优先于审批。v1 不提供用户 allow 规则。

**系统权限保证**

即使命令策略没有识别出危险行为，SSH 账号本身也可能没有执行该行为的权限。

任意 Shell 的所有可能行为无法仅从命令文本可靠识别。因此：

- “用户规则绝对禁止”只能保证**被规则覆盖到的命令调用不会执行**；
- 如果 Agent 保留任意 Shell 和目标文件写权限，就不能保证它无法通过 `python`、`perl`、`xargs`、自定义脚本或解释器达成同一效果；
- 如果要保证“某目录绝对不能删除”，必须依赖远端操作系统权限：只读账号、目录 ACL、受限提权代理，而不是命令文本规则。

本设计不承诺“任意 Shell 绝对安全”，只承诺“策略覆盖范围内可解释、可审计、可复验”。

## 2. 非目标

第一版不做：

- 不支持用户自定义 Python/Shell 脚本或任意正则作为匹配器；
- 不尝试解析并理解任意程序内部行为（例如 `python -c` 里的代码）；
- 不替代远端 SSH 账号权限、sudo 策略、SELinux/AppArmor；
- 不对 MCP、自定义 HTTP 工具做用户规则；内置结构化工具已覆盖 restart_service、Docker、Kubernetes，其他工具后续按同一模型扩展；
- 不实现多用户策略隔离（当前应用是单用户本地模式）。

## 3. 模块边界

新增 `backend/src/ops_agent/command_policy.py`，只负责：

1. 命令解析结果；
2. 规则匹配；
3. 产生统一决策 `allow / ask / deny`；
4. 生成规范化命令、命令指纹、策略修订号和审计元数据。

不负责：

- 执行 SSH；
- 创建审批记录；
- 写数据库；
- 渲染 UI。

调用关系：

```text
模型 tool_call
  -> 参数与主机校验（permission_gate）
  -> command_policy.decide_command()
       -> 解析 Shell
       -> 匹配系统硬规则 + 用户规则
       -> 返回 PolicyDecision
  -> allow：执行
  -> ask：创建/复用审批，挂起运行
  -> deny：直接返回解释，不执行
  -> 记录 run_event / audit
```

现有 `permission_gate.py` 继续作为**统一权限入口**，但对 Shell 类工具改为委托 `command_policy`，不再直接调用 `dangerous_command_reason()`。

`shell_policy.py` 保留 `run_command` 的白名单/路径校验；其中的灾难命令识别逻辑迁入 `command_policy` 的系统硬规则，避免两份判断。

策略引擎自身错误必须 fail-closed：解析器异常、超时、AST 超限、规则读取失败，统一返回 `deny`（code=`policy_error`），不允许因为“策略没跑起来”而放行。策略模块不缓存跨请求的可变状态，规则快照按 run 读取。

### 3.1 上线安全阀

- **观察模式 `observe`**：系统硬规则照常 deny；用户规则只记录命中、不改变最终效果。用于上线前统计误杀和审批率，不把未验证的规则直接用于生产。
- **严格档 `strict`**：解析器无法确认的命令（partial/unresolved/opaque）直接 deny，而不是 ask。默认关闭，由用户显式开启。
- **总开关**：设置页可临时停用全部用户规则（等价于 observe 且不记录），用于紧急恢复；系统硬规则不可关闭。

## 4. 模式与能力矩阵

| 模式 | 只读工具 | 受控写操作 | `run_command` | `run_shell` | 无人值守 |
|---|---|---|---|---|---|
| 自动模式 `auto` | 按只读策略执行 | 走工具自身审批 | 通过只读白名单与路径校验后允许；敏感路径命中时 ask | **不可用** | 否 |
| 完全访问 `full` | 按工具规则执行 | 普通内建操作可执行；高影响操作按系统/用户策略 deny/ask | 只读白名单与路径限制仍生效；敏感路径命中时 ask | 可用，策略命中后 deny/ask | 否 |
| 每次审批 `always_ask` | 每次审批 | 每次审批 | 每次审批 | **不可用**（仅结构化工具审批） | 否 |
| 无人值守 `unattended` | 只读允许 | 拒绝 | 只读白名单允许 | **不可用** | 是 |

关键规则：

1. **模式能力是硬门**，用户规则不能打开模式关闭的能力：
   - `auto` / `unattended` / `always_ask` 下 `run_shell` 直接 deny；
   - `unattended` 下任何写操作、需审批操作直接 deny；
   - 用户规则不能覆盖这些硬门（v1 也不提供 allow 规则）。
2. `run_command` 的白名单和路径限制是系统硬限制，用户规则只能增加限制，不能扩大白名单。
3. `full` 模式下，系统禁止仍然 deny；用户禁止仍然 deny；用户/系统需审批仍然 ask。
4. v1 不提供用户 `allow` 规则。`always_ask` 的语义是“所有暴露的操作工具调用都需要审批”；`search_tools`、`update_plan` 等纯元工具不产生外部副作用，不需要审批。模式硬门和系统 deny 仍优先。
5. `Tool.requires_approval` 是自动模式下的默认工具级策略；在 `full` 下，内建工具的该标记不单独触发审批，高影响操作由系统/用户命令策略决定。第三方写工具仍按其来源信任规则审批。
6. `run_command` 是只读专用工具：所有模式都必须通过它自己的白名单、参数和路径校验；`always_ask` 下仍需审批，其他可交互模式下通过校验后可自动执行。
7. “只读”不等于“无风险”：`cat /opt/app/.env`、`grep -r token /root` 会把凭据送给模型服务商。系统硬规则包含**敏感路径读取**的 ask 规则（见 §14），对所有模式生效。

> 兼容性说明：当前 `run_command` 带有 `requires_approval=True`，当前权限门在 `full` 下对内建工具的处理也与本矩阵不完全一致。实现时必须以本矩阵作为新契约，并补充迁移/回归测试，不能保留两套解释。

## 5. 规则数据模型

### 5.1 `command_policy_rules`

```text
id                 UUID
name               VARCHAR(100)   规则名称
description        VARCHAR(500)   可选说明
enabled            BOOLEAN        是否启用
effect             VARCHAR(8)     deny | ask
tools              JSON           适用工具；默认 ["run_command","run_shell"]，结构化规则为 ["restart_service"]
host_scope         JSON           主机范围；见 5.3
matcher            JSON           结构化匹配条件；见 5.2
matcher_version    INTEGER        匹配器 schema 版本，默认 1
reason             VARCHAR(300)   命中时展示的原因
version            INTEGER        规则版本，更新时 +1
created_at         DATETIME
updated_at         DATETIME
created_by         VARCHAR(64)    审计用，当前为 local-user
```

第一版 `effect` **只开放 `deny` 和 `ask`**。

原因：`allow` 不能覆盖 ask/deny；`full` 模式默认已经是 allow；`auto/unattended` 又禁止 `run_shell`。因此 `allow` 实际只剩“覆盖模式默认 ask”这一种用途，而这恰好是最容易削弱保证的场景。等后续接入结构化工具策略并明确模式语义后，再评估是否开放 `allow`。

### 5.2 matcher 结构

v1 只支持这些字段：

```json
{
  "executables": ["find"],
  "flags_any": ["-delete", "-exec", "-execdir", "-ok", "-okdir"]
}
```

`docker rm` 使用另一条规则，避免把不同命令族的条件错误地组合成一条 AND 规则：

```json
{
  "executables": ["docker"],
  "subcommands": ["rm"]
}
```

当规则要求 `rm` 同时包含递归和强制参数时使用 `flags_all`，不能用 `flags_any`：

```json
{
  "executables": ["rm"],
  "flags_all": ["-r", "-f"],
  "path_prefixes": ["/opt/app"],
  "path_match": "within_or_ancestor"
}
```

匹配语义必须明确：

- **字段之间 AND**：规则里出现的每个字段都必须匹配；
- **同一字段的列表内 OR**：例如 `flags_any` 中任意一个出现即命中；
- `flags_all` 是例外：其中列出的每个 flag 都必须出现；
- `path_prefixes` 与 `redirect_prefixes` 是两组不同对象，各自匹配，组内 OR；
- 未出现的字段不参与判断；
- 不提供 `match_any` 这种跨字段 OR，避免“任意 find 都命中”的误解。

字段规则：

| 字段 | 匹配对象 | 说明 |
|---|---|---|
| `executables` | 每个命令节点的 argv[0] 基名 | 绝对路径 `/usr/bin/find` 归一化为 `find`；大小写不敏感；`/tmp/find` 也归一化为 `find`（宁严勿松） |
| `subcommands` | 按可执行文件专属语法解析出的子命令 | 用于 `docker rm`、`systemctl restart` 等；不能对所有程序都简单取第一个非选项参数 |
| `flags_any` | 命令节点的选项集合 | 仅按可执行文件专属语法规范化；例如 `--force=true` 可归一化为 `--force` |
| `flags_all` | 命令节点的选项集合 | 列出的 flag 必须全部出现；例如 `rm` 同时要求 `-r` 与 `-f` |
| `path_prefixes` | 命令节点中的绝对路径参数 | `normpath` 后按**路径段边界**匹配；语义由 `path_match` 决定 |
| `redirect_prefixes` | 重定向目标路径 | 支持 `>`、`>>`、`2>`、`&>` 等；同样按路径段边界 |
| `services` | 结构化服务的 systemd 单元名 | 仅用于 `restart_service`；大小写不敏感，支持 glob |
| `containers` | Docker 容器名或 ID | 用于 docker_ps/docker_logs/docker_container_action；支持 glob |
| `kinds` | Kubernetes 资源类型 | pods/deployments/services 等；仅 Kubernetes 族 |
| `namespaces` | Kubernetes 命名空间 | 支持 glob；仅 Kubernetes 族 |
| `names` | Kubernetes 资源名 | Pod/Deployment 名称；支持 glob |

#### 5.2.1 路径匹配语义

`path_match` 只有两个取值：

- `within`（默认）：目标路径 T 等于规则前缀 P，或位于 P 之下（`T.startswith(P + "/")`）；
- `within_or_ancestor`：在上者基础上，T 是 P 的祖先时也算命中。删除、移动、递归改权限等会波及下级目录的操作必须使用此模式，否则 `rm -rf /opt` 会绕过 `/opt/app` 的保护。

路径归一化与判定：

1. 绝对路径先 `posixpath.normpath`，去掉重复斜杠、`.` 和可解析的 `..`；归一化后仍含 `..` 的按 unresolved 处理。
2. 分段比较，`/opt/app` 不匹配 `/opt/application`。
3. `key=/abs/path` 形式的参数（如 `--directory=/x`、`of=/dev/sda`）提取右侧路径参与匹配。
4. 含通配符/花括号（`*`、`?`、`[`、`{`）的路径：取第一个通配符之前的固定前缀。若固定前缀与规则前缀在任一层级重叠，标记为 `possible`：
   - `deny` 规则按命中处理（保守，允许误杀）；
   - `ask` 规则按命中处理；
   - metadata 记录 `confidence=possible` 和原始模式。
5. 相对路径、`~`、`$VAR`、`${VAR}`、命令替换结果：标记 `path_status=unresolved`。是否升级决策见 5.2.2。
6. 不做远端 `realpath`，因此软链逃逸、挂载点、运行时拼接的路径无法从命令文本判断；这类保证依赖远端权限。配置了 `path_prefixes` 的规则不能宣称覆盖这些语义路径。

#### 5.2.2 unresolved 的相关性判定

不能“只要出现变量就 ask”，否则 `$(date +%F)`、`$HOME` 之类会让完全访问模式几乎每次都弹审批。规则：

- 只有当一个 unresolved 值**可能出现**在某个“适用规则”（host_scope 命中、enabled）所约束的字段上时，才升级决策；
- 适用规则没有约束路径/重定向时，未解析路径不升级；
- 可执行文件位置是动态的（`$CMD`、`bash -c "$X"`）时，一律按无法确定处理；
- `$(...)` 和反引号按**子命令**递归解析并参与规则匹配，其输出值本身视为 unresolved。

#### 5.2.3 规则可表达性校验

matcher 字段必须由可执行文件族对应的解析逻辑产出：

- 维护可执行文件语法表（至少覆盖 `rm`、`find`、`docker`、`systemctl`、`chmod`、`chown`、`mv`、`dd`、`kill`、`iptables`、`nft`、`ufw`、`truncate`、`tee`、`sed`）；
- 规则对不在语法表内、但没有专属语法的程序使用 `subcommands` 或 `flags_*` 时，保存阶段直接拒绝，并提示“该程序无法可靠解析子命令/选项”；
- 遇到未知全局选项导致无法确定子命令时标记 `unresolved`，**不可**误判为不匹配；
- 可执行文件本身未知（如 `./deploy.sh`）不因此变成 opaque；只是无法匹配 `subcommands`/`flags_*` 规则，按模式默认处理；
- `ssh`、`scp`、`rsync`、`kubectl exec`、`nsenter`、`chroot`、`su`、`runuser`、`docker exec` 等跨主机/跨命名空间执行一律按 opaque 处理，不能只看外层命令名放行。

### 5.3 host_scope

```json
{
  "aliases": ["prod-*", "hw-253"]
}
```

- 空对象或 `{"aliases":["*"]}` 表示全部主机；
- 使用**目标主机别名**匹配，不匹配原始 IP；
- 大小写不敏感；
- 支持 `*` glob；
- 规则引用了不存在的别名时允许保存，但设置页提示“当前没有匹配主机”；
- 审批和审计同时保存别名与解析后的地址快照，防止别名被重指后无法追溯。

### 5.4 策略修订号

新增全局 `command_policy_revision`（放在 `app_settings` 或独立的单行表）：

- 任何规则创建、更新、启停、删除都会在同一事务内 `revision += 1`；
- 观察/强制模式、严格档、总开关的变化同样递增 revision；
- 审批记录保存创建时的 revision；
- 恢复执行时如果 revision 变化，必须重新判定；
- 不需要把 revision 写到每条规则上。

### 5.5 生效与快照

- 每个 run 在开始时读取一次规则快照（规则列表 + revision + enforcement + strict），写入 run metadata；
- 运行过程中修改规则不会改变当前 run 的快照，但审批恢复时仍按**当前 revision** 重新判定；
- 设置页保存后新 run 立即生效，无需重启。

## 6. 决策优先级

```text
1. tool 不在当前模式能力范围            -> deny
2. 无人值守且操作不是只读               -> deny
3. 主机不在授权范围                     -> deny
4. Shell 语法 invalid / 策略引擎错误     -> deny（policy_error）
5. 对所有已解析命令节点匹配系统 deny    -> deny
6. 对所有已解析命令节点匹配用户 deny    -> deny
7. deny 规则 possible 命中（通配符）     -> deny
8. 命中系统/用户 ask 规则               -> ask
9. 解析结果可能影响适用规则（5.2.2）     -> ask（full）或 deny（unattended/strict）
10. always_ask 模式                     -> ask
11. 模式默认                            -> allow / ask / deny
```

修正点：

- 原设计把“用户 allow”放在模式默认之前；本设计 v1 不开放 allow；
- 模式能力门和无人值守硬门先于用户规则，避免规则打开无人值守写命令或 `run_shell`；
- deny 总是优先于 ask；同一效果命中多条规则时，全部记录到 metadata，按规则创建时间和 id 稳定排序，第一条用于展示原因；
- v1 移除 `priority` 字段：它不能改变 deny/ask 的安全优先级，只会制造“高优先级 allow 可否覆盖 deny”的歧义。未来若需要排序，必须先定义排序对最终决策的影响；
- `unattended` 的硬门在任何 ask 规则之前；不允许生成一个等待人工审批的无人值守运行；
- 对 `partial/unresolved/opaque` 的 `full -> ask` 是可用性折衷，不是“绝对禁止”的语义。用户批准后仍可能执行解析器无法检查的内容。严格档（strict）下这类命令直接 deny，或由操作系统权限兜底；
- 观察模式 `observe` 只降级**用户规则**：命中照常记录，但最终按模式默认执行；系统硬规则仍生效。

## 7. Shell 解析

### 7.1 解析结果

```python
@dataclass(frozen=True)
class ParsedCommand:
    status: Literal["parsed", "partial", "unresolved", "invalid"]
    nodes: tuple[CommandNode, ...]
    diagnostics: tuple[str, ...]
    normalized: str
    fingerprint: str
    parser_version: str


@dataclass(frozen=True)
class CommandNode:
    kind: Literal["simple", "pipeline", "list", "subshell", "opaque"]
    argv: tuple[str, ...]
    raw: str
    executable: str | None
    subcommand: str | None
    flags: frozenset[str]
    paths: tuple[str, ...]
    path_status: Literal["resolved", "unresolved", "none"]
    unresolved_reason: str | None
    redirects: tuple[Redirect, ...]
    children: tuple["CommandNode", ...]
    confidence: Literal["definite", "possible"]
```

### 7.2 第一版解析策略

#### 7.2.1 执行方言必须与解析方言一致

不同连接出口目前执行的 Shell 不一样，必须先统一：

- 普通 SSH 走 `exec_command`，由远端账号登录 Shell 解释（`servers.py`、`ssh_chain.py`）；
- tssh 通道在 PTY 中执行 `sh -c <quoted>`（`tssh_compat.py`），Ubuntu 上 `sh` 是 dash。

处理方案：

1. `run_shell` 所有出口统一包装为 `/bin/bash --noprofile --norc -c <shlex.quote(command)>`；
2. 连接测试时探测远端是否存在 bash，结果缓存到服务器记录；不存在（Alpine/busybox 等）时退回 `sh -c`；
3. 解析器方言与探测结果绑定：bash 用 tree-sitter-bash 的 POSIX/bash 子集，sh 模式拒绝 bash 专有语法（`[[ ]]`、数组、进程替换等），按 `invalid`/`unresolved` 处理；
4. 无法探测或方言未知的主机，`run_shell` 一律按 `unresolved`；
5. 用户自定义的交互流程（PTY 菜单）不经过命令策略，只作为可审计的人工通道，策略文档和 UI 要写清这一点。

实现状态：已新增 `shell_runtime.py`，按主机探测并缓存 bash/sh（成功 1 小时、失败 1 分钟），`run_shell` 统一包装；探测失败（unknown）直接拒绝执行；`sh` 主机遇到 bash 专有语法在 runner 层拒绝。

#### 7.2.2 解析器选型

第一版**不自研完整 Shell 语法解析器**，也不使用字符串切分假装解析。spike 已完成（2026-10-24），结论固定为：

- `tree-sitter==0.26.0` + `tree-sitter-bash==0.25.1`（均为 MIT），作为唯一解析器；
- `bashlex`（GPLv3+）排除，不进入发行包；
- 76 条 corpus 全部符合预期，8 KB 命令解析约 1.3 ms；PyInstaller onedir 仅增加约 2 MB，无自定义 hook。

完整数据见 `command-policy-parser-spike.md`。解析库只提供语法树，不提供命令语义安全证明。

#### 7.2.3 支持范围

1. 遍历 AST 中的简单命令、管道、列表、子 Shell 与重定向；对每个命令节点匹配策略；
2. 识别并递归处理 `sudo` / `doas`、`env`、`command`、`nohup`、`timeout`、`nice`、`ionice`、`stdbuf` 等透明包装器；识别 `busybox <applet>` 并按 applet（如 `find`）继续解析，无法识别的 applet 标记为 `opaque`；
3. 对 `xargs`、`find -exec` / `-execdir` / `-ok` / `-okdir`，仅在能可靠提取内部命令时递归解析；否则标记 `opaque`；
4. 对 `bash -c` / `sh -c` / `zsh -c`，仅在参数是静态字符串且可由同一解析器完整解析时递归处理；否则标记 `unresolved`；
5. `$(...)` / 反引号按子命令递归解析；其输出值标记 unresolved，并按 §5.2.2 判断是否相关；
6. 命令替换、动态变量、shell 函数、`source`/`.`、`eval`、heredoc、进程替换、`python -c` / `perl -e` / `ruby -e`、`bash <<EOF`、`docker exec`、`ssh 其他主机 '...'`、`kubectl exec`、`nsenter`、`chroot` 等不能静态判断的结构标记 `opaque`/`unresolved`；
7. NUL、CR、畸形语法和 parser error 标记 `invalid`，直接 deny；
8. 已达到的资源上限（命令长度、AST 节点数、嵌套深度、解析耗时）按 `policy_error` deny。

不要用简单字符串切分实现上述语法，也不要把 `shlex.split()` 的 argv 当作 Shell AST。若解析库无法满足覆盖要求，应缩小允许语法并对其他输入 fail-closed，而不是再补一个自研 Shell parser。

#### 7.2.4 输入上限

| 项 | 上限 | 超限处理 |
|---|---|---|
| 命令长度 | `run_shell` 8000 字符（与 `run_command` 的 2000 一致或更严） | deny（`command_too_long`） |
| AST 节点数 | 256 | deny（`policy_error`） |
| 嵌套深度 | 16 | deny（`policy_error`） |
| 单次解析耗时 | 50 ms（不含 SSH） | deny（`policy_error`） |

### 7.3 解析状态如何使用

- `parsed`：语法完整解析，可以匹配规则；只有在所有节点通过策略后才允许进入 allow 分支；
- `partial`：已识别部分节点，但存在 unresolved 路径/变量；只有 unresolved 影响适用规则时才升级（§5.2.2），否则可以 allow；
- `unresolved`：存在无法展开的嵌套/动态可执行文件；`full` 下 ask，`unattended` 或 strict 下 deny；
- `invalid`：语法错误或 parser error；直接 deny。

`run_command` 仍保留白名单和路径校验，不依赖通用解析器；`run_command` 的每个 argv 直接构造成一个 `simple` 节点参与规则匹配。`run_shell` 才使用完整策略解析。

### 7.4 解析器的边界

- 解析器能看到的只是命令文本，无法知道远端 alias、shell 函数、脚本内容、容器内命令；
- `python/perl/ruby -c`、`docker exec`、`ssh 其他主机`、远程脚本、动态命令替换都只能标记为 opaque/unresolved；
- 因此 `full` 模式下默认接受“opaque 命令会 ask”的产品体验；如需严格档则改为 deny。不可把 ask 文案描述成“绝对禁止”；
- parser 仅用于发现命令结构，不是沙箱，也无法证明脚本没有副作用。新增语法支持必须带 parser corpus、fuzz 测试和 PyInstaller 打包验证；
- `run_shell` 的 `/bin/bash --noprofile --norc` 包装不会加载 `.bashrc`，因此远端 alias/函数不会生效；这与当前 tssh 通道行为不同，属于预期收紧。

## 8. 决策对象

```python
@dataclass(frozen=True)
class PolicyDecision:
    effect: Literal["allow", "ask", "deny"]
    code: str
    reason: str
    tool: str
    host: str | None
    target_address: str | None      # 解析后的地址快照
    mode: str
    normalized_command: str         # 已脱敏，仅用于展示/审计
    command_preview: str            # 截断后的脱敏预览
    fingerprint: str
    parser_status: str
    parser_version: str
    matched_rules: tuple[MatchedRule, ...]
    policy_revision: int
    enforcement: str                # enforce | observe
    lease_eligible: bool            # 是否可由既有租约覆盖（见 9.4）
    metadata: Mapping[str, Any]
```

`MatchedRule` 至少包含：

```text
rule_id, rule_name, rule_version, effect, reason, confidence, source(rule|system)
```

命令指纹：

```text
sha256(json.dumps({
  "tool": tool,
  "host": host_alias,
  "target_identity": target_identity_snapshot,
  "parser_version": parser_version,
  "nodes": normalized_nodes,
  "redirects": normalized_redirects,
}, sort_keys=True, separators=(",", ":")))
```

不要只对原始命令字符串做哈希；原始字符串相同不代表语义相同，语义相同也不一定原始字符串相同。指纹使用**未脱敏**的规范化节点计算（哈希不可逆），但展示和存储的 `normalized_command` 必须脱敏。

审批恢复时同时比较：

- tool + host + 目标身份快照 + normalized nodes；
- fingerprint、parser_version 和会影响执行的参数；
- policy_revision；
- 当前策略重新判定结果。

## 9. 审批与恢复执行

### 9.1 审批记录新增字段

```text
policy_revision      INTEGER
policy_parser_version VARCHAR(16)
command_fingerprint  VARCHAR(64)
normalized_command   TEXT      已脱敏，用于展示/追溯
parser_status        VARCHAR(16)
policy_rules         JSON      命中的 rule_id + version + name + effect + reason
policy_decision      JSON      决策快照
target_address       VARCHAR(255)
mode_at_creation     VARCHAR(16)
lease_eligible       BOOLEAN
```

原始参数仍保存在审批记录的 arguments 中用于执行绑定；执行完成、失败或过期后，应只保留脱敏副本（见 9.5）。

### 9.2 创建审批时

审批记录保存：

- 目标主机别名 + 解析后地址快照；
- 用户提交的原始命令（仅用于执行绑定）；
- 脱敏后的规范化命令与预览；
- 命中的规则 ID、规则版本、原因；
- 命令指纹、解析器版本、解析状态；
- 创建审批时的策略修订号、权限模式；
- 该决策是否可由租约覆盖（`lease_eligible`）。

审批 UI 展示：

```text
主机：prod-01（10.0.0.12）
命令：find /opt/app -type f -delete
命中：禁止 find 删除操作（规则 #12 · v3，策略修订 41）
解析：parsed
```

不要只显示“危险命令，是否继续”。

### 9.3 恢复执行时

当前实际执行审批的函数是 `graph.py` 中的 `_execute_approved()`；它必须在调用 runner 前重新调用 `command_policy.decide_command()`。`executor.py` 的 `_handle_suspension()` 负责创建/发现审批记录，不应被误认为最终执行校验点。

恢复执行需要把以下上下文显式传给 `_execute_approved()`（当前签名缺少这些参数）：

- 运行开始时的权限模式、是否无人值守；
- 当前会话权限模式（运行中可能切换）；
- 策略仓库/规则快照读取入口；
- 目标地址解析结果。

在消费审批前重新判定：

1. 所有影响执行的参数、主机别名与目标地址快照是否与审批记录一致；
2. fingerprint 与 parser_version 是否一致；
3. 审批是否过期、是否已拒绝、是否仍在授权主机列表；
4. **生效模式取“运行开始时模式”和“当前模式”中更严格的一个**，无人值守状态取并集；
5. 当前策略决策：
   - `deny` → 拒绝执行，审批标记 failed，写入原因；
   - `ask` → 仅当当前命中的规则集合是审批时规则集合的**子集**时才继续执行；出现审批时用户没看过的新规则，必须重新审批；
   - `allow` → 执行；
6. policy_revision 或 parser_version 变化时必须重新判定，不能因为“之前批准过”就跳过。

如果规则被删除或修改：

- 新策略是 deny → 拒绝；
- 新策略是 allow → 可以执行；
- 新策略是 ask 且规则集合未扩大 → 原审批继续有效；
- 新策略是 ask 但新增了规则 → 重新审批；
- 审批里的规则原因保留历史快照，不依赖规则是否还存在。

### 9.4 租约

现有 capability lease 是“预授权”，不能绕过策略：

- 决策流程仍然先走 command policy；
- **只有 `lease_eligible=true` 的 ask 才能被租约覆盖**：即 ask 完全来自模式默认（不是用户/系统 ask 规则、不是 unresolved、不是 possible 命中）；
- 当前实现中 `run_shell` 只要不是危险命令就会生成覆盖整台主机的租约（`leases.py`），上线本策略时必须同步收紧，否则用户 ask 规则会被租约静默绕过；
- policy_revision 变化时重新判定；
- deny 永远优先于 lease；
- 审批恢复路径不再接受租约（审批已代表一次具体命令的授权）。
- 实现状态：`run_shell` 不再生成任何主机级租约；审批恢复时重新判定，若运行中模式被收紧到非 full，直接拒绝执行。

### 9.5 命令与凭据的静态存储

审批记录是长期留存的数据，命令里可能带密码：

- 审批创建时即生成脱敏副本用于列表/详情展示；
- 原始 arguments 只用于“参数一致性”绑定，审批进入终态（executed/failed/expired/rejected）后，将原始命令参数替换为脱敏副本，仅保留指纹；
- run_event、audit_logs、导出文件全部使用脱敏副本；
- 数据库仍可能短暂持有原始命令（等待审批期间），文档和 UI 必须说明这一边界；更高安全等级需要字段级加密，列为后续项。

## 10. 审计与用户反馈

### 10.1 运行事件

每次 Shell 策略决策写 `policy_decision` run event：

```json
{
  "tool": "run_shell",
  "host": "prod-01",
  "decision": "deny",
  "code": "user_rule_denied",
  "reason": "命中规则「禁止 find 删除操作」",
  "rule_ids": ["..."],
  "parser_status": "parsed",
  "fingerprint": "...",
  "policy_revision": 41,
  "command_preview": "find /opt/app -type f -delete"
}
```

命令和输出必须经过现有 `redact_text()` 脱敏，避免 `mysql -p...`、`curl -H Authorization...` 等进入审计。`normalized_command`、`command_preview`、审批详情、导出文件都使用脱敏结果；指纹用未脱敏的规范化节点计算。

策略引擎错误也写运行事件，便于排障：

```json
{
  "tool": "run_shell",
  "decision": "deny",
  "code": "policy_error",
  "reason": "策略解析超时",
  "policy_revision": 41
}
```

### 10.2 审计日志

- 规则 CRUD：action `command_policy.rule_created / updated / deleted`，记录规则 id、version、变更摘要；
- 需要审批/拒绝的执行：写 `command_policy.decision`，记录主机、决策、规则、指纹；
- 不要求每条 allow 都进 audit_logs，避免高频噪声；run_events 保留完整决策链。

### 10.3 拒绝时返回给模型

```text
命令被安全策略拒绝：命中规则「禁止 find 删除操作」。
该命令没有执行。请使用只读查找命令，或修改命令目标后重试。
```

不要把规则配置细节、其他主机名或敏感路径泄露给模型。

## 11. 设置 API

```text
GET    /api/settings/command-policy
       返回 revision、parser_version、enforcement、strict、
       系统硬规则摘要、用户规则列表

PATCH  /api/settings/command-policy/enforcement
       body: { enforcement: "enforce"|"observe", strict: bool, enabled: bool }
       同一事务内递增 revision

POST   /api/settings/command-policy/rules
PATCH  /api/settings/command-policy/rules/{id}
DELETE /api/settings/command-policy/rules/{id}
POST   /api/settings/command-policy/rules/{id}/toggle

GET    /api/settings/command-policy/observability?days=7
       返回决策总数、allow/ask/deny、观察命中、top 规则/命令、按天趋势

POST   /api/settings/command-policy/test
       body: { host, command, service, arguments, tool, mode, unattended }
       tool 支持 run_command / run_shell / restart_service /
            docker_ps / docker_logs / docker_container_action /
            k8s_get / k8s_logs / k8s_rollout / k8s_delete_pod
       structured 工具使用 arguments 传容器/命名空间/资源名等参数
       返回: decision / code / reason / normalized_command /
             parser_status / parser_version / matched_rules /
             policy_revision / lease_eligible
       不执行命令，不创建审批
```

校验：

- matcher 使用 JSON Schema 校验；
- 只允许 5.2 中的字段；
- effect 只允许 deny/ask；
- host_scope 的别名做格式校验；
- 路径前缀必须是绝对路径且不含 `..`；
- 路径前缀与 `path_match` 配合校验（`within_or_ancestor` 只对破坏性可执行文件有意义，其它情况提示）；
- 规则名不能为空，reason 不能为空；
- `subcommands`/`flags_*` 引用了没有语法定义的程序时拒绝保存（§5.2.3）；
- 保存、启停、enforcement 变更都在同一事务里递增 policy_revision；
- 所有写操作写审计日志（`command_policy.rule_created/updated/deleted/toggled/enforcement_changed`）；
- 观察模式下，测试接口返回“实际效果”和“若强制的效果”两个值。

## 12. 设置中心 UI

放在「运行策略 → 权限与安全」下（2026-11-16 由「命令执行策略」改名）。

实现状态（2026-11-16）：页面改为「判定链 + 规则 / 授权 / 观察记录」三段结构。判定链依次展示系统硬限制、我的规则、资源边界、会话权限模式与有效授权；系统规则和用户规则合并为一张表并支持来源/效果筛选；新增授权页签（本地目录、服务器可读目录与可重启服务、当前会话租约，均可撤销）；策略测试改为页内内联面板；审批有效期从「运行与审批」迁入本页。原「按工具审批」表从未接入运行时判定，已随功能下线删除（表、接口、RPC 与前端一并移除），权限统一由会话权限模式和命令规则决定。

页面结构：

1. **生效方式**
   - 观察模式 / 强制模式切换；
   - 严格档开关（无法确认的命令直接拒绝）；
   - 全部用户规则临时停用（紧急恢复）；
   - 当前策略修订号与最近更新时间。
2. **系统硬限制（只读）**
   - 灾难命令：`rm -rf /`、`mkfs`、`dd of=/dev/...`、`shutdown`、`reboot` 等；
   - 敏感路径读取：`.env`、`*.pem`、`id_*`、`shadow`、`*credential*`；
   - 说明这些规则不可关闭，用户规则只能增加限制。
3. **用户规则列表**
   - 列：名称、效果（禁止/审批）、主机范围、匹配摘要、状态、更新时间、操作；
   - 支持启停、编辑、删除、复制。
4. **新建/编辑规则**
   - 名称、说明、效果（禁止/审批）、主机范围（全部/别名多选 + glob）；
   - 适用工具：Shell 命令、重启服务、Docker、Kubernetes，同一规则不混合；
   - 匹配器：Shell 使用可执行文件/子命令/参数/路径/重定向；服务使用服务名；Docker 使用容器名；Kubernetes 使用资源类型/命名空间/资源名（均支持 glob）；
   - 原因；
   - 保存前做可表达性校验（§5.2.3）；
   - 不开放任意正则/脚本/JSON 高级模式（v1）。
5. **策略测试**
   - 主机选择、命令输入、模式选择、无人值守勾选；
   - 输出：允许 / 需要审批 / 拒绝，命中规则，规范化命令，解析状态与解析器版本；
   - 观察模式下同时显示“若强制会怎样”；
   - 明确提示“测试不会执行命令”。
6. **边界说明**
   - “规则只覆盖解析并命中的命令；无法识别任意脚本/解释器行为。”
   - “绝对保证请使用只读 SSH 账号或目录权限。”
   - “交互流程/PTY 人工通道不受命令策略约束。”

## 13. 代码接入点

| 文件 | 变更 |
|---|---|
| `command_policy.py` | 解析入口、匹配、决策、指纹、规范化、系统硬规则、enforcement |
| `command_policy_bash.py` | tree-sitter AST 适配器：包装器、find -exec、xargs、嵌套 Shell、opaque、方言检查、输入上限 |
| `container_tools.py` | Docker/Kubernetes 结构化工具：命令模板、参数白名单、审批与只读标记 |
| `shell_runtime.py` | 远端 bash/sh 方言探测缓存与统一命令包装 |
| `permission_gate.py` | Shell 工具委托 command_policy；保留主机/模式/工具级判断 |
| `shell_policy.py` | 保留 run_command 白名单；灾难规则迁出或改为调用 command_policy；增加敏感路径读取判定 |
| `leases.py` | `run_shell` 租约按 `lease_eligible` 收紧，策略 ask 不可租约化 |
| `tools.py` | `run_shell` 统一 `/bin/bash --noprofile --norc -c` 包装与长度上限 |
| `tssh_compat.py` / `servers.py` / `ssh_chain.py` | 连接探测 bash 能力并缓存；命令包装统一 |
| `executor.py` | `_handle_suspension()` 创建审批时保存决策快照；向用户展示挂起原因 |
| `graph.py` | 初次执行使用 gate 的 allow/ask/deny；`_execute_approved()` 增加模式/策略上下文，恢复后、runner 执行前重新判定 |
| `repositories/command_policy.py` | 规则 CRUD、revision、enforcement、快照查询 |
| `repositories/runs.py` | 审批新增字段、恢复校验、终态脱敏 |
| `db/models/...` | 新增表、审批字段、app_settings revision |
| `api_routers/settings.py` | 规则、enforcement 与测试接口 |
| `webui` | 规则列表、编辑器、enforcement、测试面板 |
| `tests/` | 解析/匹配/优先级/审批恢复/租约/API/UI |

## 14. 默认系统硬规则

建议系统硬规则（代码内置、只读、不可关闭，逐条明确效果）：

| 规则 | 效果 | 说明 |
|---|---|---|
| `rm` 递归/强制删除关键根目录（`/`、`/etc`、`/var`、`/usr`、`/home` 等） | deny | 含通配符、`/*`、`sudo` 前缀 |
| `find <关键根目录> -delete` / `-exec rm` | deny | 递归批量删除 |
| `mkfs*`、`wipefs` | deny | 格式化文件系统 |
| `dd of=/dev/*` | deny | 写入块设备 |
| `shutdown`、`reboot`、`poweroff`、`halt`、`init 0/6` | deny | 关机/重启 |
| `systemctl reboot/poweroff/halt/kexec/rescue/emergency` | deny | 关机/切换运行级别 |
| `iptables -F`、`nft flush ruleset`、`ufw disable` | deny | 清空/关闭防火墙 |
| fork bomb、`curl/wget ... \| sh` | deny | 自毁或远程脚本直接执行 |
| `chmod/chown -R` 关键根目录 | deny | 递归改权限 |
| `mv` 关键路径、`userdel root`、`kill -1` | deny | 移动/删除关键对象 |
| `docker system prune` | ask | 全局清理，影响不可逆但可恢复 |
| `docker volume rm`、`docker rm` | ask | 删除容器/卷 |
| `systemctl stop/disable` 业务服务 | ask（用户规则可覆盖为 deny） | 影响业务 |
| 批量更新（`apt-get upgrade` 等） | ask | 影响面大 |
| **敏感路径读取**：`/etc/shadow`、`*.pem`、`id_*`、`.env`、`*credential*`、`*secret*` | ask | `run_command` 只读但会把凭据送给模型 |
| 重启 ssh/网络/docker/containerd/kubelet 等关键服务 | ask | 可能中断连接或编排 |
| Docker 删除容器 | ask | 不可逆 |
| Docker 停止容器 | ask | 可能中断业务 |
| Kubernetes 删除 Pod | ask | 触发重建或中断 |
| 删除 kube-system 等系统命名空间中的 Pod | deny | 影响集群核心组件 |
| Kubernetes Deployment 缩容到 0 | ask | 停止全部副本 |
| 其余 `rm -rf <授权目录内普通路径>` | 模式默认 | 由用户规则决定是否 deny/ask |

分级原则：

- **deny**：不可逆且影响主机/数据安全（格式化、块设备写入、关机、清空防火墙、递归删除关键路径）；
- **ask**：可能影响业务但可恢复（重启服务、删除容器/卷、批量更新、敏感读取）；
- 用户可在 ask 之上增加 deny，但不能把系统 deny 改成 ask，也不能关闭敏感读取的 ask（可配置为 deny 更严格）。

## 15. 测试计划

### 15.1 解析器

- `find /opt/app -type f -delete`
- `find /opt/app -exec rm -f {} \;`
- `find /opt/app -execdir rm -f {} +`
- `sudo find /opt/app -delete`
- `/usr/bin/find /opt/app -delete`
- `busybox find /opt/app -delete`
- `env find /opt/app -delete`
- `xargs rm -rf`
- `bash -c 'find /opt/app -delete'`
- `sh -c "rm -rf /opt/app"`
- `echo ok | xargs -I{} rm -f {}`
- `$(rm -rf /opt/app)`
- 反引号、变量展开、换行、CRLF、畸形引号、NUL
- `docker exec app sh -c 'rm -rf /data'`（opaque）
- `python -c "import shutil; shutil.rmtree('/opt/app')"`（opaque）
- 短选项簇 `-rf`、`--force=true`、`--` 终止符
- 相对路径、`..`、通配符、软链目标
- `/opt/app` 与 `/opt/application` 前缀边界
- `rm -rf /opt`（`within_or_ancestor` 命中 `/opt/app`）
- `/opt/ap*` 通配符、`{app,data}` 花括号
- `--directory=/opt/app`、`of=/dev/sda` 中的路径提取
- `ssh prod-02 'rm -rf /data'`、`kubectl exec`、`nsenter`（opaque）
- `bash <<EOF`、`eval "$X"`、`source /tmp/x.sh`、shell 函数定义
- 超长命令、超深嵌套、AST 节点超限
- `sh` 模式下 bash 专有语法

### 15.2 规则与优先级

- 系统 deny 不能被用户 ask 规则覆盖；
- 用户 deny 不能被 ask 规则覆盖；
- 同一命令命中不同 host_scope 的规则；
- 同一命令命中多条同效果规则时，稳定返回全部命中结果；
- 规则禁用后回退到模式默认；
- `unattended` 下写命令/Shell 一律 deny；
- `always_ask` 下无用户 allow 规则；
- `auto` 下 run_shell 不可用；
- 观察模式下用户规则只记录、不改变最终效果，系统 deny 仍生效；
- 严格档下 unresolved 直接 deny；
- unresolved 与规则无关时不升级（`$(date +%F)`）；
- unresolved 出现在受约束路径时升级；
- 规则测试接口不执行命令。

### 15.3 审批

- 审批后参数变化 → 拒绝；
- 审批后命令指纹变化 → 拒绝；
- 审批后规则变 deny → 拒绝；
- 审批后新增 ask 规则 → 重新审批；
- 审批后主机移出授权 → 拒绝；
- 审批后目标地址变化 → 拒绝；
- 审批过期 → 拒绝；
- 运行中权限模式收紧 → 取更严格模式；
- 规则删除后历史审批仍可追溯原因；
- lease 不能绕过 deny/用户 ask/unresolved；
- 审批终态后原始命令被脱敏副本替换。

### 15.4 API/UI

- 规则 schema 校验；
- 可表达性校验（无语法定义的程序 + subcommands → 拒绝）；
- revision 递增；
- 审计写入；
- 测试面板返回结果且不执行；
- 测试面板在 observe 模式下返回“实际/若强制”两组结果；
- 设置页保存后运行时立即生效（无需重启）。

### 15.5 真实环境验收

- hw-253（普通 SSH）：`run_shell` 走 bash 包装，`echo $0` 为 bash；
- kaizhou（native_tssh）：`run_shell` 方言一致，包装不依赖 `.bashrc`；
- 配置一条 deny 规则后，真实命令被拒且原因可读；
- 观察模式下同样命令执行成功但 run_event 有命中记录。

## 16. 上线顺序

### Phase 1（低风险、先落地）

- `command_policy_rules` 表、revision、enforcement（observe/enforce/strict）；
- 决策器与结构化 matcher（含路径边界、ancestor、通配符 possible、敏感读取）；
- `run_command` 接入；权限矩阵按 §4 修正；
- 系统硬规则分级（deny/ask）；
- 审批新增策略字段、恢复重新判定（run_command 部分）、租约收紧；
- 测试：run_command、优先级、规则 CRUD、审批恢复、租约。

### Phase 2（Shell 解析与方言统一）— 已完成

- 连接探测 bash 能力；`run_shell` 统一包装；
- 完成解析器 spike 并建立语法 corpus；
- `run_shell` 接入；
- 不可解析语法 fail-closed、相关性判定、输入上限；
- 审批恢复重新判定 + 审计 + 终态脱敏；
- 测试：find、sudo、管道、嵌套 Shell、opaque、ssh/kubectl。

### Phase 3（产品化）— 已完成

- 设置页规则管理、规则测试（已完成）；
- 观察模式数据看板（已完成：决策分布、观察命中、top 规则/命令、趋势）；
- 规则版本历史/审计（基础版本号与审计已接入，完整历史页后续）；
- 文档和 UI 明确“规则保证 vs 系统权限保证”（已完成）。

### Phase 4（结构化工具）— 已实现服务 / Docker / Kubernetes

- **结构化工具策略**：规则新增 `tools`；`restart_service`、Docker（ps/logs/container_action）和 Kubernetes（get/logs/rollout/delete_pod）接入统一决策、审批快照、恢复重判定、租约不得绕过 ask、观察模式和测试面板。匹配维度分别为服务和容器；Kubernetes 使用类型/命名空间/资源名，全部支持 glob，主机范围沿用 host_scope。
- **内置工具**：新增 docker_ps/docker_logs/docker_container_action、k8s_get/k8s_logs/k8s_rollout/k8s_delete_pod；全部由固定命令模板 + 参数白名单拼装，不接受任意 Shell。Docker 删除/停止、K8s 删除 Pod/缩容到 0 有系统 ask，系统命名空间删除直接 deny。
- **allow 规则评估结论：不开放。** allow 不能覆盖系统 deny 或模式硬门；`full` 已默认允许，`auto/unattended` 又禁止写操作，唯一用途是把工具级默认 ask 降级。收益小、削弱保证，还会让审批/租约语义复杂化。若未来开放，必须限定为“仅覆盖模式默认 ask”，并单独定义租约优先级。
- **多用户/团队策略**：当前单用户本地模式不适用，延后；若要产品化，需要账号、团队、规则归属和审计主体，属于独立模块。
- **审批参数字段级加密**：原始参数只在等待审批期间保留，终态已替换为脱敏副本；字段级加密需要密钥轮换、导出与恢复策略，延后。

## 17. 风险与开放问题

1. **解析器选型（已完成）**：`bashlex` 为 GPLv3+，与 dmg 分发冲突，排除；`tree-sitter-bash`（MIT）已验证 76 条 corpus、8 KB/1.3 ms、PyInstaller onedir +2 MB，固定版本 `tree-sitter 0.26.0` / `tree-sitter-bash 0.25.1`，见 `command-policy-parser-spike.md`。
2. **opaque 命令体验**：`python -c`、`docker exec`、`ssh 其他主机`、远程脚本只能 ask/deny；在 full 模式下会增加审批频率。默认 ask，严格档 deny；上线前用观察模式统计比例。
3. **allow 规则**：v1 建议不开放；后续开放必须重新定义模式优先级。
4. **主机别名重指**：审批按别名匹配，别名被重指后可能指向另一台主机；审批和审计保存地址快照，恢复时校验地址。
5. **命令脱敏**：命令参数可能含密码，审批 UI、run_event、audit 都必须走统一脱敏；审批终态后清理原始参数。
6. **性能**：解析和匹配是纯内存操作，正常命令耗时可忽略；规则数量增长时按 host/effect 预索引；解析设置超时上限。
7. **审计量**：run_event 记录每次决策，长期需要保留策略/轮转；audit_logs 只记录规则 CRUD 和 ask/deny。
8. **PTY/tssh 通道**：tssh 在交互 Shell 里执行，`.bashrc` 中的 alias/函数会生效；统一包装为 `bash --noprofile --norc -c` 后行为会收紧，需要在发布说明中提示。
9. **跨主机逃逸**：`ssh`、`kubectl exec` 等能访问授权范围之外的主机/集群，只能靠 opaque → ask 兜底；真正的边界仍是网络与账号权限。
10. **敏感路径读取**：只读命令同样会造成凭据外泄；规则是启发式路径匹配，无法覆盖脚本里读取的路径。

## 18. 验收标准

- 用户可以在设置页创建、编辑、启停、删除 deny/ask 规则；
- `run_command` 和 `run_shell` 使用同一个决策器和优先级；
- 系统硬限制不可被用户规则覆盖；
- `unattended` 不能执行写命令或 Shell；
- 审批记录包含主机、原始/规范化命令、规则版本、命令指纹、策略修订号、解析器版本、目标地址；
- 恢复执行时重新判定，规则变 deny 或新增 ask 规则后不会静默继续；
- 租约不能覆盖用户/系统 ask 规则和 unresolved 命令；
- 观察模式能记录命中但不改变执行结果，系统 deny 仍生效；
- 设置页可以测试命令，返回决策但不执行；
- 所有 deny/ask 决策有可读原因，并写入运行事件/审计；
- 审批终态后不再保留原始命令参数；
- 结构化工具（restart_service）使用同一套 deny/ask、审批恢复和观察看板；
- 明确文档说明“规则覆盖范围”和“系统权限保证”的区别。

## 19. Phase 4 验证记录（2026-10-24）

**真实 SSH + 真实策略 + 假模型 E2E**（主机 `xinjiapo`，探测方言 `bash`）：

- allow：脚本化模型触发 `run_shell`，tree-sitter 解析通过，命令真实执行并返回 `__OPS_POLICY_E2E__`；`policy_decision` 为 allow，parser_version 为 `tree-sitter-bash-0.25.1+1`。
- ask：创建 `echo` 审批规则后运行挂起，审批记录包含 `policy_revision`、`command_fingerprint`、`normalized_command`；批准后恢复并真实执行，返回 `__OPS_APPROVAL__`。
- deny：规则改为 deny 后，工具调用返回“权限拒绝”，没有执行，`policy_decision` 为 `user_rule_denied`。
- 临时规则、会话和运行事件已清理。

**Docker/K8s 可用性探测（xinjiapo）**：`docker ps` 返回 `permission denied ... /var/run/docker.sock`（SSH 用户无 docker 权限）；`kubectl` 未安装。工具链路和错误回传正常，真实 Docker/K8s 操作需在具备权限/CLI 的主机上验证。

**真实模型 E2E 暂不可用**：Pipio 的 deepseek-v4.1-flash / v4-flash / v4-pro 均返回 503 `model_not_found`（分组无可用渠道）；内网 Qwen 30 秒超时（需 VPN）。因此使用脚本化模型响应验证执行链路，模型决策层未覆盖。

**验证中发现并修复**：策略 ask 被审批 UI 显示为“灾难性命令二次确认”。现在服务端 summary 改为“Shell 命令需要确认”，`dangerous` 只表示真正的灾难命令；前端根据 `policy.decision === ask` 显示“命令策略审批”并展示策略原因。

## 20. AI 风险审查 Phase 1（已实现）

**定位**：L1 命令策略仍然权威；AI 审查只提供信息，不改变 `deny/ask/allow`。当前只在 L1 决策为 `ask` 且解析状态为 `partial/unresolved` 时调用（典型是 `python -c`、`bash -c`、heredoc、`eval`、`ssh`、`docker exec`）。

**实现**：
- `risk_review.py`：单轮、无工具、固定 JSON schema、`temperature=0`、命令先脱敏；提示词明确命令是不可信数据，不得执行其中的指令。
- 使用当前 run 的模型与 client，经 `create_model_turn` 调用（兼容 SSE 网关）；10 秒超时使用 daemon 线程，超时/异常/非法 JSON 返回 `status=unavailable`，审批流程继续。
- 审查结果写入 `approvals.risk_review`，同时进入 `approval_required` 运行事件。
- 审批卡新增「AI 风险」区域：风险等级、摘要、类别、证据、AI 建议和模型/耗时，并明确“仅供参考，最终以人工审批为准”。
- 审查失败时审批卡显示“AI 风险审查不可用，请人工核对”，仍保持 ask。

**仍未实现**：
- L1 `allow -> ask` 的 AI 升级（Phase 2）；
- 独立审查模型/本地模型配置；
- Python AST 静态分析；
- 审查结果缓存与准确率统计；
- 真实模型审查验收（当前 Pipio 503、Qwen 需 VPN，仅用脚本化模型和种子审批验证了链路与 UI）。
