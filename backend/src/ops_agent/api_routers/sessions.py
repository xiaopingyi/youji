"""会话、消息、附件与 context-ref 路由。"""

from __future__ import annotations

import base64
import binascii
import mimetypes
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse, Response

from ops_agent.api_deps import ApiDeps
from ops_agent.api_models import (
    AttachmentCreateRequest,
    CreateSessionRequest,
    EditMessageRequest,
    MessageFeedbackRequest,
    SessionUpdateRequest,
)
from ops_agent.api_snapshots import messages_payload, session_snapshot_payload
from ops_agent.api_views import (
    _attachment_dict,
    _attachment_text,
    _feedback_dict,
    _iso,
    _lease_dict,
    _message_dict,
    _run_dict,
    _session_dict,
)
from core.audit import audit_actor_id
from ops_agent.config import Settings
from core.context_engine import effective_context_budget
from core.context_store import ContextRefExpired, ContextRefNotFound, ContextStore
from core.llm import build_chat_client
from core.redaction import redact_text
from core.session_context import (
    compact_session_context,
    inspect_session_context,
)
from core.session_export import build_session_markdown, session_export_filename
from core.task_state import get_or_build_task_state, rebuild_task_state
from core.project_memory import apply_session_sharing
from ops_agent.ops.actions import MANUAL_ACTION_SESSION_TITLE
from ops_agent.settings_service import ConfigurationError
from core.storage import attachments_dir, ensure_database_url

MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
ACTIVE_RUN_STATUSES = ("running", "waiting_approval", "waiting_client_tool")


