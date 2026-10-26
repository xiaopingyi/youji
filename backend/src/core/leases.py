"""授权租约范围：把一次审批收敛成可匹配的工具/主机/资源范围。"""

from __future__ import annotations

from collections.abc import Mapping
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from core.tools.types import Tool

LEASE_DEFAULT_MINUTES = 30
LEASE_MAX_MINUTES = 60
LEASE_SCOPE_KEYS = ("tool", "source", "host", "resource", "kind", "digest")

_NON_LEASABLE_TOOLS = frozenset(
    {
        "workspace_shell",
        "search_tools",
        "update_plan",
        "dispatch_subagent",
        "docker_ps",
        "docker_logs",
        "docker_container_action",
        "k8s_get",
        "k8s_logs",
        "k8s_rollout",
        "k8s_delete_pod",
    }
)


def _normalized(value: Any) -> str:
    return str(value or "").strip()


def _scope(
    tool: "Tool",
    *,
    source: str,
    host: str | None,
    resource: str | None,
    kind: str,
    label: str,
) -> dict[str, Any]:
    return {
        "tool": tool.name,
        "source": source,
        "host": host,
        "resource": resource,
        "kind": kind,
        "label": label,
        "digest": _normalized(getattr(tool, "config_digest", "")),
    }


def build_lease_scope(
    tool: "Tool",
    arguments: Mapping[str, Any] | None,
    *,
    permission_mode: str,
) -> dict[str, Any] | None:
    """返回租约范围；危险或不应批量的操作返回 None。

    租约只覆盖同一工具、来源、主机和资源。危险 Shell 永远不进入租约。
    """
    if permission_mode == "always_ask":
        return None
    if getattr(tool, "executor", "server") == "client":
        return None
    if tool.name in _NON_LEASABLE_TOOLS:
        return None

    parsed = dict(arguments or {})
    source = _normalized(getattr(tool, "source", "")) or "builtin"
    host = _normalized(parsed.get("host")) or None
    if source in {"mcp", "custom_http"} and not _normalized(
        getattr(tool, "config_digest", "")
    ):
        # 第三方工具没有配置摘要时不允许生成租约，避免租约脱离具体版本。
        return None

    if tool.name == "run_shell":
        # 任意 Shell 的审批必须绑定具体命令；主机级租约会让后续 ask 规则失效。
        return None

    if tool.name == "run_command":
        # 只读命令在策略通过后可直接执行；需要审批的情况一律来自具体命令，
        # 不能用主机级租约覆盖（尤其是敏感路径读取）。
        return None

    if tool.name == "restart_service":
        service = _normalized(parsed.get("service"))
        if not service:
            return None
        return _scope(
            tool,
            source=source,
            host=host,
            resource=service,
            kind="service",
            label=f"{host or '本地'} · 重启服务 {service}",
        )

    if source == "mcp":
        return _scope(
            tool,
            source=source,
            host=host,
            resource=None,
            kind="mcp_tool",
            label=f"MCP 工具 {tool.name}" + (f"（{host}）" if host else ""),
        )

    if source == "custom_http":
        return _scope(
            tool,
            source=source,
            host=host,
            resource=None,
            kind="http_tool",
            label=f"自定义工具 {tool.name}" + (f"（{host}）" if host else ""),
        )

    return _scope(
        tool,
        source=source,
        host=host,
        resource=None,
        kind="tool",
        label=f"{host or '本地'} · {tool.name}",
    )


def lease_matches(scope: Mapping[str, Any], candidate: Mapping[str, Any]) -> bool:
    """判断两个租约范围是否指向同一授权对象。"""
    return all(
        _normalized(scope.get(key)) == _normalized(candidate.get(key))
        for key in LEASE_SCOPE_KEYS
    )
