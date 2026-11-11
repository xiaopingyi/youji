"""授权租约范围：把一次审批收敛成可匹配的工具/主机/资源范围。"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Mapping
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from core.tools.types import Tool

LEASE_DEFAULT_MINUTES = 30
LEASE_MAX_MINUTES = 60
LEASE_SCOPE_KEYS = ("tool", "source", "host", "resource", "kind", "digest")

_NON_LEASABLE_TOOLS = frozenset(
    {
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

# 只有“读起来像诊断”的命令才允许生成同命令租约；变更/写盘/凭据一律逐条审批。
_SHELL_CHANGE_MARKERS = re.compile(
    r"(?<![0-9&])>{1,2}(?!\s*/dev/null)"
    r"|<<"
    r"|\b(rm|mv|cp|ln|tee|truncate|chmod|chown|kill|pkill|reboot|shutdown)\b"
    r"|\bsed\s+-i|\bsystemctl\s+(restart|stop|start|enable|disable|daemon-reload)"
    r"|\bdocker\s+(rm|run|stop|start|restart|compose|cp|build|pull|push)"
    r"|\b(pip|pip3|npm|yarn|apt|apt-get|yum|dnf|brew)\s+(install|remove|uninstall|update|upgrade)"
    r"|\bcrontab\s+(-e|-r)"
    r"|\b(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|TRUNCATE|GRANT|REVOKE)\b",
    re.IGNORECASE,
)
_SHELL_SECRET_MARKERS = re.compile(
    r"(\.env|\.ssh/|id_rsa|id_ed25519|credential|secret|\.pem\b|\.key\b|\.netrc|\.pgpass)",
    re.IGNORECASE,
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

    if tool.name == "run_shell" or tool.name == "workspace_shell":
        # 只对“同一条命令”放行：不会把主机级能力扩大成任意命令。
        command = _normalized(parsed.get("command"))
        if not command:
            return None
        if _SHELL_CHANGE_MARKERS.search(command) or _SHELL_SECRET_MARKERS.search(
            command
        ):
            return None
        return _scope(
            tool,
            source=source,
            host=host,
            resource=hashlib.sha256(command.encode("utf-8")).hexdigest(),
            kind="exact_command",
            label=f"{host or '本地'} · 本次运行内重复执行同一命令",
        )

    if tool.name == "run_command":
        # 只读命令在策略通过后可直接执行；需要审批的情况一律来自具体命令，
        # 不能用主机级租约覆盖（尤其是敏感路径读取）。
        return None

    if tool.name in {"remote_file_write", "remote_file_delete", "file_backup_create"}:
        path = _normalized(parsed.get("path"))
        if not path.startswith("/"):
            return None
        directory = path.rsplit("/", 1)[0] or "/"
        return _scope(
            tool,
            source=source,
            host=host,
            resource=directory,
            kind="dir",
            label=f"{host or '目标主机'} · 目录 {directory} 内的文件操作",
        )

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
