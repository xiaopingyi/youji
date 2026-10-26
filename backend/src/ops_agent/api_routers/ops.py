"""P0 运维 API：项目资源、Wiki、任务与备份只读列表。"""

from __future__ import annotations

import dataclasses
from typing import Any

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import PlainTextResponse

from core.policy.gate import evaluate_tool_call
from core.tools.validation import validate_arguments
from ops_agent.api_deps import ApiDeps
from ops_agent.api_models import (
    OpsActionRequest,
    OpsResourceCreateRequest,
    OpsScanRequest,
    OpsWikiNoteRequest,
)
from ops_agent.api_views import _approval_dict
from ops_agent.config import Settings
from ops_agent.ops.actions import execute_manual_action, request_manual_action
from ops_agent.ops.backup import BackupService
from ops_agent.ops.jobs import enqueue_scan, enqueue_wiki_refresh
from ops_agent.ops.scope import project_server_ids
from ops_agent.tools import build_ops_tools

MANUAL_ACTION_TOOLS = {
    "file_backup_restore",
    "file_backup_delete",
    "file_backup_cleanup",
}


def _iso(value: Any) -> str | None:
    return value.isoformat() if value is not None else None


def _job_dict(job: Any) -> dict[str, Any]:
    return {
        "id": job.id,
        "workspace_id": job.workspace_id,
        "job_type": job.job_type,
        "scope_type": job.scope_type,
        "scope_id": job.scope_id,
        "status": job.status,
        "progress": job.progress,
        "result": job.result,
        "error": job.error,
        "created_at": _iso(job.created_at),
        "started_at": _iso(job.started_at),
        "finished_at": _iso(job.finished_at),
    }


def _page_dict(page: Any, *, include_content: bool = True) -> dict[str, Any]:
    result = {
        "id": page.id,
        "workspace_id": page.workspace_id,
        "scope_type": page.scope_type,
        "scope_id": page.scope_id,
        "category": page.category,
        "title": page.title,
        "current_version": page.current_version,
        "freshness_at": _iso(page.freshness_at),
        "updated_at": _iso(page.updated_at),
    }
    if include_content:
        result["content_md"] = page.content_md
        result["content_json"] = page.content_json
    return result


def _backup_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "workspace_id": record.workspace_id,
        "server_id": record.server_id,
        "source_path": record.source_path,
        "backup_path": record.backup_path,
        "kind": record.kind,
        "destination": record.destination,
        "size_bytes": record.size_bytes,
        "sha256": record.sha256,
        "version": record.version,
        "pinned": record.pinned,
        "status": record.status,
        "created_at": _iso(record.created_at),
        "expires_at": _iso(record.expires_at),
    }


