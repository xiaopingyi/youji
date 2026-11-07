"""P0 运维工具：Wiki 检索与远程文件/备份操作。

所有远端写操作显式声明 always_ask；工具只通过服务层执行，不在这里拼 Shell。
"""

from __future__ import annotations

import dataclasses
import json
from typing import Any, Mapping

from core.secret_store import SecretBox
from core.tools.types import Tool

from ops_agent.ops.backup import BackupService
from ops_agent.ops.jobs import enqueue_scan, enqueue_wiki_refresh
from ops_agent.ops.scope import ensure_server_in_scope


def _workspace(arguments: Mapping[str, Any], settings: Any) -> str:
    value = str(arguments.get("workspace_id") or "").strip()
    if value:
        return value
    value = str(getattr(settings, "knowledge_workspace_id", "") or "").strip()
    if not value:
        raise ValueError("缺少 workspace_id（当前会话未绑定项目）")
    return value


def _host_validator(arguments: Mapping[str, Any], settings: Any) -> list[str]:
    host = arguments.get("host")
    if not isinstance(host, str) or not host:
        return ["host 不能为空"]
    if host not in (getattr(settings, "target_hosts", ()) or ()):
        return [f"主机 {host} 不在授权列表"]
    return []


def _path_validator(arguments: Mapping[str, Any], settings: Any) -> list[str]:
    problems = _host_validator(arguments, settings)
    path = arguments.get("path")
    if not isinstance(path, str) or not path.startswith("/"):
        problems.append("path 必须是绝对路径")
    elif ".." in path.split("/"):
        problems.append("path 不能包含 ..")
    return problems


def _workspace_validator(arguments: Mapping[str, Any], settings: Any) -> list[str]:
    try:
        _workspace(arguments, settings)
    except ValueError as exc:
        return [str(exc)]
    return []


def _propose_validator(arguments: Mapping[str, Any], settings: Any) -> list[str]:
    problems = _workspace_validator(arguments, settings)
    if not str(arguments.get("title") or "").strip():
        problems.append("title 不能为空")
    if not str(arguments.get("tool_name") or "").strip():
        problems.append("tool_name 不能为空")
    servers = arguments.get("servers")
    if not isinstance(servers, list) or not servers:
        problems.append("servers 至少要有一台服务器")
    if not isinstance(arguments.get("arguments"), dict):
        problems.append("arguments 必须是 JSON 对象")
    if arguments.get("verify_arguments") is not None and not isinstance(
        arguments.get("verify_arguments"), dict
    ):
        problems.append("verify_arguments 必须是 JSON 对象")
    if arguments.get("rollback_arguments") is not None and not isinstance(
        arguments.get("rollback_arguments"), dict
    ):
        problems.append("rollback_arguments 必须是 JSON 对象")
    return problems


def _write_validator(arguments: Mapping[str, Any], settings: Any) -> list[str]:
    problems = _path_validator(arguments, settings)
    problems.extend(_workspace_validator(arguments, settings))
    content = arguments.get("content")
    if not isinstance(content, str):
        problems.append("content 必须是字符串")
    elif len(content.encode("utf-8")) > 1_000_000:
        problems.append("content 不能超过 1MB")
    return problems


def _service(repo: Any, settings: Any) -> BackupService:
    return BackupService(repo, settings, SecretBox())


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, default=str)


