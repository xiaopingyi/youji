"""工具类型：内核只认识能力描述，不认识服务器、Shell 或数据库。"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

AGENT_DELEGATION_TOOL = "dispatch_subagent"
UPDATE_PLAN_TOOL = "update_plan"
READ_CONTEXT_REF_TOOL = "read_context_ref"
SEARCH_SESSION_HISTORY_TOOL = "search_session_history"

META_TOOLS = frozenset({"search_tools", UPDATE_PLAN_TOOL})
UNTRUSTED_SOURCES = frozenset({"mcp", "custom_http"})

BoundaryCheck = Callable[[Mapping[str, Any], Any], tuple[str, str] | None]
ToolValidator = Callable[[Mapping[str, Any], Any], list[str]]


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


@dataclass(frozen=True)
class ToolExecution:
    ok: bool
    content: str
