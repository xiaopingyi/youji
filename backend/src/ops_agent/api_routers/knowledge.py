"""知识库、资源库、智能体、用量与评测路由。"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException

from ops_agent.api_deps import ApiDeps
from ops_agent.api_models import (
    AgentCreateRequest,
    AgentUpdateRequest,
    DocumentCreateRequest,
    KnowledgeSearchRequest,
    LibraryItemCreateRequest,
    LibraryItemUpdateRequest,
)
from ops_agent.api_views import (
    _agent_dict,
    _agent_version_dict,
    _document_dict,
    _eval_result_dict,
    _eval_run_dict,
    _iso,
    _library_item_dict,
    _library_version_dict,
)
from core.embedding import EmbeddingError
from core.rag import ingest_document, search_knowledge
from core.redaction import redact_text
from core.skill_presets import (
    SKILL_PRESETS,
    get_skill_preset,
    skill_preset_dict,
)
from core.skill_permissions import parse_skill_permissions
from core.workshop import publish_agent as workshop_publish_agent


def _validated_permissions(raw: dict[str, Any] | None) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not raw:
        return {}
    if not parse_skill_permissions(raw):
        raise HTTPException(
            status_code=400,
            detail="permissions 无效：需要 commandPolicies 和至少一条 readOnlyCommands",
        )
    return raw


def _skill_usage(repo: Any, item_id: str) -> int:
    """统计有多少专家的草稿引用了这个技能。"""
    count = 0
    for agent in repo.list_agents():
        config = agent.draft_config or {}
        ids = [str(value) for value in (config.get("skill_item_ids") or [])]
        if item_id in ids:
            count += 1
    return count


def build_knowledge_router(deps: ApiDeps) -> APIRouter:
    router = APIRouter(tags=["knowledge"])
    @router.post("/api/knowledge/documents", status_code=201)
    def create_document(
        request: DocumentCreateRequest,
        repo: Any = Depends(deps.get_repo),
        embedder: Any = Depends(deps.get_embedder),
    ) -> dict[str, Any]:
        workspace_id = (request.workspace_id or "").strip() or None
        if workspace_id and repo.get_workspace(workspace_id) is None:
            raise HTTPException(status_code=400, detail="工作区不存在")
        try:
            document = ingest_document(
                repo,
                embedder,
                title=request.title.strip(),
                content=request.content,
                visibility=request.visibility,
                workspace_id=workspace_id,
            )
        except EmbeddingError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return _document_dict(document)

    @router.get("/api/knowledge/documents")
    def list_documents(
        workspace_id: str | None = None, repo: Any = Depends(deps.get_repo)
    ) -> list[dict[str, Any]]:
        alias = (workspace_id or "").strip() or None
        return [
            _document_dict(document) for document in repo.list_documents(alias)
        ]

    @router.delete("/api/knowledge/documents/{document_id}")
    def delete_document(document_id: str, repo: Any = Depends(deps.get_repo)) -> dict[str, Any]:
        if not repo.delete_document(document_id):
            raise HTTPException(status_code=404, detail="文档不存在")
        return {"id": document_id, "deleted": True}

    @router.post("/api/knowledge/search")
    def search_knowledge_endpoint(
        request: KnowledgeSearchRequest,
        repo: Any = Depends(deps.get_repo),
        embedder: Any = Depends(deps.get_embedder),
    ) -> list[dict[str, Any]]:
        workspace_id = (request.workspace_id or "").strip() or None
        if workspace_id and repo.get_workspace(workspace_id) is None:
            raise HTTPException(status_code=400, detail="工作区不存在")
        try:
            return search_knowledge(
                repo,
                embedder,
                query=request.query,
                top_k=request.top_k,
                visibility=request.visibility,
                workspace_id=workspace_id,
            )
        except EmbeddingError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc


    @router.get("/api/library")
    def list_library(kind: str | None = None, repo: Any = Depends(deps.get_repo)) -> list[dict[str, Any]]:
        if kind not in (None, "prompt", "skill"):
            raise HTTPException(status_code=400, detail="kind 只能是 prompt 或 skill")
        result: list[dict[str, Any]] = []
        for item in repo.list_library_items(kind):
            latest = repo.latest_library_version(item.id)
            result.append(
                _library_item_dict(item, latest_version=latest.version if latest else None)
            )
        return result

    @router.get("/api/skill-presets")
    def list_skill_presets(repo: Any = Depends(deps.get_repo)) -> list[dict[str, Any]]:
        """内置技能目录；已安装的带上 item_id / 版本 / 被几个专家引用。"""
        installed: dict[str, Any] = {}
        for item in repo.list_library_items("skill"):
            key = getattr(item, "catalog_key", None)
            if key and key not in installed:
                installed[key] = item
        result: list[dict[str, Any]] = []
        for preset in SKILL_PRESETS:
            item = installed.get(preset["id"])
            latest = repo.latest_library_version(item.id) if item is not None else None
            entry = skill_preset_dict(preset)
            entry.update(
                {
                    "installed": item is not None,
                    "item_id": item.id if item is not None else None,
                    "version": latest.version if latest is not None else None,
                    "used_by": _skill_usage(repo, item.id) if item is not None else 0,
                }
            )
            result.append(entry)
        return result

    @router.post("/api/skill-presets/{preset_id}/install", status_code=201)
    def install_skill_preset(
        preset_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        """安装即创建技能并发布 v1；重复安装返回已有条目，不覆盖用户改过的内容。"""
        preset = get_skill_preset(preset_id)
        if preset is None:
            raise HTTPException(status_code=404, detail="技能不存在")
        existing = repo.get_library_item_by_catalog("skill", preset_id)
        if existing is not None:
            latest = repo.latest_library_version(existing.id)
            return {
                "item": _library_item_dict(
                    existing, latest_version=latest.version if latest is not None else None
                ),
                "created": False,
            }
        item = repo.create_library_item(
            kind="skill",
            name=preset["title"],
            description=preset["description"],
            content=preset["content"],
            catalog_key=preset_id,
            permissions=preset.get("permissions"),
        )
        version = repo.publish_library_item(item.id)
        return {
            "item": _library_item_dict(
                item, latest_version=version.version if version is not None else None
            ),
            "created": True,
        }

    @router.post("/api/library", status_code=201)
    def create_library_item(
        request: LibraryItemCreateRequest, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        permissions = _validated_permissions(request.permissions)
        return _library_item_dict(
            repo.create_library_item(
                kind=request.kind,
                name=request.name.strip(),
                description=request.description,
                content=request.content,
                permissions=permissions,
            )
        )

    @router.put("/api/library/{item_id}")
    def update_library_item(
        item_id: str, request: LibraryItemUpdateRequest, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        permissions = _validated_permissions(request.permissions)
        record = repo.update_library_item(
            item_id,
            name=request.name.strip() if request.name else None,
            description=request.description,
            content=request.content,
            permissions=permissions,
        )
        if record is None:
            raise HTTPException(status_code=404, detail="资源不存在")
        return _library_item_dict(record)

    @router.delete("/api/library/{item_id}")
    def delete_library_item(item_id: str, repo: Any = Depends(deps.get_repo)) -> dict[str, Any]:
        if not repo.delete_library_item(item_id):
            raise HTTPException(status_code=404, detail="资源不存在")
        return {"id": item_id, "deleted": True}

    @router.post("/api/library/{item_id}/publish", status_code=201)
    def publish_library_item(item_id: str, repo: Any = Depends(deps.get_repo)) -> dict[str, Any]:
        record = repo.publish_library_item(item_id)
        if record is None:
            raise HTTPException(status_code=404, detail="资源不存在")
        return _library_version_dict(record)

    @router.get("/api/library/{item_id}/versions")
    def list_library_versions(item_id: str, repo: Any = Depends(deps.get_repo)) -> list[dict[str, Any]]:
        if repo.get_library_item(item_id) is None:
            raise HTTPException(status_code=404, detail="资源不存在")
        return [_library_version_dict(v) for v in repo.list_library_versions(item_id)]

    @router.get("/api/agents")
    def list_agents(repo: Any = Depends(deps.get_repo)) -> list[dict[str, Any]]:
        return [_agent_dict(agent) for agent in repo.list_agents()]

    @router.post("/api/agents", status_code=201)
    def create_agent(request: AgentCreateRequest, repo: Any = Depends(deps.get_repo)) -> dict[str, Any]:
        return _agent_dict(
            repo.create_agent(
                name=request.name.strip(),
                description=request.description,
                draft_config=request.draft_config,
            )
        )

    @router.put("/api/agents/{agent_id}")
    def update_agent(
        agent_id: str, request: AgentUpdateRequest, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        record = repo.update_agent(
            agent_id,
            name=request.name.strip() if request.name else None,
            description=request.description,
            draft_config=request.draft_config,
        )
        if record is None:
            raise HTTPException(status_code=404, detail="智能体不存在")
        return _agent_dict(record)

    @router.delete("/api/agents/{agent_id}")
    def delete_agent(agent_id: str, repo: Any = Depends(deps.get_repo)) -> dict[str, Any]:
        if not repo.delete_agent(agent_id):
            raise HTTPException(status_code=404, detail="智能体不存在")
        return {"id": agent_id, "deleted": True}

    @router.post("/api/agents/{agent_id}/publish", status_code=201)
    def publish_agent(agent_id: str, repo: Any = Depends(deps.get_repo)) -> dict[str, Any]:
        try:
            record = workshop_publish_agent(repo, agent_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if record is None:
            raise HTTPException(status_code=404, detail="智能体不存在")
        return _agent_version_dict(record)

    @router.get("/api/agents/{agent_id}/versions")
    def list_agent_versions(agent_id: str, repo: Any = Depends(deps.get_repo)) -> list[dict[str, Any]]:
        if repo.get_agent(agent_id) is None:
            raise HTTPException(status_code=404, detail="智能体不存在")
        return [_agent_version_dict(v) for v in repo.list_agent_versions(agent_id)]

    @router.get("/api/usage/summary")
    def usage_summary(
        days: int = 7,
        tz_offset: int = 0,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        return repo.usage_summary(
            days=max(1, min(days, 90)),
            tz_offset_minutes=max(-720, min(tz_offset, 840)),
        )

    @router.get("/api/usage/alerts")
    def usage_alerts(repo: Any = Depends(deps.get_repo)) -> dict[str, Any]:
        failed = repo.failed_runs(limit=10)
        stale = repo.stale_pending_approvals()
        return {
            "failed_runs": [
                {
                    "id": record.id,
                    "session_id": record.session_id,
                    "question": record.question,
                    "error": redact_text(record.error) if record.error else None,
                    "finished_at": _iso(record.finished_at),
                }
                for record in failed
            ],
            "stale_approvals": [
                {
                    "id": record.id,
                    "run_id": record.run_id,
                    "summary": record.summary,
                    "created_at": _iso(record.created_at),
                }
                for record in stale
            ],
        }

    @router.get("/api/evaluations")
    def list_evaluations(repo: Any = Depends(deps.get_repo)) -> list[dict[str, Any]]:
        return [_eval_run_dict(record) for record in repo.list_eval_runs()]

    @router.get("/api/evaluations/{eval_run_id}")
    def get_evaluation(eval_run_id: str, repo: Any = Depends(deps.get_repo)) -> dict[str, Any]:
        record = repo.get_eval_run(eval_run_id)
        if record is None:
            raise HTTPException(status_code=404, detail="评测不存在")
        return {
            "run": _eval_run_dict(record),
            "results": [_eval_result_dict(item) for item in repo.list_eval_results(eval_run_id)],
        }


    return router
