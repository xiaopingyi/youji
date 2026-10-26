"""项目服务器范围：全局授权、项目成员与会话选择取交集。"""

from __future__ import annotations

from typing import Any, Iterable

from ops_agent.config import Settings


def project_server_ids(repo: Any, workspace_id: str | None) -> list[str]:
    if not workspace_id:
        return []
    return [
        str(item.resource_id)
        for item in repo.list_project_resources(workspace_id)
        if item.resource_type == "server" and item.enabled
    ]


def resolve_server_scope(
    repo: Any,
    settings: Settings,
    *,
    workspace_id: str | None = None,
    requested: Iterable[str] | None = None,
    session_alias: str | None = None,
) -> list[str]:
    """返回本次操作实际允许的服务器别名。

    有项目时必须由项目显式声明成员；项目未绑定服务器时不回退成全部主机。
    """
    allowed = set(getattr(settings, "target_hosts", ()) or ())
    if workspace_id:
        allowed &= set(project_server_ids(repo, workspace_id))
    if session_alias:
        allowed &= {session_alias}
    if requested is not None:
        allowed &= set(requested)
    return sorted(allowed)


def ensure_server_in_scope(
    repo: Any,
    settings: Settings,
    *,
    workspace_id: str | None,
    server_id: str,
    session_alias: str | None = None,
) -> None:
    scope = resolve_server_scope(
        repo,
        settings,
        workspace_id=workspace_id,
        requested=[server_id],
        session_alias=session_alias,
    )
    if server_id not in scope:
        raise ValueError(f"服务器 {server_id} 不在当前项目授权范围")
