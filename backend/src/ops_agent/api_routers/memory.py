"""项目记忆、共享检索与遗忘路由。"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException

from ops_agent.api_deps import ApiDeps
from ops_agent.api_models import (
    MemoryConfirmRequest,
    MemoryCreateRequest,
    ProjectContextSearchRequest,
)
from ops_agent.api_views import _iso
from core.project_memory import (
    add_manual_memory,
    confirm_memory,
    forget_memory,
    recall_project_context,
    serialize_memory,
)

ACTIVE_RUN_STATUSES = ("running", "waiting_approval", "waiting_client_tool", "queued")


def build_memory_router(deps: ApiDeps) -> APIRouter:
    router = APIRouter(tags=["memory"])

    def _workspace_or_404(repo: Any, workspace_id: str) -> Any:
        workspace = repo.get_workspace(workspace_id)
        if workspace is None:
            raise HTTPException(status_code=404, detail="工作区不存在")
        return workspace

    @router.get("/api/workspaces/{workspace_id}/memories")
    def list_memories(
        workspace_id: str,
        status: str | None = None,
        limit: int = 100,
        offset: int = 0,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        _workspace_or_404(repo, workspace_id)
        statuses = None
        if status:
            allowed = {"active", "conflict", "forgotten"}
            if status not in allowed:
                raise HTTPException(
                    status_code=400, detail="status 只能是 active/conflict/forgotten"
                )
            statuses = (status,)
        entries = repo.list_memory_entries(
            workspace_id,
            statuses=statuses,
            limit=max(1, min(limit, 500)),
            offset=max(0, offset),
        )
        return {
            "workspace_id": workspace_id,
            "status_counts": repo.memory_status_counts(workspace_id),
            "items": [serialize_memory(repo, entry) for entry in entries],
        }

    @router.post("/api/workspaces/{workspace_id}/memories", status_code=201)
    def create_memory(
        workspace_id: str,
        request: MemoryCreateRequest,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        _workspace_or_404(repo, workspace_id)
        try:
            embedder = deps.get_embedder()
        except HTTPException:
            embedder = None
        result = add_manual_memory(
            repo,
            embedder,
            workspace_id=workspace_id,
            content=request.content.strip(),
            kind=request.kind,
            entity=request.entity.strip(),
            predicate=request.predicate.strip(),
            environment_alias=request.environment_alias,
        )
        return {"workspace_id": workspace_id, **result}

    @router.post("/api/workspaces/{workspace_id}/memories/{memory_id}/confirm")
    def confirm_memory_endpoint(
        workspace_id: str,
        memory_id: str,
        request: MemoryConfirmRequest,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        _workspace_or_404(repo, workspace_id)
        try:
            embedder = deps.get_embedder()
        except HTTPException:
            embedder = None
        if not confirm_memory(
            repo,
            embedder,
            workspace_id=workspace_id,
            entry_id=memory_id,
            revision_id=request.revision_id,
        ):
            raise HTTPException(status_code=404, detail="记忆或版本不存在")
        entry = repo.get_memory_entry(memory_id, workspace_id=workspace_id)
        return serialize_memory(repo, entry)

    @router.post("/api/workspaces/{workspace_id}/memories/{memory_id}/forget")
    def forget_memory_endpoint(
        workspace_id: str,
        memory_id: str,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        _workspace_or_404(repo, workspace_id)
        for session in repo.list_sessions(workspace_id=workspace_id):
            for run in repo.list_runs(session.id):
                if run.status in ACTIVE_RUN_STATUSES:
                    raise HTTPException(
                        status_code=409,
                        detail="项目有运行中的任务，完成或取消后再遗忘记忆",
                    )
        if not forget_memory(repo, workspace_id=workspace_id, entry_id=memory_id):
            raise HTTPException(status_code=404, detail="记忆不存在")
        return {"id": memory_id, "forgotten": True}

    @router.get("/api/workspaces/{workspace_id}/memory-status")
    def memory_status(
        workspace_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        workspace = _workspace_or_404(repo, workspace_id)
        return {
            "workspace_id": workspace_id,
            "archived_at": _iso(getattr(workspace, "archived_at", None)),
            "retrieval_revision": int(
                getattr(workspace, "retrieval_revision", 0) or 0
            ),
            **repo.memory_status_counts(workspace_id),
            **repo.get_scope_versions(workspace_id),
        }

    @router.post("/api/workspaces/{workspace_id}/context/search")
    def search_project_context(
        workspace_id: str,
        request: ProjectContextSearchRequest,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        _workspace_or_404(repo, workspace_id)
        try:
            embedder = deps.get_embedder()
        except HTTPException:
            embedder = None
        types = tuple(
            item
            for item in request.types
            if item in ("memory", "knowledge", "history")
        ) or ("memory", "knowledge", "history")
        result = recall_project_context(
            repo,
            embedder,
            workspace_id=workspace_id,
            environment_alias=request.environment_alias,
            session_id="",
            question=request.query,
            token_budget=max(400, request.limit * 220),
            include_current_session=True,
            types=types,
            max_items=request.limit,
            per_type_limit=request.per_type_limit,
        )
        return {
            "workspace_id": workspace_id,
            "text": result.text,
            "items": result.items,
            "degraded": result.degraded,
            "degraded_reason": result.degraded_reason,
            "candidate_truncated": result.candidate_truncated,
            "versions": result.versions,
        }

    return router
