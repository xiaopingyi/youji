"""工具类型：内核只认识能力描述，不认识服务器、Shell 或数据库。"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from core.tools.errors import PERMANENT, TRANSIENT
from core.tools.errors import annotate as errors_annotate
from core.tools.errors import hint as errors_hint

AGENT_DELEGATION_TOOL = "dispatch_subagent"
CHECK_SUBAGENT_TOOL = "check_subagent"
COMPLETE_GOAL_TOOL = "complete_goal"
UPDATE_PLAN_TOOL = "update_plan"
ASK_USER_QUESTION_TOOL = "AskUserQuestion"
READ_CONTEXT_REF_TOOL = "read_context_ref"
SEARCH_SESSION_HISTORY_TOOL = "search_session_history"

META_TOOLS = frozenset({"search_tools", UPDATE_PLAN_TOOL, CHECK_SUBAGENT_TOOL, COMPLETE_GOAL_TOOL})
UNTRUSTED_SOURCES = frozenset({"mcp", "custom_http"})

BoundaryCheck = Callable[[Mapping[str, Any], Any], tuple[str, str] | None]
ToolValidator = Callable[[Mapping[str, Any], Any], list[str]]
ReadOnlyCheck = Callable[[Mapping[str, Any], Any], bool]


@dataclass(frozen=True)
class Tool:
    name: str
    description: str
    parameters: dict[str, Any]
    runner: Callable[[dict[str, Any], Any], str]
    requires_approval: bool = False
    source: str = "builtin"
    domain: str | None = None
    tags: tuple[str, ...] = ()
    read_only: bool = True
    destructive: bool = False
    version: str = "1.0"
    defer_loading: bool = False
    executor: str = "server"
    config_digest: str = ""
    # 领域包通过这些声明把“怎么判”交给内核，而不是让内核写死工具名。
    policy_driven: bool = False
    required_mode: str | None = None
    required_mode_code: str = "mode_required"
    required_mode_reason: str = "当前权限模式不允许该工具"
    required_mode_approval_reason: str | None = None
    always_ask: bool = False
    always_ask_code: str = "always_ask"
    always_ask_reason: str = "该工具始终需要人工确认"
    boundary_check: BoundaryCheck | None = None
    validator: ToolValidator | None = None
    approval_summary: Callable[[Mapping[str, Any]], str] | None = None
    # 工具输出是否属于"数据而非指令"：untrusted 会被包进内容边界，
    # 命中注入特征时还会收紧后续写操作的审批。留空按 source 推断。
    # 放在最后，避免改变既有位置参数的含义。
    content_trust: str = ""
    # 领域包可声明“能否确定性证明本次调用只读”；内核只在策略本来要因
    # “无法静态确认”而审批时使用它，命中用户/系统规则的询问不受影响。
    read_only_check: ReadOnlyCheck | None = None


@dataclass(frozen=True)
class ToolExecution:
    ok: bool
    content: str
    # 失败时标明能不能重试，避免让模型从散文里猜（见 core/tools/errors.py）
    error_class: str = ""
    error_code: str = ""

    @property
    def retryable(self) -> bool:
        return not self.ok and self.error_class == TRANSIENT


def failed(content: str, *, error_class: str = PERMANENT, error_code: str = "") -> ToolExecution:
    """构造带分类的失败结果：结构化标记 + 一句话处置建议。"""
    text = errors_annotate(content, error_class, error_code)
    advice = errors_hint(error_class)
    if advice:
        text = f"{text}\n处置建议：{advice}"
    return ToolExecution(
        False,
        text,
        error_class=error_class,
        error_code=error_code,
    )
