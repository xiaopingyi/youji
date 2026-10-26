"""内核自带工具：计划、子智能体调度、知识检索与客户端工具。

知识检索的具体实现由装配层注入，内核不依赖任何存储或检索后端。
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from typing import Any

from core.tools.types import (
    AGENT_DELEGATION_TOOL,
    READ_CONTEXT_REF_TOOL,
    SEARCH_SESSION_HISTORY_TOOL,
    UPDATE_PLAN_TOOL,
    Tool,
)

KnowledgeSearch = Callable[[str, int, Any], str]


def _client_tool_not_executable(arguments: dict[str, Any], settings: Any) -> str:
    del arguments, settings
    raise ValueError("客户端工具必须由客户端执行")


def _agent_delegation_not_executable(arguments: dict[str, Any], settings: Any) -> str:
    del arguments, settings
    raise ValueError("子智能体调度必须由运行时执行")


def _update_plan_not_executable(arguments: dict[str, Any], settings: Any) -> str:
    del arguments, settings
    return "待办清单已更新"


def _update_plan_tool() -> Tool:
    return Tool(
        name=UPDATE_PLAN_TOOL,
        description=(
            "更新当前任务的待办清单，仅用于复杂任务。跨主机、多检查维度或"
            "多阶段写操作的任务开始时先列出 3-6 个可验证步骤；执行中把当前"
            "步骤设为 in_progress、完成后设为 completed，同一时间最多一个 "
            "in_progress。每次必须提交完整清单（全部步骤的最新状态），不是"
            "只提交变化项。单次查询、单条命令不要调用。"
        ),
        parameters={
            "type": "object",
            "properties": {
                "items": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 8,
                    "items": {
                        "type": "object",
                        "properties": {
                            "title": {
                                "type": "string",
                                "description": "一句可验证的步骤描述",
                            },
                            "status": {
                                "type": "string",
                                "enum": ["pending", "in_progress", "completed"],
                            },
                        },
                        "required": ["title", "status"],
                    },
                }
            },
            "required": ["items"],
        },
        runner=_update_plan_not_executable,
        domain="meta",
        tags=("meta", "plan", "readonly"),
    )


def _delegation_tool() -> Tool:
    return Tool(
        name=AGENT_DELEGATION_TOOL,
        description=(
            "把一个独立任务派给已发布的子智能体执行，并返回子智能体的最终答复。"
            "子智能体使用自己的提示词、工具集和模型，不继承当前对话历史。"
        ),
        parameters={
            "type": "object",
            "properties": {
                "agent_id": {
                    "type": "string",
                    "description": "已发布智能体的 ID",
                },
                "task": {
                    "type": "string",
                    "description": "完整、独立的任务描述，子智能体只能看到这段文字",
                },
            },
            "required": ["agent_id", "task"],
        },
        runner=_agent_delegation_not_executable,
        source="builtin",
        domain="agent",
        tags=("agent", "delegate", "readonly"),
    )


def _knowledge_tool(knowledge_search: KnowledgeSearch) -> Tool:
    def run(arguments: dict[str, Any], settings: Any) -> str:
        return knowledge_search(
            str(arguments.get("query") or ""),
            int(arguments.get("top_k") or 5),
            settings,
        )

    return Tool(
        name="search_knowledge",
        description=(
            "检索运维知识库（运维手册、历史工单等），返回带出处的文档片段。"
            "当前工作区的文档与全局文档会一起检索。只读操作。"
        ),
        parameters={
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "检索问题或关键词"},
                "top_k": {"type": "integer", "description": "返回条数（1-10，默认 5）"},
            },
            "required": ["query"],
        },
        runner=run,
        domain="knowledge",
        tags=("rag", "readonly"),
    )


def _client_tools() -> dict[str, Tool]:
    return {
        "client__echo": Tool(
            name="client__echo",
            description=(
                "客户端回显工具：由桌面/网页客户端执行，把 text 原样返回。"
                "用于验证客户端工具协议，不访问服务器。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "text": {"type": "string", "description": "要回显的文本"},
                },
                "required": ["text"],
            },
            runner=_client_tool_not_executable,
            source="client",
            domain="client",
            tags=("client", "readonly"),
            executor="client",
        ),
        "client__local_time": Tool(
            name="client__local_time",
            description="客户端本地时间工具：由桌面/网页客户端返回其当前时间，用于验证客户端执行链路。",
            parameters={"type": "object", "properties": {}},
            runner=_client_tool_not_executable,
            source="client",
            domain="client",
            tags=("client", "readonly"),
            executor="client",
        ),
    }


def build_core_tools(
    *,
    repo: Any = None,
    knowledge_search: KnowledgeSearch | None = None,
) -> dict[str, Tool]:
    tools: dict[str, Tool] = {
        UPDATE_PLAN_TOOL: _update_plan_tool(),
        **_client_tools(),
    }
    if repo is not None:
        tools[AGENT_DELEGATION_TOOL] = _delegation_tool()
    if repo is not None and knowledge_search is not None:
        tools["search_knowledge"] = _knowledge_tool(knowledge_search)
    return tools


__all__ = [
    "build_core_tools",
    "READ_CONTEXT_REF_TOOL",
    "SEARCH_SESSION_HISTORY_TOOL",
]
