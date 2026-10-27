"""按工具审批策略：direct / ask / deny 与确定性风险阈值。

该策略是命令策略之上的第二层：系统硬拒绝永远优先；``direct`` 只允许
在确定性风险不超过阈值时自动放行，不能把硬拒绝变成放行。
"""

from __future__ import annotations

import dataclasses
from typing import Any, Mapping

from core.policy.risk import policy_risk_level, risk_rank
from core.shell_safety import dangerous_command_reason

from ops_agent.command_policy import POLICY_TOOLS, SHELL_TOOLS, PolicyDecision

TOOL_POLICY_EFFECTS = ("direct", "ask", "deny")
TOOL_POLICY_EFFECT_LABELS = {
    "direct": "直接执行",
    "ask": "每次审批",
    "deny": "禁止执行",
}
RISK_THRESHOLD_LEVELS = ("none", "low", "medium", "high", "critical")
DEFAULT_RISK_THRESHOLD = "low"

TOOL_POLICY_CATALOG: tuple[dict[str, str], ...] = (
    {
        "tool_name": "run_command",
        "label": "远程命令（run_command）",
        "group": "Shell",
        "description": "执行 shell 命令；风险阈值只对无法静态确认的命令生效。",
    },
    {
        "tool_name": "run_shell",
        "label": "交互命令（run_shell）",
        "group": "Shell",
        "description": "full 模式下的交互式 shell 命令。",
    },
    {
        "tool_name": "restart_service",
        "label": "重启服务",
        "group": "服务",
        "description": "重启受管服务。",
    },
    {
        "tool_name": "docker_ps",
        "label": "Docker 列表",
        "group": "Docker",
        "description": "只读查看容器。",
    },
    {
        "tool_name": "docker_logs",
        "label": "Docker 日志",
        "group": "Docker",
        "description": "只读查看容器日志。",
    },
    {
        "tool_name": "docker_container_action",
        "label": "Docker 容器操作",
        "group": "Docker",
        "description": "启动/停止/重启/删除容器。",
    },
    {
        "tool_name": "k8s_get",
        "label": "K8s 查询",
        "group": "Kubernetes",
        "description": "只读查询 Kubernetes 资源。",
    },
    {
        "tool_name": "k8s_logs",
        "label": "K8s 日志",
        "group": "Kubernetes",
        "description": "只读查看 Pod 日志。",
    },
    {
        "tool_name": "k8s_rollout",
        "label": "K8s 滚动发布",
        "group": "Kubernetes",
        "description": "重启/回滚 Deployment。",
    },
    {
        "tool_name": "k8s_delete_pod",
        "label": "K8s 删除 Pod",
        "group": "Kubernetes",
        "description": "删除 Pod；系统命名空间始终硬拒绝。",
    },
)

_CATALOG_BY_TOOL = {item["tool_name"]: item for item in TOOL_POLICY_CATALOG}


def catalog_entry(tool_name: str) -> dict[str, str]:
    return dict(
        _CATALOG_BY_TOOL.get(
            tool_name,
            {
                "tool_name": tool_name,
                "label": tool_name,
                "group": "其他",
                "description": "",
            },
        )
    )


def normalize_effect(value: Any) -> str:
    text = str(value or "").strip().lower()
    if text not in TOOL_POLICY_EFFECTS:
        raise ValueError("effect 只能是 direct、ask 或 deny")
    return text


def normalize_threshold(value: Any) -> str | None:
    if value in (None, ""):
        return None
    text = str(value).strip().lower()
    if text not in RISK_THRESHOLD_LEVELS:
        raise ValueError("risk_threshold 只能是 none/low/medium/high/critical")
    return text


def tool_policy_snapshot(raw: Any) -> dict[str, dict[str, Any]]:
    """把 settings/repository 快照统一成 {tool_name: policy}。"""
    if raw is None:
        return {}
    if isinstance(raw, Mapping):
        policies = raw.get("policies")
        if isinstance(policies, Mapping):
            raw = policies
        if not isinstance(raw, Mapping):
            return {}
        result: dict[str, dict[str, Any]] = {}
        for tool_name, entry in raw.items():
            if not isinstance(entry, Mapping):
                continue
            try:
                effect = normalize_effect(entry.get("effect"))
            except ValueError:
                continue
            result[str(tool_name)] = {
                "tool_name": str(tool_name),
                "effect": effect,
                "risk_threshold": normalize_threshold(
                    entry.get("risk_threshold")
                ),
                "enabled": bool(entry.get("enabled", True)),
                "note": entry.get("note"),
            }
        return result
    return {}


def find_tool_policy(settings: Any, tool_name: str) -> dict[str, Any] | None:
    snapshot = tool_policy_snapshot(getattr(settings, "tool_policy", None))
    return snapshot.get(tool_name)


def apply_tool_policy(
    policy: PolicyDecision, entry: Mapping[str, Any] | None
) -> PolicyDecision:
    """把按工具策略叠加到命令策略结论上；硬拒绝始终优先。"""
    if not entry or not bool(entry.get("enabled", True)):
        return policy
    if policy.effect == "deny":
        return policy
    tool_name = str(entry.get("tool_name") or policy.tool)
    label = catalog_entry(tool_name)["label"]
    effect = str(entry.get("effect") or "ask")
    metadata = {**dict(policy.metadata), "tool_policy": dict(entry)}

    if effect == "deny":
        return dataclasses.replace(
            policy,
            effect="deny",
            code="tool_policy_deny",
            reason=f"工具「{label}」被设置为禁止执行",
            metadata=metadata,
        )
    if effect == "ask":
        if policy.effect == "allow":
            return dataclasses.replace(
                policy,
                effect="ask",
                code="tool_policy_ask",
                reason=f"工具「{label}」要求每次审批",
                metadata=metadata,
            )
        return dataclasses.replace(policy, metadata=metadata)

    # direct：只允许确定性低风险结论自动放行。
    if policy.effect == "allow":
        return dataclasses.replace(policy, metadata=metadata)
    dangerous = bool(
        policy.tool in SHELL_TOOLS
        and dangerous_command_reason(
            policy.normalized_command or policy.command_preview
        )
    )
    if dangerous:
        # 灾难性命令始终需要人工二次确认，任何阈值都不能把它变成自动放行。
        return dataclasses.replace(policy, metadata=metadata)
    threshold = normalize_threshold(entry.get("risk_threshold")) or (
        DEFAULT_RISK_THRESHOLD
    )
    level = policy_risk_level(
        effect=policy.effect,
        code=policy.code,
        parser_status=policy.parser_status,
    )
    if risk_rank(level) <= risk_rank(threshold):
        return dataclasses.replace(
            policy,
            effect="allow",
            code="tool_policy_direct",
            reason=(
                f"工具「{label}」允许直接执行"
                f"（确定性风险 {level} ≤ 阈值 {threshold}）"
            ),
            metadata=metadata,
        )
    return dataclasses.replace(policy, metadata=metadata)


def policy_tools() -> tuple[str, ...]:
    return tuple(sorted(POLICY_TOOLS))
