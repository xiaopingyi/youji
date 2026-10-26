# 命令策略 Phase 2：tree-sitter-bash 解析器 spike

> 日期：2026-10-24  
> 环境：macOS arm64 / Python 3.12.13 / tree-sitter 0.26.0 / tree-sitter-bash 0.25.1  
> 结论：**采用 tree-sitter-bash**，不引入 bashlex。解析覆盖、AST 可提取性、性能和 PyInstaller 打包均满足 Phase 2 要求。

## 1. 选型结论

| 候选 | 许可证 | 结论 |
|---|---|---|
| `tree-sitter` + `tree-sitter-bash` | MIT | **采用** |
| `bashlex` | GPLv3+ | 排除：与 dmg 分发不兼容 |

依赖固定为：

```text
tree-sitter==0.26.0
tree-sitter-bash==0.25.1
```

两者都是 MIT，可以直接进入桌面安装包。

## 2. 语料覆盖

共 76 条命令，覆盖设计 §15 的语法集：

| 分组 | 条数 | 解析结果 |
|---|---|---|
| 简单命令 | 4 | 全部无错误 |
| 控制结构（`&&`、`||`、管道、`&`、子 Shell、命令组） | 8 | 全部无错误，命令节点完整 |
| 重定向/heredoc/herestring | 5 | 全部无错误，`heredoc_body` 可识别 |
| 包装器（sudo/env/nohup/timeout/nice/busybox/command/xargs） | 10 | 全部无错误，内层命令以参数形式可见 |
| find -exec/-execdir/-ok/-delete | 4 | 全部无错误，终止符可见 |
| 嵌套 Shell（bash/sh/zsh -c、eval、source、python/perl/ruby） | 9 | 全部无错误，静态字符串可继续解析 |
| 跨主机/命名空间（ssh/scp/rsync/docker exec/kubectl/nsenter/chroot/su/runuser） | 10 | 全部无错误 |
| bash 专有语法（`[[ ]]`、数组、`$(( ))`、进程替换、函数、case、循环、变量） | 12 | 全部无错误 |
| 边界（注释、转义、引号、CRLF、多空格） | 7 | 全部无错误 |
| 畸形（未闭合引号、未完成 if、未闭合 `$(`、NUL、`(((`） | 7 | **全部被标记为 `has_error` / `ERROR` / `missing`** |

关键结论：**语法错误可以被可靠识别**，但 `has_error` 只能用于整体判定；必须同时检查 `ERROR`/`is_missing` 节点，并 fail-closed。

## 3. AST 可提取性

已验证可直接提取：

- `command` 节点：`name` 与 `argument` 字段；
- `file_redirect` / `heredoc_redirect` / `herestring_redirect`：目标路径、描述符；
- `command_substitution` / 反引号：内部命令作为子节点完整出现；
- `process_substitution`：内部命令可见；
- `heredoc_body`：可识别为 opaque；
- `pipeline` / `list` / `subshell` / `if_statement` / `for_statement` / `while_statement` / `case_statement` / `function_definition` / `negated_command` / `test_command` / `variable_assignment` / `array` / `arithmetic_expansion`。

需要额外实现（不能只靠 `command` 节点）：

| 结构 | AST 表现 | 需要做什么 |
|---|---|---|
| `sudo` / `doas` / `env` / `nohup` / `timeout` / `nice` / `ionice` / `stdbuf` / `command` | 外层是普通 `command`，内层命令在 arguments 里 | 按各自选项语法剥离包装器，递归构造子节点 |
| `busybox <applet>` | 普通 `command` | 按 applet 继续解析；未知 applet → opaque |
| `find -exec ... \;` / `+` | 全部是 arguments，`\;` 是 `concatenation(word, word)`，文本为 `\;` | 以 `-exec/-execdir/-ok/-okdir` 为起点，提取到 `;` 或 `+` 的内部命令 |
| `xargs ... cmd` | 普通 `command` | 跳过 `-I/-n/-P/-L/-s/-d/-a/-E/--max-*` 等带值选项后，递归解析剩余命令 |
| `bash/sh/zsh -c '...'` | 普通 `command`，脚本内容是 `string` | 仅静态字符串可由同一解析器完整解析时递归；否则 unresolved |
| `source` / `.` / `eval` | 普通 `command` | 一律 opaque；`eval` 的动态参数不可能静态确认 |
| `python -c` / `perl -e` / `ruby -e` | 普通 `command` | 一律 opaque |
| heredoc 送给 Shell | `heredoc_redirect` + `heredoc_body` | 一律 opaque；`bash <<EOF` 等价于任意代码 |
| `ssh host '...'` / `docker exec` / `kubectl exec` / `nsenter` / `chroot` / `su -c` / `runuser` | 普通 `command` | 一律 opaque；不能只看外层命令名放行 |

## 4. 性能

单次解析（Parser 复用）：

| 输入 | 大小 | 节点数 | 耗时 |
|---|---|---|---|
| `systemctl status nginx` | 22 B | 6 | 0.002 ms |
| 典型组合命令 | 88 B | 25 | 0.010 ms |
| 8 KB / 1000 条 `echo x;` | 8000 B | 5001 | 1.309 ms |
| 200 段管道 | 3797 B | 1001 | 0.986 ms |
| 16 层 `$()` | 68 B | 87 | 0.012 ms |
| 40 层子 Shell | 95 B | 128 | 0.015 ms |

