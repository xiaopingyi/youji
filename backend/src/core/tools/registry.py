"""内核自带工具：计划、子智能体调度、知识检索与客户端工具。

知识检索的具体实现由装配层注入，内核不依赖任何存储或检索后端。
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from typing import Any

from core.tools.types import (
    AGENT_DELEGATION_TOOL,
    ASK_USER_QUESTION_TOOL,
    CHECK_SUBAGENT_TOOL,
    COMPLETE_GOAL_TOOL,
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
        approval_summary=lambda arguments: "计划审批：" + "；".join(
            str(item.get("title") or "")
            for item in (arguments.get("items") or [])
            if isinstance(item, dict)
        ),
        domain="meta",
        tags=("meta", "plan", "readonly"),
    )


def _delegation_tool() -> Tool:
    return Tool(
        name=AGENT_DELEGATION_TOOL,
        description=(
            "把一个独立任务派给已发布的子智能体执行。"
            "子智能体使用自己的提示词、工具集和模型，不继承当前对话历史。"
            "background=true 时立即返回 child_run_id，子任务独立执行，之后用 "
            "check_subagent 查询结果；background=false 时等待并返回最终答复。"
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
                "background": {
                    "type": "boolean",
                    "description": "是否后台执行；默认 false（等待结果）",
                },
            },
            "required": ["agent_id", "task"],
        },
        runner=_agent_delegation_not_executable,
        source="builtin",
        domain="agent",
        tags=("agent", "delegate", "readonly"),
    )


def _complete_goal_tool() -> Tool:
    return Tool(
        name=COMPLETE_GOAL_TOOL,
        description=(
            "目标模式专用：当目标已经满足验收标准时调用，停止自动续跑并记录完成证据。"
            "不要在目标未完成或仍有阻塞时调用。"
        ),
        parameters={
            "type": "object",
            "properties": {
                "summary": {
                    "type": "string",
                    "description": "目标已完成的简要说明",
                },
                "evidence": {
                    "type": "string",
                    "description": "验证证据，例如测试结果、命令输出摘要",
                },
            },
            "required": ["summary"],
        },
        runner=_agent_delegation_not_executable,
        domain="meta",
        tags=("meta", "goal", "readonly"),
    )


def _check_subagent_tool() -> Tool:
    return Tool(
        name=CHECK_SUBAGENT_TOOL,
        description=(
            "查询当前运行派发的后台子任务状态和最终答复。"
            "只用于 dispatch_subagent(background=true) 返回的 child_run_id。"
        ),
        parameters={
            "type": "object",
            "properties": {
                "run_id": {
                    "type": "string",
                    "description": "派发时返回的 child_run_id",
                },
            },
            "required": ["run_id"],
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


def _validate_ask_user_question(
    arguments: dict[str, Any], settings: Any
) -> list[str]:
    del settings
    questions = arguments.get("questions")
    if not isinstance(questions, list) or not questions:
        return ["questions 必须是非空数组"]
    problems: list[str] = []
    if len(questions) > 4:
        problems.append("一次最多提 4 个问题")
    for index, item in enumerate(questions):
        prefix = f"questions[{index}]"
        if not isinstance(item, dict):
            problems.append(f"{prefix} 必须是对象")
            continue
        question = item.get("question")
        if not isinstance(question, str) or not question.strip():
            problems.append(f"{prefix}.question 不能为空")
        elif len(question) > 500:
            problems.append(f"{prefix}.question 过长（最多 500 字）")
        header = item.get("header")
        if header is not None and (
            not isinstance(header, str) or len(header) > 24
        ):
            problems.append(f"{prefix}.header 必须是不超过 24 字的字符串")
        multi = item.get("multiSelect")
        if multi is not None and not isinstance(multi, bool):
            problems.append(f"{prefix}.multiSelect 必须是布尔值")
        options = item.get("options")
        if not isinstance(options, list) or not 2 <= len(options) <= 4:
            problems.append(f"{prefix}.options 必须是 2-4 个选项")
            continue
        labels: set[str] = set()
        for opt_index, option in enumerate(options):
            opt_prefix = f"{prefix}.options[{opt_index}]"
            if not isinstance(option, dict):
                problems.append(f"{opt_prefix} 必须是对象")
                continue
            label = option.get("label")
            if not isinstance(label, str) or not label.strip():
                problems.append(f"{opt_prefix}.label 不能为空")
                continue
            normalized = label.strip()
            if len(normalized) > 80:
                problems.append(f"{opt_prefix}.label 过长（最多 80 字）")
            if normalized in labels:
                problems.append(f"{opt_prefix}.label 重复：{normalized}")
            labels.add(normalized)
            description = option.get("description")
            if description is not None and (
                not isinstance(description, str) or len(description) > 200
            ):
                problems.append(
                    f"{opt_prefix}.description 必须是不超过 200 字的字符串"
                )
    return problems


def _ask_user_question_tool() -> Tool:
    return Tool(
        name=ASK_USER_QUESTION_TOOL,
        description=(
            "当你确实需要用户在几个方案或操作之间拍板，且无法从上下文、代码或"
            "安全默认值推断时，向用户发起结构化提问。用户会在界面上直接点选或"
            "输入答案；不要在正文里列 A/B/C 让用户手打。规则：一次 1-4 个问题，"
            "每题 2-4 个选项；选项 label 简短，description 说明影响或代价；可多选"
            "时设 multiSelect=true；推荐项放在第一个并在 label 末尾标注（推荐）。"
            "不要用它确认工具授权、审批或“是否继续”，这些有专门按钮；能自行判断"
            "的事不要问。用户跳过时按合理默认继续，并在结论中说明假设。"
        ),
        parameters={
            "type": "object",
            "properties": {
                "questions": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 4,
                    "description": "要问用户的问题列表",
                    "items": {
                        "type": "object",
                        "properties": {
                            "header": {
                                "type": "string",
                                "description": "短标题（可选，最多 24 字）",
                            },
                            "question": {
                                "type": "string",
                                "description": "完整问题，说明需要用户决定什么",
                            },
                            "options": {
                                "type": "array",
                                "minItems": 2,
                                "maxItems": 4,
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "label": {
                                            "type": "string",
                                            "description": "选项文字（简短）",
                                        },
                                        "description": {
                                            "type": "string",
                                            "description": "选项说明（可选，影响/代价）",
                                        },
                                    },
                                    "required": ["label"],
                                },
                            },
                            "multiSelect": {
                                "type": "boolean",
                                "description": "是否允许多选",
                            },
                        },
                        "required": ["question", "options"],
                    },
                }
            },
            "required": ["questions"],
        },
        runner=_client_tool_not_executable,
        source="client",
        domain="client",
        tags=("client", "readonly", "interaction"),
        executor="client",
        validator=_validate_ask_user_question,
    )


def _client_tools() -> dict[str, Tool]:
    return {
        ASK_USER_QUESTION_TOOL: _ask_user_question_tool(),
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
        tools[CHECK_SUBAGENT_TOOL] = _check_subagent_tool()
        tools[COMPLETE_GOAL_TOOL] = _complete_goal_tool()
    if repo is not None and knowledge_search is not None:
        tools["search_knowledge"] = _knowledge_tool(knowledge_search)
    return tools


__all__ = [
    "build_core_tools",
    "READ_CONTEXT_REF_TOOL",
    "SEARCH_SESSION_HISTORY_TOOL",
]
