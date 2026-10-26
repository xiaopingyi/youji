"""本地工作区路由。"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException

from ops_agent.api_deps import ApiDeps
from ops_agent.api_models import WorkspaceCreateRequest, WorkspaceUpdateRequest
from ops_agent.api_views import _workspace_dict
from agent_ext_workspace.workspaces import (
    WorkspaceError,
    browse_workspace_folders,
    normalize_folders,
)


def build_workspaces_router(deps: ApiDeps) -> APIRouter:
    router = APIRouter(tags=["workspaces"])

    @router.get("/api/workspaces")
    def list_workspaces(repo: Any = Depends(deps.get_repo)) -> list[dict[str, Any]]:
        return [
            _workspace_dict(
                workspace,
                session_count=repo.count_sessions_for_workspace(workspace.id),
            )
            for workspace in repo.list_workspaces()
        ]

    @router.get("/api/workspaces/browse")
    def browse_folders(path: str | None = None) -> dict[str, Any]:
        try:
            return browse_workspace_folders(path)
        except WorkspaceError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/api/workspaces", status_code=201)
    def create_workspace(
        request: WorkspaceCreateRequest, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        try:
            folders = normalize_folders(request.folders)
        except WorkspaceError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        record = repo.create_workspace(
            name=request.name.strip(),
            description=request.description.strip() if request.description else None,
            folders=folders,
            instructions=request.instructions.strip()
            if request.instructions
            else None,
            enabled=request.enabled,
        )
        return _workspace_dict(record, session_count=0)

    @router.put("/api/workspaces/{workspace_id}")
    def update_workspace(
        workspace_id: str,
        request: WorkspaceUpdateRequest,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        if repo.get_workspace(workspace_id) is None:
            raise HTTPException(status_code=404, detail="工作区不存在")
        fields = request.model_dump(exclude_unset=True)
        updates: dict[str, Any] = {}
        if "name" in fields and fields["name"] is not None:
            updates["name"] = fields["name"].strip()
        if "description" in fields:
            value = fields["description"]
            updates["description"] = value.strip() if value else None
        if "folders" in fields and fields["folders"] is not None:
            try:
                updates["folders"] = normalize_folders(fields["folders"])
            except WorkspaceError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
        if "instructions" in fields:
            value = fields["instructions"]
            updates["instructions"] = value.strip() if value else None
        if "enabled" in fields and fields["enabled"] is not None:
            updates["enabled"] = bool(fields["enabled"])
        record = repo.update_workspace(workspace_id, **updates)
        return _workspace_dict(
            record,
            session_count=repo.count_sessions_for_workspace(workspace_id),
        )

    @router.delete("/api/workspaces/{workspace_id}")
    def archive_workspace(
        workspace_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        record = repo.archive_workspace(workspace_id)
        if record is None:
            raise HTTPException(status_code=404, detail="工作区不存在")
        return {
            "id": workspace_id,
            "archived": True,
            "deleted": False,
            "workspace": _workspace_dict(
                record,
                session_count=repo.count_sessions_for_workspace(workspace_id),
            ),
        }

    @router.post("/api/workspaces/{workspace_id}/restore")
    def restore_workspace(
        workspace_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        record = repo.restore_workspace(workspace_id)
        if record is None:
            raise HTTPException(status_code=404, detail="工作区不存在")
        return _workspace_dict(
            record,
            session_count=repo.count_sessions_for_workspace(workspace_id),
        )

    return router