`Parser` 新建成本约 0.002 ms，可以进程内复用单例。设计中的 50 ms 解析超时非常宽松；8 KB 上限才是主要保护。

## 5. PyInstaller 打包

| 形态 | 基线 | 含 tree-sitter | 增量 |
|---|---|---|---|
| onefile | 8.9 MB | 9.2 MB | +0.3 MB |
| onedir | 20 MB | 22 MB | +2 MB |

- 未添加自定义 hook，PyInstaller 自动收集了语法库：
  - `_internal/tree_sitter/_binding.cpython-312-darwin.so`
  - `_internal/tree_sitter_bash/_binding.abi3.so`
- onefile 从任意 cwd 运行正常；onedir 从 `/tmp` 运行正常，不依赖工作目录。
- 启动耗时：onefile 672 ms，onedir 40 ms（项目 sidecar 使用 onedir，无额外启动成本）。
- 建议在 `packaging/ops-agent-backend.spec` 的 `collect_all` 列表中加入 `tree_sitter` 与 `tree_sitter_bash`，避免未来 PyInstaller 自动收集行为变化。

## 6. 执行方言现状

代码里存在三条命令出口：

| 出口 | 当前行为 | 问题 |
|---|---|---|
| 系统 `ssh` / Paramiko `exec_command` | 远端账号登录 Shell 解释 | 可能是 bash/zsh/dash |
| tssh 兼容通道 | 固定 `sh -c <quoted>` | Ubuntu 上 `sh` 是 dash |
| native_tssh | 登录后把原始命令写入交互式 Shell | 依赖 `.bashrc`、alias、函数，方言不可控 |

Phase 2 统一方案：

1. 连接测试探测 `command -v bash`，结果缓存到服务器记录；
2. 所有出口统一包装为 `/bin/bash --noprofile --norc -c <shlex.quote(command)>`；
3. 无 bash 时退回 `sh -c`，并把 bash 专有语法（`[[ ]]`、数组、进程替换、`|&`、`function` 关键字、`declare/select/coproc`、`&>`）标为 `invalid`/`unresolved`；
4. 方言未知的主机，`run_shell` 一律 unresolved；
5. native_tssh 也改用同一包装，避免 `.bashrc` 中的 alias/函数让策略与实际执行不一致。

## 7. 必须处理的坑

1. **`has_error` 不是唯一判据**：还要检查 `ERROR` 和 `is_missing`；`echo $(rm -rf /opt` 会同时产生 missing `)` 和可提取的 `rm` 节点，必须整体 deny。
2. **CRLF 能正常解析**：如果产品上要拒绝 CR，需要显式检查 `\r`。
3. **NUL 会触发 ERROR**：可直接 deny。
4. **`find -exec` 终止符是 `\;`**：AST 里是 `concatenation`，匹配前要归一化为 `;`；`+` 同理。
5. **`coproc` 前缀不产生独立节点**：内部命令仍会被解析，风险较低，但文档要说明这类语义不会被完整建模。
6. **`declare -A` / 数组**：在 bash 下合法；若走 `sh` 回退必须拒绝。
7. **`$(( ))` 是 `arithmetic_expansion`**，不是 opaque；算术表达式本身不执行外部命令，但其中的变量仍是 unresolved 值。
8. **注释、转义空格、CRLF** 都解析正常，不需要特殊处理。
9. **`source`/`.`/`eval` 目前看起来像普通命令**，必须显式标记 opaque，否则会被误判为安全。
10. **`xargs` / `find -exec` 的递归解析失败时必须 opaque**，不能退化成只检查外层命令。

## 8. Phase 2 实现清单

1. `backend/pyproject.toml` 增加 `tree-sitter`、`tree-sitter-bash`，锁定版本；
2. `packaging/ops-agent-backend.spec` 增加两个包的 `collect_all`；
3. 实现 `command_policy_bash.py` 适配器：
   - 单例 Parser；
   - AST → `CommandNode` 树（同名/子命令/选项/路径/重定向/子节点/opaque 原因）；
   - 包装器、`find -exec`、`xargs`、`bash -c` 递归；
   - 节点数/深度/长度/耗时上限；
   - bash/sh 方言差异检查；
4. `command_policy.decide_command` 支持多节点：任一节点命中 deny/ask 即生效；存在 opaque/unresolved 时按 §5.2.2 相关性判定；
5. `run_shell` 统一包装与方言探测；
6. `run_shell` 审批恢复重新判定与审计；
7. `leases.py` 对 `run_shell` 按 `lease_eligible` 收紧；
8. 建立 parser corpus 测试（本报告 76 条）并接入 CI。

## 9. 复现

```bash
cd /tmp && mkdir ts-bash-spike && cd ts-bash-spike
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python tree-sitter tree-sitter-bash pyinstaller
# 解析
.venv/bin/python -c "from tree_sitter import Language, Parser; import tree_sitter_bash; \
p=Parser(Language(tree_sitter_bash.language())); t=p.parse(b'find /opt -delete'); print(t.root_node)"
# 打包
.venv/bin/pyinstaller --noconfirm --clean --onedir --name probe probe.py
```
