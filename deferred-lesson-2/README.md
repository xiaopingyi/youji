# Remote Ops Agent

## 第二课：只读工具与 tool_calls 闭环

第一课的 Agent 只能"听用户描述"：所有数据都由人粘贴进提示词。
从第二课起，模型可以**主动调用工具**获取真实数据——这正是 Agent 与普通聊天机器人的分界线。

### 目标

实现 Agent 的工具循环：

```text
用户问题
  → 组装 [system, user] 消息
  → 调用模型（带上工具定义）
  → 模型返回 tool_calls？
      ├ 是 → 逐个校验并执行 → 工具结果作为 role="tool" 消息回填 → 再次调用模型
      └ 否 → 返回最终回答
```

关键分工：**模型只提出"调用哪个工具、传什么参数"；是否允许、怎么执行、失败怎么处理，全部由我们的代码决定。**

### 本次提供的只读工具

| 工具 | 参数 | 说明 |
|---|---|---|
| `check_disk_usage` | host | `df -h /`，查看根分区使用率 |
| `check_service_status` | host, service | `systemctl is-active/status`，查看服务状态 |

- `host` 必须在 `OPS_AGENT_TARGET_HOSTS` 授权列表内（.env 中已配置）。
- 命令由工具内部固定拼接，模型无法注入任意 Shell。
- 两个工具都只读，不会修改服务器任何状态。

### 你要实现的代码

`backend/src/ops_agent/loop.py` 中的两个函数（文件内有分步 TODO）：

1. `dispatch_tool_call(...)`：查工具 → 解析 JSON 参数 → 校验 → 执行 → 把任何失败转成工具错误结果。
2. `run_agent(...)`：完整循环——调用模型、判断 `tool_calls`、回填结果、循环直到最终回答或耗尽 `max_iterations` 预算。

支撑代码（工具定义、参数校验、SDK 消息转换）已经提供，不需要修改。

### 运行步骤

```bash
uv sync --project backend --dev
uv run --project backend pytest
```

初始状态：`test_tools.py` 通过；`test_loop.py` 因 `NotImplementedError` 失败——这是刻意保留的练习入口。

实现完成后，跑一次真实演示（会通过 SSH 只读查询 xinjiapo）：

```bash
uv run --project backend ops-agent ask "新加坡那台服务器磁盘还够用吗？顺便看下 nginx 服务是否正常。"
```

### 完成标准

- `uv run --project backend pytest` 全部通过。
- 演示中能看到模型**连续调用两个工具**，并给出带真实数据的回答。
- 能解释：
  - 为什么参数校验必须在执行之前？
  - 未知工具名 / 参数缺字段 / 主机未授权时，循环为什么必须继续而不是崩溃？
  - `tool_call_id` 的作用是什么？

### Python → Java 对照

| Python | Java 中的近似概念 |
|---|---|
| `tool_calls` 协议 | RPC 调用请求（方法名 + 参数） |
| tools 注册表 dict | `Map<String, Tool>` + 策略模式 |
| JSON Schema 校验 | Bean Validation / 参数校验注解 |
| `role="tool"` 回填 | 请求-响应配对（correlation id） |
| `max_iterations` 预算 | 重试/熔断的上限配置 |

### 限制

- 只读：不能重启服务、不能执行任意命令（后续课程才引入"审批 + 受限处置"）。
- 工具输出截断到 2000 字符，避免把整屏监控输出塞进上下文。
- 单次工具执行超时 15 秒，超时作为工具错误回传给模型。