def build_ops_router(deps: ApiDeps) -> APIRouter:
    router = APIRouter(tags=["ops"])

    def repo():
        return deps.get_repo()

    def operational_settings():
        return deps.get_settings_service().resolve_operational_settings(
            Settings.from_env()
        )

    def operational_settings_for(workspace_id: str):
        return dataclasses.replace(
            operational_settings(), knowledge_workspace_id=workspace_id
        )

    def workspace_or_404(workspace_id: str):
        workspace = repo().get_workspace(workspace_id)
        if workspace is None:
            raise HTTPException(status_code=404, detail="项目不存在")
        return workspace

    @router.get("/api/ops/projects/{workspace_id}/resources")
    def list_project_resources(workspace_id: str) -> list[dict[str, Any]]:
        workspace_or_404(workspace_id)
        return [
            {
                "id": item.id,
                "workspace_id": item.workspace_id,
                "resource_type": item.resource_type,
                "resource_id": item.resource_id,
                "environment": item.environment,
                "role": item.role,
                "enabled": item.enabled,
                "created_at": _iso(item.created_at),
            }
            for item in repo().list_project_resources(
                workspace_id, enabled_only=False
            )
        ]

    @router.post("/api/ops/projects/{workspace_id}/resources")
    def add_project_resource(
        workspace_id: str, request: OpsResourceCreateRequest
    ) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        settings = operational_settings()
        if request.server_id not in (getattr(settings, "target_hosts", ()) or ()):
            raise HTTPException(status_code=400, detail="服务器不在授权列表")
        record = repo().add_project_resource(
            workspace_id,
            request.server_id,
            environment=request.environment,
            role=request.role,
        )
        try:
            job = enqueue_scan(
                repo(),
                workspace_id=workspace_id,
                server_ids=[request.server_id],
                mode="quick",
                idempotency_key=f"member-add:{workspace_id}:{request.server_id}",
            )
        except ValueError:
            job = None
        return {
            "resource": {
                "id": record.id,
                "resource_id": record.resource_id,
                "environment": record.environment,
                "role": record.role,
                "enabled": record.enabled,
            },
            "job_id": job.id if job else None,
        }

    @router.delete("/api/ops/projects/{workspace_id}/resources/{server_id}")
    def remove_project_resource(workspace_id: str, server_id: str) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        removed = repo().remove_project_resource(workspace_id, server_id)
        return {"removed": removed, "server_id": server_id}

    @router.post("/api/ops/projects/{workspace_id}/scan")
    def scan_project(workspace_id: str, request: OpsScanRequest) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        try:
            job = enqueue_scan(
                repo(),
                workspace_id=workspace_id,
                server_ids=request.servers or None,
                mode=request.mode,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return _job_dict(job)

    @router.post("/api/ops/projects/{workspace_id}/wiki/refresh")
    def refresh_wiki(workspace_id: str, request: OpsScanRequest) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        try:
            if request.servers:
                job = enqueue_scan(
                    repo(),
                    workspace_id=workspace_id,
                    server_ids=request.servers,
                    mode=request.mode,
                )
            else:
                job = enqueue_wiki_refresh(repo(), workspace_id=workspace_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return _job_dict(job)

    @router.get("/api/ops/projects/{workspace_id}/wiki/pages")
    def list_wiki_pages(
        workspace_id: str,
        scope_type: str | None = None,
        scope_id: str | None = None,
    ) -> list[dict[str, Any]]:
        workspace_or_404(workspace_id)
        return [
            _page_dict(page, include_content=False)
            for page in repo().list_wiki_pages(
                workspace_id, scope_type=scope_type, scope_id=scope_id
            )
        ]

    @router.get("/api/ops/wiki/pages/{page_id}")
    def get_wiki_page(page_id: str) -> dict[str, Any]:
        page = repo().get_wiki_page_by_id(page_id)
        if page is None:
            raise HTTPException(status_code=404, detail="Wiki 页面不存在")
        note = repo().get_wiki_note(page.id)
        versions = repo().list_wiki_versions(page.id)
        return {
            **_page_dict(page),
            "note_md": note.content_md if note else "",
            "versions": [
                {
                    "version": item.version,
                    "content_hash": item.content_hash,
                    "change_kind": item.change_kind,
                    "created_at": _iso(item.created_at),
                }
                for item in versions
            ],
        }

    @router.put("/api/ops/wiki/pages/{page_id}/note")
    def update_wiki_note(page_id: str, request: OpsWikiNoteRequest) -> dict[str, Any]:
        page = repo().get_wiki_page_by_id(page_id)
        if page is None:
            raise HTTPException(status_code=404, detail="Wiki 页面不存在")
        note = repo().upsert_wiki_note(page.id, request.content_md)
        return {"page_id": page.id, "note_md": note.content_md, "updated_at": _iso(note.updated_at)}

    @router.get("/api/ops/wiki/pages/{page_id}/export", response_class=PlainTextResponse)
    def export_wiki_page(page_id: str) -> str:
        page = repo().get_wiki_page_by_id(page_id)
        if page is None:
            raise HTTPException(status_code=404, detail="Wiki 页面不存在")
        note = repo().get_wiki_note(page.id)
        content = page.content_md
        if note and note.content_md:
            content += "\n\n## 人工备注\n\n" + note.content_md
        return content

    @router.get("/api/ops/wiki/search")
    def search_wiki(
        workspace_id: str, q: str = Query(min_length=1, max_length=200)
    ) -> list[dict[str, Any]]:
        workspace_or_404(workspace_id)
        return [
            _page_dict(page, include_content=False)
            for page in repo().search_wiki_pages(workspace_id, q)
        ]

    @router.get("/api/ops/jobs")
    def list_jobs(
        workspace_id: str | None = None, limit: int = Query(default=30, ge=1, le=200)
    ) -> list[dict[str, Any]]:
        return [
            _job_dict(job)
            for job in repo().list_ops_jobs(workspace_id, limit=limit)
        ]

    @router.get("/api/ops/jobs/{job_id}")
    def get_job(job_id: str) -> dict[str, Any]:
        job = repo().get_ops_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="任务不存在")
        return _job_dict(job)

    @router.get("/api/ops/backups")
    def list_backups(
        workspace_id: str, server_id: str, path: str
    ) -> list[dict[str, Any]]:
        workspace_or_404(workspace_id)
        if server_id not in project_server_ids(repo(), workspace_id):
            raise HTTPException(status_code=403, detail="服务器不在项目范围")
        return [
            _backup_dict(record)
            for record in repo().list_file_backups(
                workspace_id=workspace_id,
                server_id=server_id,
                source_path=path,
            )
        ]

    @router.get("/api/ops/backups/{backup_id}")
    def get_backup(backup_id: str) -> dict[str, Any]:
        record = repo().get_file_backup(backup_id)
        if record is None:
            raise HTTPException(status_code=404, detail="备份不存在")
        return _backup_dict(record)

    @router.get("/api/ops/backups/{backup_id}/diff", response_class=PlainTextResponse)
    def backup_diff(backup_id: str) -> str:
        record = repo().get_file_backup(backup_id)
        if record is None:
            raise HTTPException(status_code=404, detail="备份不存在")
        try:
            return BackupService(
                repo(), operational_settings(), deps.get_secret_box()
            ).diff(
                workspace_id=record.workspace_id,
                server_id=record.server_id,
                backup_id=backup_id,
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get("/api/ops/backups/cleanup-plan")
    def cleanup_plan(workspace_id: str, server_id: str, path: str) -> dict[str, Any]:
        workspace_or_404(workspace_id)
        if server_id not in project_server_ids(repo(), workspace_id):
            raise HTTPException(status_code=403, detail="服务器不在项目范围")
        plan = BackupService(
            repo(), operational_settings(), deps.get_secret_box()
        ).cleanup_plan(
            workspace_id=workspace_id,
            server_id=server_id,
            source_path=path,
        )
        return {"items": plan, "total_bytes": sum(item["size_bytes"] for item in plan)}

    @router.post("/api/ops/actions")
    def request_ops_action(request: OpsActionRequest) -> dict[str, Any]:
        workspace = workspace_or_404(request.workspace_id)
        if request.server_id not in project_server_ids(repo(), workspace.id):
            raise HTTPException(status_code=403, detail="服务器不在项目范围")
        settings = operational_settings_for(workspace.id)
        tools = build_ops_tools(repo=repo())
        if request.action in {"restore", "delete"}:
            backup = repo().get_file_backup(request.backup_id or "")
            if (
                backup is None
                or backup.workspace_id != workspace.id
                or backup.server_id != request.server_id
            ):
                raise HTTPException(status_code=404, detail="备份不存在或不属于该项目")
            if request.action == "restore" and backup.status != "verified":
                raise HTTPException(
                    status_code=400,
                    detail=f"备份状态不可恢复：{backup.status}",
                )
            if request.action == "delete" and backup.pinned:
                raise HTTPException(status_code=400, detail="备份已 pin，不能删除")
            tool_name = (
                "file_backup_restore"
                if request.action == "restore"
                else "file_backup_delete"
            )
            arguments = {
                "host": request.server_id,
                "backup_id": backup.id,
                "workspace_id": workspace.id,
            }
            verb = "恢复" if request.action == "restore" else "删除"
            summary = (
                f"{verb} {request.server_id}:{backup.source_path} "
                f"的备份 v{backup.version}"
            )
            resource_id = backup.id
        else:
            path = (request.path or "").strip()
            if not path:
                raise HTTPException(status_code=400, detail="清理需要远程文件路径")
            plan = BackupService(
                repo(), settings, deps.get_secret_box()
            ).cleanup_plan(
                workspace_id=workspace.id,
                server_id=request.server_id,
                source_path=path,
            )
            if not plan:
                raise HTTPException(
                    status_code=400, detail="当前没有可清理的备份版本"
                )
            tool_name = "file_backup_cleanup"
            arguments = {
                "host": request.server_id,
                "path": path,
                "workspace_id": workspace.id,
            }
            versions = "、".join(f"v{item['version']}" for item in plan)
            summary = (
                f"清理 {request.server_id}:{path} 的 {len(plan)} 个"
                f"备份版本（{versions}）"
            )
            resource_id = path
        tool = tools.get(tool_name)
        if tool is None:
            raise HTTPException(status_code=500, detail="运维工具未注册")
        problems = validate_arguments(tool, arguments, settings)
        if problems:
            raise HTTPException(
                status_code=400,
                detail="参数校验失败：" + "；".join(problems),
            )
        decision = evaluate_tool_call(
            tool,
            arguments,
            permission_mode="always_ask",
            settings=settings,
            unattended=False,
        )
        if decision.effect == "deny":
            raise HTTPException(status_code=403, detail=decision.reason)
        try:
            approval = request_manual_action(
                repo(),
                settings,
                tool=tool,
                arguments=arguments,
                summary=summary,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        repo().record_audit(
            category="execution",
            action=f"ops.backup.{request.action}.requested",
            outcome="requested",
            severity="warning",
            summary=summary,
            resource_type="file_backup",
            resource_id=str(resource_id)[:128],
            metadata={
                "workspace_id": workspace.id,
                "server_id": request.server_id,
                "tool": tool_name,
                "arguments": arguments,
                "gate": decision.as_event(),
            },
        )
        return {
            "approval": _approval_dict(approval),
            "tool": tool_name,
            "arguments": arguments,
            "summary": approval.summary,
        }

    @router.post("/api/ops/actions/{approval_id}/execute")
    def execute_ops_action(approval_id: str) -> dict[str, Any]:
        approval = repo().get_approval(approval_id)
        if approval is None:
            raise HTTPException(status_code=404, detail="审批不存在")
        if approval.tool_name not in MANUAL_ACTION_TOOLS:
            raise HTTPException(status_code=400, detail="该审批不是运维备份操作")
        arguments = dict(approval.arguments or {})
        workspace_id = str(arguments.get("workspace_id") or "")
        server_id = str(arguments.get("host") or "")
        workspace = workspace_or_404(workspace_id)
        if server_id not in project_server_ids(repo(), workspace.id):
            raise HTTPException(status_code=403, detail="服务器不在项目范围")
        if approval.status == "pending":
            raise HTTPException(status_code=409, detail="操作尚未确认")
        settings = operational_settings_for(workspace.id)
        tool = build_ops_tools(repo=repo()).get(approval.tool_name)
        if tool is None:
            raise HTTPException(status_code=500, detail="运维工具未注册")
        try:
            result = execute_manual_action(
                repo(),
                settings,
                approval_id=approval.id,
                tool=tool,
            )
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        repo().record_audit(
            category="execution",
            action="ops.backup.execute",
            outcome="succeeded" if result.ok else "failed",
            severity="warning",
            summary=approval.summary,
            resource_type="file_backup",
            resource_id=str(
                arguments.get("backup_id") or arguments.get("path") or ""
            )[:128],
            metadata={
                "workspace_id": workspace.id,
                "server_id": server_id,
                "tool": approval.tool_name,
                "approval_id": approval.id,
                "ok": result.ok,
                "result": result.content[:1000],
            },
        )
        return {
            "ok": result.ok,
            "content": result.content,
            "approval": _approval_dict(repo().get_approval(approval.id)),
        }

    return router