def build_ops_repo_tools(repo: Any) -> dict[str, Tool]:
    def wiki_search(arguments: dict[str, Any], settings: Any) -> str:
        workspace = _workspace(arguments, settings)
        pages = repo.search_wiki_pages(workspace, str(arguments.get("query") or ""))
        return _json(
            [
                {
                    "page_id": page.id,
                    "title": page.title,
                    "category": page.category,
                    "scope_type": page.scope_type,
                    "scope_id": page.scope_id,
                    "content": page.content_md[:1200],
                    "updated_at": page.updated_at,
                }
                for page in pages
            ]
        )

    def wiki_read(arguments: dict[str, Any], settings: Any) -> str:
        page = None
        page_id = str(arguments.get("page_id") or "").strip()
        if page_id:
            page = repo.get_wiki_page_by_id(page_id)
        else:
            workspace = _workspace(arguments, settings)
            page = repo.get_wiki_page(
                workspace,
                "server",
                str(arguments.get("server_id") or ""),
                str(arguments.get("category") or ""),
            )
        if page is None:
            raise ValueError("Wiki 页面不存在")
        note = repo.get_wiki_note(page.id)
        return _json(
            {
                "page_id": page.id,
                "title": page.title,
                "category": page.category,
                "content_md": page.content_md,
                "freshness_at": page.freshness_at,
                "current_version": page.current_version,
                "note_md": note.content_md if note else "",
            }
        )

    def wiki_refresh(arguments: dict[str, Any], settings: Any) -> str:
        workspace = _workspace(arguments, settings)
        server_id = str(arguments.get("server_id") or "").strip()
        if server_id:
            ensure_server_in_scope(
                repo,
                settings,
                workspace_id=workspace,
                server_id=server_id,
                session_alias=getattr(settings, "project_alias", None),
            )
            job = enqueue_scan(
                repo,
                workspace_id=workspace,
                server_ids=[server_id],
                mode=str(arguments.get("mode") or "quick"),
            )
        else:
            job = enqueue_wiki_refresh(repo, workspace_id=workspace)
        return _json({"job_id": job.id, "status": job.status})

    def wiki_note_add(arguments: dict[str, Any], settings: Any) -> str:
        page = repo.get_wiki_page_by_id(str(arguments.get("page_id") or ""))
        if page is None:
            raise ValueError("Wiki 页面不存在")
        note = repo.upsert_wiki_note(
            page.id, str(arguments.get("content_md") or ""), updated_by="agent"
        )
        return _json({"page_id": page.id, "updated_at": note.updated_at})

    def remote_stat(arguments: dict[str, Any], settings: Any) -> str:
        result = _service(repo, settings).stat(
            str(arguments["host"]), str(arguments["path"])
        )
        return _json(dataclasses.asdict(result))

    def remote_read(arguments: dict[str, Any], settings: Any) -> str:
        return _service(repo, settings).read_text(
            str(arguments["host"]),
            str(arguments["path"]),
            max_bytes=int(arguments.get("max_bytes") or 200_000),
        )

    def remote_write(arguments: dict[str, Any], settings: Any) -> str:
        workspace = _workspace(arguments, settings)
        result = _service(repo, settings).write_text(
            workspace_id=workspace,
            server_id=str(arguments["host"]),
            path=str(arguments["path"]),
            content=str(arguments["content"]),
        )
        return _json(result)

    def remote_delete(arguments: dict[str, Any], settings: Any) -> str:
        workspace = _workspace(arguments, settings)
        result = _service(repo, settings).delete_file(
            workspace_id=workspace,
            server_id=str(arguments["host"]),
            path=str(arguments["path"]),
        )
        return _json(result)

    def backup_create(arguments: dict[str, Any], settings: Any) -> str:
        workspace = _workspace(arguments, settings)
        record = _service(repo, settings).backup_file(
            workspace_id=workspace,
            server_id=str(arguments["host"]),
            path=str(arguments["path"]),
        )
        return _json(
            {
                "backup_id": record.id,
                "version": record.version,
                "kind": record.kind,
                "destination": record.destination,
                "backup_path": record.backup_path,
                "sha256": record.sha256,
            }
        )

    def backup_list(arguments: dict[str, Any], settings: Any) -> str:
        workspace = _workspace(arguments, settings)
        records = repo.list_file_backups(
            workspace_id=workspace,
            server_id=str(arguments["host"]),
            source_path=str(arguments["path"]),
        )
        return _json(
            [
                {
                    "backup_id": item.id,
                    "version": item.version,
                    "kind": item.kind,
                    "destination": item.destination,
                    "backup_path": item.backup_path,
                    "size_bytes": item.size_bytes,
                    "sha256": item.sha256,
                    "pinned": item.pinned,
                    "status": item.status,
                    "created_at": item.created_at,
                }
                for item in records
            ]
        )

    def backup_diff(arguments: dict[str, Any], settings: Any) -> str:
        workspace = _workspace(arguments, settings)
        return _service(repo, settings).diff(
            workspace_id=workspace,
            server_id=str(arguments["host"]),
            backup_id=str(arguments["backup_id"]),
        )

    def backup_restore(arguments: dict[str, Any], settings: Any) -> str:
        workspace = _workspace(arguments, settings)
        result = _service(repo, settings).restore(
            workspace_id=workspace,
            server_id=str(arguments["host"]),
            backup_id=str(arguments["backup_id"]),
        )
        return _json(result)

    def backup_cleanup_plan(arguments: dict[str, Any], settings: Any) -> str:
        workspace = _workspace(arguments, settings)
        return _json(
            _service(repo, settings).cleanup_plan(
                workspace_id=workspace,
                server_id=str(arguments["host"]),
                source_path=str(arguments["path"]),
            )
        )

    def backup_delete(arguments: dict[str, Any], settings: Any) -> str:
        workspace = _workspace(arguments, settings)
        _service(repo, settings).delete_backup(
            workspace_id=workspace,
            server_id=str(arguments["host"]),
            backup_id=str(arguments["backup_id"]),
        )
        return _json({"deleted": True, "backup_id": arguments["backup_id"]})

    def propose_batch_change(arguments: dict[str, Any], settings: Any) -> str:
        workspace = _workspace(arguments, settings)
        from ops_agent.ops.changes import ChangeError, create_batch_change

        servers: list[str] = []
        for item in arguments.get("servers") or []:
            value = str(item).strip()
            if value and value not in servers:
                servers.append(value)
        try:
            change = create_batch_change(
                repo,
                settings,
                workspace_id=workspace,
                title=str(arguments.get("title") or "").strip(),
                tool_name=str(arguments.get("tool_name") or "").strip(),
                arguments=dict(arguments.get("arguments") or {}),
                servers=servers,
                summary=arguments.get("summary"),
                impact=arguments.get("impact"),
                verify_tool_name=arguments.get("verify_tool_name") or None,
                verify_arguments=dict(arguments.get("verify_arguments") or {}) or None,
                rollback_tool_name=arguments.get("rollback_tool_name") or None,
                rollback_arguments=dict(arguments.get("rollback_arguments") or {})
                or None,
                source="agent",
                created_by="agent",
            )
        except ChangeError as exc:
            raise ValueError(str(exc)) from exc

        steps = repo.list_change_steps(change.id)
        repo.record_audit(
            category="ops",
            action="change.propose",
            outcome="succeeded",
            severity="warning",
            summary=f"Agent 创建批量变更草稿「{change.title}」（{len(servers)} 台服务器）",
            resource_type="change",
            resource_id=change.id,
            source="agent",
            metadata={
                "workspace_id": workspace,
                "servers": servers,
                "tool_name": arguments.get("tool_name"),
                "risk_level": change.risk_level,
            },
        )
        return _json(
            {
                "change_id": change.id,
                "title": change.title,
                "status": change.status,
                "risk_level": change.risk_level,
                "servers": servers,
                "step_count": len(steps),
                "next": (
                    "已生成变更草稿。请在运维控制台 → 变更中检查计划并提交审批；"
                    "审批通过后按服务器顺序串行执行。"
                ),
            }
        )

    def backup_cleanup(arguments: dict[str, Any], settings: Any) -> str:
        workspace = _workspace(arguments, settings)
        deleted = _service(repo, settings).cleanup(
            workspace_id=workspace,
            server_id=str(arguments["host"]),
            source_path=str(arguments["path"]),
        )
        return _json({"deleted": deleted, "count": len(deleted)})

    return {
        "wiki_search": Tool(
            name="wiki_search",
            description=(
                "检索当前项目的 Server Wiki 页面（确定性事实）。"
                "回答主机状态、服务部署、端口、重启方式等问题前先调用本工具；"
                "找到相关页面后用 wiki_read 获取完整内容。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "检索关键词"},
                    "workspace_id": {"type": "string", "description": "项目 ID，可省略"},
                },
                "required": ["query"],
            },
            runner=wiki_search,
            domain="wiki",
            tags=("wiki", "readonly"),
            validator=_workspace_validator,
        ),
        "wiki_read": Tool(
            name="wiki_read",
            description=(
                "读取 Wiki 页面完整原文；可传 page_id，或 server_id + category。"
                "search_wiki 只返回摘要，需要完整部署/重启/配置信息时调用本工具。"
                "在查询服务器之前，先用 search_wiki 检索，再用本工具读取完整内容。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "page_id": {"type": "string"},
                    "workspace_id": {"type": "string"},
                    "server_id": {"type": "string"},
                    "category": {"type": "string"},
                },
            },
            runner=wiki_read,
            domain="wiki",
            tags=("wiki", "readonly"),
        ),
        "wiki_refresh": Tool(
            name="wiki_refresh",
            description="提交只读采集/刷新任务；不改服务器。",
            parameters={
                "type": "object",
                "properties": {
                    "workspace_id": {"type": "string"},
                    "server_id": {"type": "string"},
                    "mode": {"type": "string", "enum": ["quick", "full"]},
                },
            },
            runner=wiki_refresh,
            domain="wiki",
            tags=("wiki", "readonly", "job"),
            validator=_workspace_validator,
        ),
        "wiki_note_add": Tool(
            name="wiki_note_add",
            description="给 Wiki 页面添加人工备注；备注与采集事实分开。",
            parameters={
                "type": "object",
                "properties": {
                    "page_id": {"type": "string"},
                    "content_md": {"type": "string"},
                },
                "required": ["page_id", "content_md"],
            },
            runner=wiki_note_add,
            requires_approval=True,
            always_ask=True,
            read_only=False,
            domain="wiki",
            tags=("wiki", "write", "note"),
            approval_summary=lambda arguments: f"添加 Wiki 备注：{arguments.get('page_id')}",
        ),
        "remote_file_stat": Tool(
            name="remote_file_stat",
            description="查看远程文件大小、权限、修改时间和类型。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "path": {"type": "string"},
                },
                "required": ["host", "path"],
            },
            runner=remote_stat,
            domain="file",
            tags=("file", "readonly"),
            validator=_path_validator,
        ),
        "remote_file_read": Tool(
            name="remote_file_read",
            description="读取远程文本文件（直连 SFTP，最多 1MB）。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "path": {"type": "string"},
                    "max_bytes": {"type": "integer", "minimum": 1, "maximum": 1_000_000},
                },
                "required": ["host", "path"],
            },
            runner=remote_read,
            domain="file",
            tags=("file", "readonly"),
            validator=_path_validator,
        ),
        "remote_file_write": Tool(
            name="remote_file_write",
            description="原子写入远程文本文件；写入前自动备份当前文件。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "path": {"type": "string"},
                    "content": {"type": "string"},
                    "workspace_id": {"type": "string"},
                },
                "required": ["host", "path", "content"],
            },
            runner=remote_write,
            requires_approval=True,
            always_ask=True,
            read_only=False,
            destructive=True,
            domain="file",
            tags=("file", "write"),
            validator=_write_validator,
            approval_summary=lambda arguments: (
                f"写入 {arguments.get('path')}（主机 {arguments.get('host')}），执行前自动备份"
            ),
        ),
        "remote_file_delete": Tool(
            name="remote_file_delete",
            description="删除远程文件；删除前自动备份。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "path": {"type": "string"},
                    "workspace_id": {"type": "string"},
                },
                "required": ["host", "path"],
            },
            runner=remote_delete,
            requires_approval=True,
            always_ask=True,
            read_only=False,
            destructive=True,
            domain="file",
            tags=("file", "delete"),
            validator=_path_validator,
            approval_summary=lambda arguments: (
                f"删除 {arguments.get('path')}（主机 {arguments.get('host')}），执行前自动备份"
            ),
        ),
        "file_backup_create": Tool(
            name="file_backup_create",
            description="按规则为远程文件创建备份；jar 等制品默认同目录备份。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "path": {"type": "string"},
                    "workspace_id": {"type": "string"},
                },
                "required": ["host", "path"],
            },
            runner=backup_create,
            requires_approval=True,
            always_ask=True,
            read_only=False,
            domain="file",
            tags=("file", "backup"),
            validator=_path_validator,
            approval_summary=lambda arguments: (
                f"创建备份 {arguments.get('path')}（主机 {arguments.get('host')}）"
            ),
        ),
        "file_backup_list": Tool(
            name="file_backup_list",
            description="列出某个远程文件的历史备份版本。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "path": {"type": "string"},
                    "workspace_id": {"type": "string"},
                },
                "required": ["host", "path"],
            },
            runner=backup_list,
            domain="file",
            tags=("file", "readonly"),
            validator=_path_validator,
        ),
        "file_backup_diff": Tool(
            name="file_backup_diff",
            description="对比备份与当前文件；文本显示 diff，制品显示哈希/大小。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "backup_id": {"type": "string"},
                    "workspace_id": {"type": "string"},
                },
                "required": ["host", "backup_id"],
            },
            runner=backup_diff,
            domain="file",
            tags=("file", "readonly"),
            validator=_host_validator,
        ),
        "file_backup_restore": Tool(
            name="file_backup_restore",
            description="恢复指定备份版本；恢复前会再次备份当前文件。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "backup_id": {"type": "string"},
                    "workspace_id": {"type": "string"},
                },
                "required": ["host", "backup_id"],
            },
            runner=backup_restore,
            requires_approval=True,
            always_ask=True,
            read_only=False,
            destructive=True,
            domain="file",
            tags=("file", "restore"),
            validator=_host_validator,
            approval_summary=lambda arguments: (
                f"恢复备份 {arguments.get('backup_id')}（主机 {arguments.get('host')}）"
            ),
        ),
        "file_backup_cleanup_plan": Tool(
            name="file_backup_cleanup_plan",
            description="列出可清理的备份版本，不删除任何文件。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "path": {"type": "string"},
                    "workspace_id": {"type": "string"},
                },
                "required": ["host", "path"],
            },
            runner=backup_cleanup_plan,
            domain="file",
            tags=("file", "readonly"),
            validator=_path_validator,
        ),
        "file_backup_cleanup": Tool(
            name="file_backup_cleanup",
            description="按保留策略清理过期备份版本；只删除清理计划中的未 pin 版本。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "path": {"type": "string"},
                    "workspace_id": {"type": "string"},
                },
                "required": ["host", "path"],
            },
            runner=backup_cleanup,
            requires_approval=True,
            always_ask=True,
            read_only=False,
            destructive=True,
            domain="file",
            tags=("file", "cleanup"),
            validator=_path_validator,
            approval_summary=lambda arguments: (
                f"清理 {arguments.get('path')} 的过期备份"
            ),
        ),
        "propose_batch_change": Tool(
            name="propose_batch_change",
            description=(
                "把多主机部署/更新整理成变更计划（草稿），本身不执行任何远端操作。"
                "用于需要在一组服务器上串行执行同一操作的场景：每台服务器生成一个执行步骤，"
                "可选一个只读核验步骤和一个回滚步骤。计划会出现在运维控制台的变更页，"
                "由用户检查、提交并逐台审批后才执行。生成前必须先与用户确认目标服务器、"
                "执行命令、核验与回滚方式。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "workspace_id": {
                        "type": "string",
                        "description": "项目 ID；省略时使用当前会话绑定项目",
                    },
                    "title": {"type": "string", "description": "变更标题"},
                    "tool_name": {
                        "type": "string",
                        "description": "执行工具，例如 run_shell / restart_service / docker_container_action / k8s_rollout / remote_file_write",
                    },
                    "servers": {
                        "type": "array",
                        "items": {"type": "string"},
                        "minItems": 1,
                        "description": "目标服务器别名，顺序即执行顺序，重复项会去重",
                    },
                    "arguments": {
                        "type": "object",
                        "additionalProperties": True,
                        "description": "执行工具参数；host 会按每台服务器自动填充",
                    },
                    "summary": {"type": "string", "description": "变更说明"},
                    "impact": {"type": "string", "description": "预计影响"},
                    "verify_tool_name": {
                        "type": "string",
                        "description": "可选只读核验工具，例如 check_service_status / check_disk_usage / run_command",
                    },
                    "verify_arguments": {
                        "type": "object",
                        "additionalProperties": True,
                        "description": "核验参数；host 自动填充",
                    },
                    "rollback_tool_name": {
                        "type": "string",
                        "description": "可选回滚工具",
                    },
                    "rollback_arguments": {
                        "type": "object",
                        "additionalProperties": True,
                        "description": "回滚参数；host 自动填充",
                    },
                },
                "required": ["title", "tool_name", "servers", "arguments"],
            },
            runner=propose_batch_change,
            requires_approval=False,
            read_only=False,
            destructive=False,
            domain="change",
            tags=("ops", "change", "plan"),
            validator=_propose_validator,
        ),
        "file_backup_delete": Tool(
            name="file_backup_delete",
            description="删除一个未 pin 的备份版本；需要人工确认。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "backup_id": {"type": "string"},
                    "workspace_id": {"type": "string"},
                },
                "required": ["host", "backup_id"],
            },
            runner=backup_delete,
            requires_approval=True,
            always_ask=True,
            read_only=False,
            destructive=True,
            domain="file",
            tags=("file", "cleanup"),
            validator=_host_validator,
            approval_summary=lambda arguments: f"删除备份 {arguments.get('backup_id')}",
        ),
    }
