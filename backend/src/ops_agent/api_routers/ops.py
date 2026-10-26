"""P0 运维 API：项目资源、Wiki、任务与备份只读列表。"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import PlainTextResponse

from ops_agent.api_deps import ApiDeps
from ops_agent.api_models import (
    OpsResourceCreateRequest,
    OpsScanRequest,
    OpsWikiNoteRequest,
)
from ops_agent.config import Settings
from ops_agent.ops.backup import BackupService
from ops_agent.ops.jobs import enqueue_scan, enqueue_wiki_refresh
from ops_agent.ops.scope import project_server_ids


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

    return router
