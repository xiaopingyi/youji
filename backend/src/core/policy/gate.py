"""通用权限闸门。

内核只负责执行语义：模式硬门、无人值守、来源可信度、租约与最严组合。
运维命令策略、SQL 规则等由领域 PolicyProvider 注入。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Mapping

from core.shell_safety import readonly_shell_command
from core.policy.contracts import PolicyContext, PolicyVerdict
from core.policy.registry import decide as decide_policy
from core.resources.registry import validate_binding
from core.tools.types import META_TOOLS, UNTRUSTED_SOURCES, Tool

GateEffect = Literal["allow", "ask", "deny"]

_READONLY_SHELL_TOOLS = frozenset({"run_command", "run_shell", "workspace_shell"})


def _readonly_shell_call(tool: Tool, arguments: Mapping[str, Any]) -> bool:
    """命令级只读判定：保留 sudo -n 的只读命令也不算扩大能力面。"""
    if tool.name not in _READONLY_SHELL_TOOLS:
        return False
    command = arguments.get("command")
    return isinstance(command, str) and readonly_shell_command(
        command, allow_sudo=True
    )


def _readonly_proof(
    tool: Tool, arguments: Mapping[str, Any], settings: Any
) -> bool:
    checker = getattr(tool, "read_only_check", None)
    if checker is None:
        return False
    try:
        return bool(checker(arguments, settings))
    except Exception:
        return False


def _policy_code(verdict: PolicyVerdict | None) -> str | None:
    if verdict is None:
        return None
    policy = (verdict.metadata or {}).get("policy")
    if isinstance(policy, Mapping):
        value = policy.get("code")
        return str(value) if value else None
    return None


def _policy_uncertain(verdict: PolicyVerdict | None) -> bool:
    if verdict is None:
        return False
    policy = (verdict.metadata or {}).get("policy")
    if not isinstance(policy, Mapping):
        return False
    return bool(policy.get("uncertain_rule_ids"))


@dataclass(frozen=True)
class GateDecision:
    effect: GateEffect
    code: str
    reason: str
    source: str
    read_only: bool
    destructive: bool
    metadata: Mapping[str, Any] = field(default_factory=dict)

    def as_event(self) -> dict[str, Any]:
        return {
            "effect": self.effect,
            "code": self.code,
            "reason": self.reason,
            "source": self.source,
            "read_only": self.read_only,
            "destructive": self.destructive,
            **dict(self.metadata),
        }


def _policy_metadata(verdict: PolicyVerdict | None) -> dict[str, Any]:
    return dict(verdict.metadata) if verdict is not None else {}


def _escalates_capability(tool: Tool) -> bool:
    """这次调用是否会扩大能力面（写、破坏、需审批、客户端执行）。

    只读调用不在此列：读到更多内容本身不是提权，
    被注入的指令要产生效果，最终必须落到"能改变外部世界"的调用上。
    """
    return (
        not bool(getattr(tool, "read_only", True))
        or bool(getattr(tool, "requires_approval", False))
        or bool(getattr(tool, "destructive", False))
        or getattr(tool, "executor", "server") == "client"
    )


def evaluate_tool_call(
    tool: Tool,
    arguments: Mapping[str, Any] | None,
    *,
    permission_mode: str,
    settings: Any = None,
    unattended: bool = False,
    lease_id: str | None = None,
    tainted: bool = False,
) -> GateDecision:
    """返回一次工具调用应当被放行、审批还是拒绝。

    ``unattended`` 用于定时任务等无人值守场景：任何需要审批的调用都会
    fail-closed 为拒绝，而不是等待一个不会到来的确认。

    ``tainted`` 表示本次运行已经读到过"含指令的不可信内容"（见
    ``core.security.trust``）。此时扩大能力面的调用必须重新审批——
    这一条不看模型是否听话，是确定性的兜底。
    """
    parsed = dict(arguments or {})
    source = str(getattr(tool, "source", "") or "")
    read_only = bool(getattr(tool, "read_only", False))
    destructive = bool(getattr(tool, "destructive", False))

    def decide(
        effect: GateEffect, code: str, reason: str, **metadata: Any
    ) -> GateDecision:
        if unattended and effect != "allow":
            return GateDecision(
                effect="deny",
                code="unattended_approval",
                reason="无人值守运行不允许需要审批的操作",
                source=source,
                read_only=read_only,
                destructive=destructive,
                metadata={
                    **metadata,
                    "original_effect": effect,
                    "original_code": code,
                },
            )
        return GateDecision(
            effect=effect,
            code=code,
            reason=reason,
            source=source,
            read_only=read_only,
            destructive=destructive,
            metadata=metadata,
        )

    if tool.name in META_TOOLS:
        return decide("allow", "meta_tool", "工具发现工具无需审批")

    if unattended and (
        getattr(tool, "executor", "server") == "client"
        or not read_only
        or bool(getattr(tool, "requires_approval", False))
    ):
        return GateDecision(
            effect="deny",
            code="unattended_unsafe_tool",
            reason="无人值守运行只允许无审批的只读工具",
            source=source,
            read_only=read_only,
            destructive=destructive,
        )

    if getattr(tool, "executor", "server") == "client":
        return decide("allow", "client_tool", "客户端工具由客户端执行")

    binding_error = validate_binding(settings, parsed)
    if binding_error is not None:
        return decide("deny", binding_error[0], binding_error[1])

    if tool.required_mode and permission_mode != tool.required_mode:
        return decide(
            "deny", tool.required_mode_code, tool.required_mode_reason
        )

    if tool.boundary_check is not None:
        boundary = tool.boundary_check(parsed, settings)
        if boundary is not None:
            code, reason = boundary
            return decide("ask", code, reason)

    ctx = PolicyContext(
        settings=settings,
        permission_mode=permission_mode,
        unattended=unattended,
    )
    verdict = decide_policy(tool, parsed, ctx)
    metadata = _policy_metadata(verdict)

    if verdict is not None and verdict.effect == "deny":
        return decide("deny", verdict.code, verdict.reason, **metadata)
    if verdict is not None and verdict.effect == "ask":
        # 只读证明/精确命令租约只覆盖“命令策略无法静态确认”这一类询问；
        # 系统敏感路径、用户规则、按工具策略的询问仍然保留。
        if _policy_code(verdict) == "policy_unresolved" and not _policy_uncertain(
            verdict
        ):
            if _readonly_proof(tool, parsed, settings):
                return decide(
                    "allow",
                    "readonly_proof",
                    "只读命令已通过静态证明，自动执行",
                    **metadata,
                )
            if lease_id:
                return decide(
                    "allow",
                    "lease_active",
                    "命中本次运行的同命令授权租约",
                    lease_id=lease_id,
                    **metadata,
                )
        return decide("ask", verdict.code, verdict.reason, **metadata)

    # 读到过"含指令的不可信内容"后，任何扩大能力面的调用都要重新确认。
    # 位置很关键：放在 deny 之后（deny 更严），放在所有 allow 之前（full 模式也不例外）。
    # 命令级只读调用不在此列：继续查看日志/配置不会产生外部影响，
    # 否则排查注入内容时每一步读取都会被逐条审批。
    if (
        tainted
        and _escalates_capability(tool)
        and not _readonly_shell_call(tool, parsed)
    ):
        return decide(
            "ask",
            "tainted_context_escalation",
            "上下文中已出现不可信指令内容，该操作会扩大权限范围，需要重新确认",
            tainted=True,
            **metadata,
        )

    # 本地工作区的只读命令（oci 查询、grep/awk 读配置等）直接执行，
    # 涉及写盘、提权、服务变更的命令仍按 always_ask 逐条审批。
    if tool.name == "workspace_shell":
        if _readonly_proof(tool, parsed, settings):
            return decide(
                "allow",
                "workspace_shell_readonly",
                "本地只读命令自动执行",
                **metadata,
            )
        if lease_id:
            return decide(
                "allow",
                "lease_active",
                "命中本次运行的同命令授权租约",
                lease_id=lease_id,
                **metadata,
            )

    if tool.always_ask:
        # 用户显式授予的租约优先于 always_ask：文件写入等工具按目录授权后，
        # 同一目录内的后续操作不再逐条打断。
        if lease_id:
            return decide(
                "allow",
                "lease_active",
                "命中有效授权租约",
                lease_id=lease_id,
                **metadata,
            )
        return decide(
            "ask",
            tool.always_ask_code,
            tool.always_ask_reason,
            **metadata,
        )

    if tool.policy_driven:
        if permission_mode == "always_ask":
            return decide("ask", "always_ask", "当前模式要求每次审批", **metadata)
        if tool.read_only and not tool.requires_approval:
            return decide(
                "allow",
                verdict.code if verdict is not None else "readonly_tool",
                verdict.reason
                if verdict is not None
                else "只读结构化工具自动执行",
                **metadata,
            )
        if permission_mode == "full":
            return decide(
                "allow",
                verdict.code if verdict is not None else "full_access",
                verdict.reason
                if verdict is not None
                else "完全访问模式允许内建非灾难操作",
                **metadata,
            )
        if lease_id:
            return decide(
                "allow",
                "lease_active",
                "命中有效授权租约",
                lease_id=lease_id,
            )
        return decide(
            "ask",
            "tool_requires_approval",
            "工具声明需要审批",
            **metadata,
        )

    if permission_mode == "full":
        if source in UNTRUSTED_SOURCES and (
            not read_only
            or destructive
            or bool(getattr(tool, "requires_approval", False))
        ):
            if lease_id:
                return decide(
                    "allow",
                    "lease_active",
                    "命中有效授权租约",
                    lease_id=lease_id,
                )
            return decide(
                "ask",
                "untrusted_full_access",
                "第三方工具在完全访问模式下仍需审批",
            )
        return decide(
            "allow", "full_access", "完全访问模式允许内建非灾难操作"
        )

    if permission_mode == "always_ask":
        return decide("ask", "always_ask", "当前模式要求每次审批")

    if permission_mode == "auto":
        if bool(getattr(tool, "requires_approval", False)):
            if lease_id:
                return decide(
                    "allow",
                    "lease_active",
                    "命中有效授权租约",
                    lease_id=lease_id,
                )
            return decide("ask", "tool_requires_approval", "工具声明需要审批")
        return decide("allow", "auto_allowed", "只读或已审核工具自动执行")

    return decide(
        "ask", "unknown_mode", f"未知权限模式 {permission_mode}，保守要求审批"
    )


def requires_approval_for(
    tool: Tool,
    permission_mode: str,
    arguments: Mapping[str, Any] | None = None,
    *,
    settings: Any = None,
    unattended: bool = False,
    tainted: bool = False,
) -> bool:
    decision = evaluate_tool_call(
        tool,
        arguments,
        permission_mode=permission_mode,
        settings=settings,
        unattended=unattended,
        tainted=tainted,
    )
    return decision.effect != "allow"
