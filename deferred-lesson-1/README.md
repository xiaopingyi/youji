# Remote Ops Agent

这是一个从零构建服务器运维 Agent 的学习项目。第一阶段只做结构化诊断，不执行任何服务器命令。

## 第一课：LLM API 与结构化输出

目标：实现 `backend/src/ops_agent/diagnosis.py` 中的 `diagnose()`，理解一次完整调用：

```text
运维问题 -> messages -> LLM API -> JSON 字符串 -> Pydantic 模型
```

对应到熟悉的 Java 概念：

| Python | Java 中的近似概念 |
|---|---|
| `Diagnosis(BaseModel)` | 带校验的 DTO |
| `Settings` dataclass | 配置 POJO |
| `pytest` | JUnit |
| `MagicMock` | Mockito mock |
| 类型标注 `str | None` | `Optional<String>` |

### 运行步骤

从项目根目录执行：

```bash
uv sync --project backend --dev
uv run --project backend pytest
```

初始状态下，配置测试应该通过，诊断测试会因为 `NotImplementedError` 失败。这是刻意保留的练习入口。

完成 `diagnose()` 后，再运行测试。全部通过后调用真实 API：

```bash
uv run --project backend ops-agent "服务器磁盘使用率达到92%"
```

### 完成标准

- `uv run --project backend pytest` 全部通过。
- 真实 API 返回可被解析的 JSON。
- 能解释 `system` 和 `user` 消息的职责差异。
- 能解释为什么不能只相信模型返回的字符串，而要经过 Pydantic 校验。

### 限制

当前版本不是完整 Agent：它没有工具、没有循环，也不能读取服务器状态。第二课会加入第一个只读工具，并比较“让用户提供数据”和“让模型主动调用工具”的区别。
