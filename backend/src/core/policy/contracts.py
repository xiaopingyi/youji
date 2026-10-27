"""策略契约：领域包只提供判定，内核负责强制执行。"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Mapping, Protocol

Effect = Literal["allow", "ask", "deny"]


@dataclass(frozen=True)
class PolicyContext:
    settings: Any = None
    permission_mode: str = "auto"
    unattended: bool = False
    repo: Any = None
    extra: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class PolicyVerdict:
    effect: str
    code: str
    reason: str
    metadata: Mapping[str, Any] = field(default_factory=dict)
    rule_ids: tuple[str, ...] = ()
    # 领域相关的附加信息（如命令指纹、审批字段），内核不解释。
    details: Mapping[str, Any] = field(default_factory=dict)


class PolicyProvider(Protocol):
    def handles(self, tool: Any) -> bool: ...

    def decide(
        self, tool: Any, arguments: Mapping[str, Any], ctx: PolicyContext
    ) -> PolicyVerdict | None: ...

    def revalidate(
        self, tool: Any, arguments: Mapping[str, Any], ctx: PolicyContext
    ) -> PolicyVerdict | None: ...

    def can_revalidate(self, ctx: PolicyContext) -> bool: ...


class BasePolicyProvider:
    def handles(self, tool: Any) -> bool:
        del tool
        return False

    def decide(
        self, tool: Any, arguments: Mapping[str, Any], ctx: PolicyContext
    ) -> PolicyVerdict | None:
        del tool, arguments, ctx
        return None

    def revalidate(
        self, tool: Any, arguments: Mapping[str, Any], ctx: PolicyContext
    ) -> PolicyVerdict | None:
        return self.decide(tool, arguments, ctx)

    def can_revalidate(self, ctx: PolicyContext) -> bool:
        del ctx
        return True


class RiskReviewer(Protocol):
    def review(
        self,
        *,
        client: Any,
        settings: Any,
        tool: str,
        arguments: Mapping[str, Any],
        parser_status: str,
        mode: str,
        matched_rules: list[str],
        repo: Any | None = None,
        workspace_id: str | None = None,
    ) -> dict[str, Any] | None: ...
