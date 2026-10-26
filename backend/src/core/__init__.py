"""通用 Agent 内核。

约束：core 及其子包不得 import ops_agent 或任何垂直领域包。
领域能力通过 core.extensions 的契约注入。
"""