def _runtime_for_session(deps: ApiDeps, session: Any) -> Any:
    base = ensure_database_url(Settings.from_env())
    try:
        return deps.get_settings_service().resolve_runtime_settings(
            base,
            provider_id=getattr(session, "model_provider_id", None),
            model_entry_id=getattr(session, "model_entry_id", None),
        )
    except ConfigurationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def build_sessions_router(deps: ApiDeps) -> APIRouter:
    router = APIRouter(tags=["sessions"])
    @router.post("/api/sessions", status_code=201)
    def create_session(
        request: CreateSessionRequest, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        if request.workspace_id and repo.get_workspace(request.workspace_id) is None:
            raise HTTPException(status_code=400, detail="工作区不存在")
        entry = (
            repo.get_provider_model(request.model_entry_id)
            if request.model_entry_id
            else None
        )
        if request.model_entry_id and entry is None:
            raise HTTPException(status_code=400, detail="所选模型不存在")
        record = repo.create_session(
            request.title,
            model_provider_id=(
                entry.provider_id if entry is not None else request.model_provider_id
            ),
            model_entry_id=request.model_entry_id,
            workspace_id=request.workspace_id,
            project_alias=request.project_alias,
            project_aliases=request.project_aliases or None,
            permission_mode=request.permission_mode,
            plan_approval=request.plan_approval,
            goal_mode=request.goal_mode,
            goal_max_rounds=request.goal_max_rounds,
            share_memory=request.share_memory,
        )
        return _session_dict(record)

    @router.post("/api/sessions/{session_id}/branch", status_code=201)
    def branch_session(
        session_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        try:
            created = repo.branch_session(session_id)
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return _session_dict(created)

    @router.patch("/api/sessions/{session_id}")
    def update_session(
        session_id: str,
        request: SessionUpdateRequest,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        existing = repo.get_session(session_id)
        if existing is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        previous_permission = existing.permission_mode
        updates: dict[str, Any] = {}
        if "title" in request.model_fields_set:
            title = (request.title or "").strip()
            if not title:
                raise HTTPException(status_code=400, detail="会话标题不能为空")
            updates["title"] = title
        if "pinned" in request.model_fields_set:
            updates["pinned"] = bool(request.pinned)
        if "model_entry_id" in request.model_fields_set:
            entry = (
                repo.get_provider_model(request.model_entry_id)
                if request.model_entry_id
                else None
            )
            if request.model_entry_id and entry is None:
                raise HTTPException(status_code=400, detail="所选模型不存在")
            updates["model_entry_id"] = request.model_entry_id
            updates["model_provider_id"] = (
                entry.provider_id if entry is not None else None
            )
        elif "model_provider_id" in request.model_fields_set:
            updates["model_provider_id"] = request.model_provider_id
            updates["model_entry_id"] = None
        if "project_aliases" in request.model_fields_set:
            updates["project_aliases"] = request.project_aliases or []
        elif "project_alias" in request.model_fields_set:
            updates["project_alias"] = request.project_alias
        if "skill_item_ids" in request.model_fields_set:
            skill_ids = [str(item) for item in (request.skill_item_ids or [])]
            for skill_id in skill_ids:
                item = repo.get_library_item(skill_id)
                if item is None or item.kind != "skill":
                    raise HTTPException(status_code=400, detail="所选技能不存在")
                if repo.latest_library_version(skill_id) is None:
                    raise HTTPException(
                        status_code=400, detail="所选技能还没有已发布版本"
                    )
            updates["skill_item_ids"] = skill_ids
        if "mcp_server_ids" in request.model_fields_set:
            mcp_ids = request.mcp_server_ids
            if mcp_ids is not None:
                mcp_ids = [str(item) for item in mcp_ids]
                for server_id in mcp_ids:
                    if repo.get_mcp_server(server_id) is None:
                        raise HTTPException(
                            status_code=400, detail="所选 MCP 服务不存在"
                        )
            updates["mcp_server_ids"] = mcp_ids
        if "workspace_id" in request.model_fields_set:
            if (
                request.workspace_id
                and repo.get_workspace(request.workspace_id) is None
            ):
                raise HTTPException(status_code=400, detail="工作区不存在")
            updates["workspace_id"] = request.workspace_id
        if request.permission_mode is not None:
            updates["permission_mode"] = request.permission_mode
        if "plan_approval" in request.model_fields_set:
            updates["plan_approval"] = bool(request.plan_approval)
        if "goal_mode" in request.model_fields_set:
            updates["goal_mode"] = bool(request.goal_mode)
        if "goal_max_rounds" in request.model_fields_set:
            updates["goal_max_rounds"] = int(request.goal_max_rounds or 10)
        if "share_memory" in request.model_fields_set:
            updates["share_memory"] = bool(request.share_memory)
        record = repo.update_session(session_id, **updates)
        if "share_memory" in request.model_fields_set:
            apply_session_sharing(
                repo,
                session_id=session_id,
                share_memory=bool(request.share_memory),
            )
            record = repo.get_session(session_id)
        if record is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        if (
            request.permission_mode is not None
            and request.permission_mode != previous_permission
        ):
            repo.record_audit(
                category="permission",
                action="permission.changed",
                outcome="succeeded",
                severity="warning",
                summary=(
                    f"权限模式从 {previous_permission} 切换为 "
                    f"{request.permission_mode}"
                ),
                session_id=session_id,
                resource_type="session",
                resource_id=session_id,
                changes={
                    "before": previous_permission,
                    "after": request.permission_mode,
                },
            )
        return _session_dict(record)

    @router.get("/api/sessions/{session_id}/leases")
    def list_session_leases(
        session_id: str, repo: Any = Depends(deps.get_repo)
    ) -> list[dict[str, Any]]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        return [_lease_dict(item) for item in repo.list_leases(session_id)]

    @router.delete("/api/sessions/{session_id}/leases/{lease_id}")
    def revoke_session_lease(
        session_id: str,
        lease_id: str,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        record = repo.revoke_lease(
            session_id, lease_id, revoked_by=audit_actor_id()
        )
        if record is None:
            raise HTTPException(status_code=404, detail="授权租约不存在")
        return {"id": record.id, "revoked": True}

    @router.get("/api/sessions")
    def list_sessions(
        workspace_id: str | None = None, repo: Any = Depends(deps.get_repo)
    ) -> list[dict[str, Any]]:
        return [
            _session_dict(s)
            for s in repo.list_sessions(workspace_id=workspace_id or None)
            if s.title != MANUAL_ACTION_SESSION_TITLE
        ]

    @router.post("/api/sessions/{session_id}/read")
    def mark_session_read(
        session_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        record = repo.mark_session_read(session_id)
        if record is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        return _session_dict(record)

    @router.get("/api/sessions/{session_id}/export")
    def export_session(
        session_id: str, repo: Any = Depends(deps.get_repo)
    ) -> Response:
        session = repo.get_session(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        runs = repo.list_runs(session_id)
        approvals_by_run = {
            run.id: repo.list_approvals(run.id) for run in runs
        }
        workspace = None
        if getattr(session, "workspace_id", None):
            workspace = repo.get_workspace(session.workspace_id)
        markdown = build_session_markdown(
            session=session,
            events=repo.list_session_events(session_id),
            runs=runs,
            approvals_by_run=approvals_by_run,
            workspace_name=getattr(workspace, "name", None),
        )
        filename = session_export_filename(session)
        repo.record_audit(
            category="data_access",
            action="session.exported",
            outcome="succeeded",
            summary=f"导出会话「{session.title or '未命名会话'}」",
            session_id=session_id,
            resource_type="session",
            resource_id=session_id,
            metadata={
                "filename": filename,
                "bytes": len(markdown.encode("utf-8")),
                "runs": len(runs),
            },
        )
        headers = {
            "Content-Disposition": (
                f'attachment; filename="session-{session_id[:8]}.md"; '
                f"filename*=UTF-8''{quote(filename)}"
            )
        }
        return Response(
            content=markdown,
            media_type="text/markdown; charset=utf-8",
            headers=headers,
        )

    @router.get("/api/sessions/{session_id}/task-state")
    def get_task_state(
        session_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        return get_or_build_task_state(repo, session_id).as_dict()

    @router.post("/api/sessions/{session_id}/task-state/rebuild")
    def rebuild_session_task_state(
        session_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        return rebuild_task_state(repo, session_id).as_dict()

    @router.get("/api/sessions/{session_id}/context")
    def get_session_context(
        session_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        session = repo.get_session(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        runtime = _runtime_for_session(deps, session)
        info = inspect_session_context(
            repo.list_session_events(session_id),
            budget_tokens=effective_context_budget(runtime),
            model_window=int(getattr(runtime, "model_context_window", 0) or 0),
        )
        info["session_id"] = session_id
        info["model"] = getattr(runtime, "model", None)
        info["active_run"] = any(
            run.status in ACTIVE_RUN_STATUSES for run in repo.list_runs(session_id)
        )
        return info

    @router.post("/api/sessions/{session_id}/context/compact")
    def compact_context(
        session_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        session = repo.get_session(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        if any(run.status in ACTIVE_RUN_STATUSES for run in repo.list_runs(session_id)):
            raise HTTPException(
                status_code=409, detail="会话有运行中的任务，完成后再压缩上下文"
            )
        runtime = _runtime_for_session(deps, session)
        client = None
        try:
            client = build_chat_client(runtime)
        except Exception:
            client = None
        try:
            return compact_session_context(
                repo,
                session_id,
                budget_tokens=effective_context_budget(runtime),
                model_window=int(
                    getattr(runtime, "model_context_window", 0) or 0
                ),
                client=client,
                settings=runtime,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get("/api/sessions/{session_id}/messages")
    def list_messages(
        session_id: str, repo: Any = Depends(deps.get_repo)
    ) -> list[dict[str, Any]]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        return messages_payload(repo, session_id)

    @router.get("/api/sessions/{session_id}/snapshot")
    def session_snapshot(
        session_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        """一次返回消息、运行与运行历史，供切换会话时原子加载。"""
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        return session_snapshot_payload(repo, session_id)

    @router.put("/api/sessions/{session_id}/messages/{message_id}/feedback")
    def upsert_message_feedback(
        session_id: str,
        message_id: int,
        request: MessageFeedbackRequest,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        message = repo.get_message(session_id, message_id)
        if message is None:
            raise HTTPException(status_code=404, detail="消息不存在")
        if message.role != "assistant":
            raise HTTPException(status_code=400, detail="只能对助手回答提交反馈")
        reasons: list[str] = []
        if request.rating == "down":
            for raw in request.reasons:
                text = str(raw).strip()
                if text and text not in reasons:
                    reasons.append(text[:60])
        comment = (request.comment or "").strip()[:1000] or None
        if request.rating == "up":
            comment = None
        run_id = repo.assistant_message_run_ids(session_id).get(message_id)
        record = repo.upsert_message_feedback(
            session_id=session_id,
            message_id=message_id,
            run_id=run_id,
            rating=request.rating,
            reasons=reasons,
            comment=comment,
        )
        return _feedback_dict(record)

    @router.delete("/api/sessions/{session_id}/messages/{message_id}/feedback")
    def delete_message_feedback(
        session_id: str,
        message_id: int,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        if repo.get_message(session_id, message_id) is None:
            raise HTTPException(status_code=404, detail="消息不存在")
        deleted = repo.delete_message_feedback(session_id, message_id)
        return {"message_id": message_id, "deleted": deleted}

    @router.post("/api/sessions/{session_id}/messages/{message_id}/edit")
    def edit_last_message(
        session_id: str,
        message_id: int,
        request: EditMessageRequest,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        content = request.content.strip()
        if not content:
            raise HTTPException(status_code=400, detail="消息内容不能为空")
        try:
            run = repo.replace_last_turn(session_id, message_id, content)
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return _run_dict(repo.get_run(run.id))

    @router.delete("/api/sessions/{session_id}")
    def delete_session(session_id: str, repo: Any = Depends(deps.get_repo)) -> dict[str, Any]:
        existing = repo.get_session(session_id)
        if existing is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        ContextStore(repo).delete_for_session(session_id)
        for record in repo.list_session_attachments(session_id):
            if record.storage_path:
                Path(record.storage_path).unlink(missing_ok=True)
        if not repo.delete_session(session_id):
            raise HTTPException(status_code=404, detail="会话不存在")
        repo.record_audit(
            category="lifecycle",
            action="session.deleted",
            outcome="succeeded",
            severity="warning",
            summary=f"删除会话「{existing.title or '未命名会话'}」",
            session_id=session_id,
            resource_type="session",
            resource_id=session_id,
            metadata={"workspace_id": getattr(existing, "workspace_id", None)},
        )
        return {"id": session_id, "deleted": True}

    @router.get("/api/sessions/{session_id}/attachments")
    def list_attachments(
        session_id: str, repo: Any = Depends(deps.get_repo)
    ) -> list[dict[str, Any]]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        return [
            _attachment_dict(record)
            for record in repo.list_session_attachments(session_id)
        ]

    @router.post("/api/sessions/{session_id}/attachments", status_code=201)
    def create_attachment(
        session_id: str,
        request: AttachmentCreateRequest,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        try:
            data = base64.b64decode(request.data_base64, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise HTTPException(status_code=400, detail="附件内容不是合法 Base64") from exc
        if not data:
            raise HTTPException(status_code=400, detail="附件不能为空")
        if len(data) > MAX_ATTACHMENT_BYTES:
            raise HTTPException(status_code=400, detail="附件不能超过 10MB")
        filename = Path(request.filename.replace("\\", "/")).name.strip() or "attachment"
        content_type = (
            request.content_type
            or mimetypes.guess_type(filename)[0]
            or "application/octet-stream"
        )
        suffix = Path(filename).suffix[:16]
        path = attachments_dir() / f"{uuid.uuid4().hex}{suffix}"
        path.write_bytes(data)
        record = repo.create_attachment(
            session_id=session_id,
            filename=filename,
            content_type=content_type,
            size=len(data),
            storage_path=str(path),
            text_content=_attachment_text(filename, content_type, data),
        )
        return _attachment_dict(record)

    @router.get("/api/attachments/{attachment_id}/download")
    def download_attachment(
        attachment_id: str, repo: Any = Depends(deps.get_repo)
    ) -> FileResponse:
        record = repo.get_attachment(attachment_id)
        if record is None or not record.storage_path:
            raise HTTPException(status_code=404, detail="附件不存在")
        path = Path(record.storage_path)
        if not path.is_file():
            raise HTTPException(status_code=404, detail="附件文件已丢失")
        return FileResponse(
            path,
            media_type=record.content_type or "application/octet-stream",
            filename=record.filename,
        )

    @router.delete("/api/attachments/{attachment_id}")
    def delete_attachment(
        attachment_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        record = repo.get_attachment(attachment_id)
        if record is None:
            raise HTTPException(status_code=404, detail="附件不存在")
        if record.storage_path:
            Path(record.storage_path).unlink(missing_ok=True)
        repo.delete_attachment(attachment_id)
        return {"id": attachment_id, "deleted": True}

    @router.get("/api/context-refs/{ref_id}")
    def get_context_ref(
        ref_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        record = repo.get_context_ref(ref_id)
        if record is None:
            raise HTTPException(status_code=404, detail="上下文引用不存在")
        try:
            content = ContextStore(repo).read(ref_id)
        except ContextRefExpired as exc:
            raise HTTPException(status_code=410, detail=str(exc)) from exc
        except ContextRefNotFound as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return {
            "id": record.id,
            "session_id": record.session_id,
            "run_id": record.run_id,
            "kind": record.kind,
            "label": record.label,
            "size_bytes": record.size_bytes,
            "content": redact_text(content),
            "redacted": True,
            "created_at": _iso(record.created_at),
            "expires_at": _iso(record.expires_at),
        }


    return router
