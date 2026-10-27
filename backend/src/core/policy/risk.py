"""AI 风险复核与五级风险映射。

AI 复核只提供信息，不改变策略决策；最终风险等级由策略效果与 AI 建议
共同映射，但硬拒绝永远保持 ``critical``。
"""

from __future__ import annotations

from typing import Any, Mapping

RISK_LEVELS = ("none", "low", "medium", "high", "critical")
RISK_LABELS = {
    "none": "无风险",
    "low": "低风险",
    "medium": "中风险",
    "high": "高风险",
    "critical": "非常危险",
}
RISK_GUIDANCE = {
    "none": "只读或低影响操作，可按策略直接执行。",
    "low": "影响有限，仍建议核对主机与参数。",
    "medium": "会改变外部状态，需要人工确认。",
    "high": "可能造成较大范围影响，请仔细核对命令与目标。",
    "critical": "灾难级或不可逆操作，即使确认也可能被策略拒绝。",
}
_RISK_RANK = {level: index for index, level in enumerate(RISK_LEVELS)}
_RISK_ALIASES = {
    "safe": "none",
    "unknown": "high",
    "moderate": "medium",
    "severe": "critical",
    "very_high": "critical",
    "very high": "critical",
    "very_dangerous": "critical",
}
# 这些代码代表无法静态确认或保守兜底，风险至少为 high。
_HIGH_RISK_CODES = frozenset(
    {
        "policy_opaque",
        "policy_unresolved",
        "policy_partial",
        "command_policy_missing",
        "tainted_context_escalation",
        "tool_policy_ask",
    }
)


def risk_rank(level: str) -> int:
    return _RISK_RANK.get(normalize_risk_level(level), _RISK_RANK["medium"])


def normalize_risk_level(value: Any, *, default: str = "medium") -> str:
    text = str(value or "").strip().lower()
    text = _RISK_ALIASES.get(text, text)
    if text in _RISK_RANK:
        return text
    return default if default in _RISK_RANK else "medium"


def risk_label(level: str) -> str:
    return RISK_LABELS[normalize_risk_level(level)]


def risk_guidance(level: str) -> str:
    return RISK_GUIDANCE[normalize_risk_level(level)]


def policy_risk_level(
    *,
    effect: str,
    code: str = "",
    dangerous: bool = False,
    parser_status: str = "",
) -> str:
    """把确定性策略结论映射到五级风险。

    这里不看模型：同样的命令与策略必须得到同样的等级。
    """
    effect = str(effect or "ask").lower()
    if effect == "deny":
        return "critical"
    if effect == "allow":
        return "high" if dangerous else "none"
    if dangerous:
        return "critical"
    if str(parser_status or "") in {"unresolved", "partial"}:
        return "high"
    if str(code or "") in _HIGH_RISK_CODES:
        return "high"
    return "medium"


def combine_risk_level(
    policy_level: str, risk_review: Mapping[str, Any] | None
) -> tuple[str, str]:
    """合并策略等级与 AI 建议；AI 只能提高展示等级，不能降低策略等级。"""
    base = normalize_risk_level(policy_level)
    if not isinstance(risk_review, Mapping) or risk_review.get("status") != "ok":
        return base, "policy"
    ai_level = normalize_risk_level(risk_review.get("risk"), default=base)
    if _RISK_RANK[ai_level] > _RISK_RANK[base]:
        return ai_level, "policy+ai"
    return base, "policy"


def approval_risk_fields(
    *,
    effect: str,
    code: str = "",
    dangerous: bool = False,
    parser_status: str = "",
    risk_review: Mapping[str, Any] | None = None,
) -> dict[str, str]:
    base = policy_risk_level(
        effect=effect,
        code=code,
        dangerous=dangerous,
        parser_status=parser_status,
    )
    level, source = combine_risk_level(base, risk_review)
    return {
        "risk_level": level,
        "risk_label": risk_label(level),
        "risk_source": source,
        "risk_guidance": risk_guidance(level),
    }


def review_command(
    *,
    client: Any,
    settings: Any,
    tool: str,
    arguments: Mapping[str, Any],
    parser_status: str,
    mode: str,
    matched_rules: list[str] | None = None,
    repo: Any | None = None,
    workspace_id: str | None = None,
) -> dict[str, Any] | None:
    from core.extensions.registry import risk_reviewers

    for reviewer in risk_reviewers():
        return reviewer.review(
            client=client,
            settings=settings,
            tool=tool,
            arguments=arguments,
            parser_status=parser_status,
            mode=mode,
            matched_rules=list(matched_rules or []),
            repo=repo,
            workspace_id=workspace_id,
        )
    return None
