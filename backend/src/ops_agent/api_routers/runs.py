"""运行、审批、客户端工具与 SSE 事件路由。"""

from __future__ import annotations

import asyncio
import json
import os
import re
from typing import Any

import anyio
from pathlib import Path

from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.responses import StreamingResponse

from ops_agent.api_deps import ApiDeps
from ops_agent.api_models import (
    ClientToolResultRequest,
    CreateRunRequest,
    DecisionRequest,
    EditQueuedRunRequest,
    MoveQueuedRunRequest,
    RestoreFileCheckpointRequest,
)
from ops_agent.api_snapshots import run_history_payload
from ops_agent.api_views import (
    _approval_dict,
    _client_tool_dict,
    _iso,
    _lease_dict,
    _run_dict,
)
from ops_agent.repo import TERMINAL_STATUSES
from agent_ext_workspace.checkpoints import (
    FileCheckpointConflict,
    file_checkpoint_diff,
    restore_workspace_checkpoint,
)
from agent_ext_workspace.workspaces import WorkspaceError
from core.event_bus import run_event_bus
from core.redaction import redact_text
from core.run_context import request_cancel as signal_run_cancel
from ops_agent.repositories.base import ACTIVE_STATUSES


def _event_poll_seconds() -> float:
    try:
        return max(1.0, float(os.environ.get("OPS_AGENT_EVENT_POLL_SECONDS", "5")))
    except ValueError:
        return 5.0


# 事件总线负责即时唤醒；这个超时只用于跨进程无通知通道时的兜底查询
EVENT_POLL_SECONDS = _event_poll_seconds()
HEARTBEAT_EVERY_TIMEOUTS = 3


SESSION_TITLE_MAX_CHARS = 32


def _derive_session_title(question: str) -> str:
    text = re.sub(r"\s+", " ", str(question or "")).strip()
    text = text.lstrip("#>-* ").strip()
    if not text:
        return ""
    if len(text) > SESSION_TITLE_MAX_CHARS:
        text = text[:SESSION_TITLE_MAX_CHARS].rstrip() + "…"
    return text


def _apply_session_title(repo: Any, session_id: str, question: str) -> None:
    title = _derive_session_title(question)
    if not title:
        return
    auto_title = getattr(repo, "auto_title_session", None)
    if callable(auto_title):
        auto_title(session_id, title)


_LOCAL_GRANT_TOOLS = {
    "local_list",
    "local_read",
    "local_write",
    "upload_to_server",
}


def _local_grant_details(record: Any) -> tuple[Path, str] | None:
    tool_name = str(getattr(record, "tool_name", ""))
    if tool_name not in _LOCAL_GRANT_TOOLS:
        return None
    arguments = getattr(record, "arguments", None) or {}
    raw = arguments.get("path") or arguments.get("local_path")
    if not raw:
        return None
    path = Path(str(raw)).expanduser()
    if not path.is_absolute():
        return None
    directory = path if path.is_dir() else path.parent
    capability = (
        "upload"
        if tool_name == "upload_to_server"
        else "write"
        if tool_name == "local_write"
        else "read"
    )
    return directory, capability


def _grant_local_directory(repo: Any, record: Any) -> list[str]:
    details = _local_grant_details(record)
    if details is None:
        return []
    directory, capability = details
    from ops_agent.local_grants import grant_directory

    granted = grant_directory(record.run_id, directory, capability)
    if granted is None:
        return []
    try:
        repo.record_audit(
            category="local_access",
            action="local.grant",
            outcome="succeeded",
            summary=f"本任务允许访问本地目录：{granted}",
            resource_type="local_path",
            resource_id=str(granted),
            source="api",
            metadata={
                "run_id": record.run_id,
                "tool_name": tool_name,
                "capability": capability,
            },
        )
    except Exception:
        pass
    return [str(granted)]


def _always_allow_directory(
    deps: Any, repo: Any, record: Any
) -> tuple[str | None, str | None]:
    details = _local_grant_details(record)
    if details is None:
        return None, None
    directory, capability = details
    resolved = directory.expanduser().resolve(strict=False)
    try:
        service = deps.get_settings_service()
        current = service.get_local_settings()
        roots = [dict(item) for item in (current.get("roots") or [])]
        merged = None
        for item in roots:
            try:
                existing = Path(str(item.get("path") or "")).expanduser().resolve(
                    strict=False
                )
            except OSError:
                continue
            if existing == resolved:
                merged = item
                break
        if merged is None:
            merged = {
                "path": str(resolved),
                "read": True,
                "write": False,
                "upload": False,
            }
            roots.append(merged)
        merged["read"] = True
        if capability == "write":
            merged["write"] = True
        elif capability == "upload":
            merged["upload"] = True
        service.update_local_settings({**current, "roots": roots})
        deps.invalidate_runtime()
        repo.record_audit(
            category="local_access",
            action="local.grant_persistent",
            outcome="succeeded",
            summary=f"始终允许访问本地目录：{resolved}",
            resource_type="local_path",
            resource_id=str(resolved),
            source="api",
            metadata={
                "run_id": getattr(record, "run_id", None),
                "tool_name": getattr(record, "tool_name", ""),
                "capability": capability,
            },
        )
        return str(resolved), None
    except Exception as exc:  # noqa: BLE001 - 持久化失败不撤销本次批准
        return None, str(exc)[:300]


def _remember_outside_roots(repo: Any, record: Any) -> list[str]:
    """把审批时确认过的越界目录写回该服务器的可读目录配置。"""
    event = getattr(record, "policy_decision", None)
    if not isinstance(event, dict):
        return []
    arguments = getattr(record, "arguments", None) or {}
    host = str(event.get("target_host") or arguments.get("host") or "")
    if not host:
        return []
    target = repo.get_server_target_by_alias(host)
    if target is None:
        return []
    existing = [str(item) for item in (getattr(target, "read_roots", None) or [])]
    added: list[str] = []
    for raw in event.get("suggested_roots") or []:
        root = str(raw).strip().rstrip("/")
        if not root.startswith("/") or root == "/" or ".." in root.split("/"):
            continue
        if root in existing or root in added:
            continue
        added.append(root)
    if not added:
        return []
    repo.update_server_target(target.id, read_roots=(existing + added)[:50])
    return added


def build_runs_router(deps: ApiDeps) -> APIRouter:
    router = APIRouter(tags=["runs"])
    @router.post("/api/sessions/{session_id}/runs", status_code=201)
    def create_run(
        session_id: str, request: CreateRunRequest, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        agent_version_id = None
        if request.agent_id:
            agent = repo.get_agent(request.agent_id)
            if agent is None:
                raise HTTPException(status_code=404, detail="智能体不存在")
            if not agent.published_version_id:
                raise HTTPException(status_code=409, detail="智能体尚未发布，请先发布版本")
            agent_version_id = agent.published_version_id
        attachments = repo.list_attachments_by_ids(request.attachment_ids)
        if len(attachments) != len(set(request.attachment_ids)):
            raise HTTPException(status_code=400, detail="附件不存在或已被删除")
        if any(record.session_id != session_id for record in attachments):
            raise HTTPException(status_code=400, detail="附件不属于当前会话")
        run = repo.create_run(
            session_id,
            request.question.strip(),
            agent_version_id=agent_version_id,
            attachment_ids=[record.id for record in attachments],
        )
        _apply_session_title(repo, session_id, request.question)
        return _run_dict(repo.get_run(run.id))

    @router.get("/api/sessions/{session_id}/runs")
    def list_runs(session_id: str, repo: Any = Depends(deps.get_repo)) -> list[dict[str, Any]]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        return [_run_dict(r) for r in repo.list_runs(session_id)]

    @router.get("/api/needs-me")
    def list_needs_me(
        repo: Any = Depends(deps.get_repo),
    ) -> list[dict[str, Any]]:
        sessions = {item.id: item for item in repo.list_sessions()}
        items: list[dict[str, Any]] = []

        def session_title(session_id: str) -> str:
            return getattr(sessions.get(session_id), "title", "") or ""

        for run in repo.list_active_runs():
            for approval in repo.list_approvals(run.id):
                if approval.status != "pending":
                    continue
                items.append(
                    {
                        "id": approval.id,
                        "kind": "approval",
                        "session_id": run.session_id,
                        "run_id": run.id,
                        "session_title": session_title(run.session_id),
                        "question": run.question,
                        "summary": redact_text(
                            str(getattr(approval, "summary", "") or "")
                        ),
                        "status": run.status,
                        "created_at": _iso(getattr(approval, "created_at", None)),
                    }
                )
            if run.status == "waiting_client_tool":
                items.append(
                    {
                        "id": run.id,
                        "kind": "question",
                        "session_id": run.session_id,
                        "run_id": run.id,
                        "session_title": session_title(run.session_id),
                        "question": run.question,
                        "summary": "等待客户端工具返回结果",
                        "status": run.status,
                        "created_at": _iso(run.created_at),
                    }
                )

        for session in repo.list_sessions():
            if not session.unread:
                continue
            runs = repo.list_runs(session.id)
            last = runs[-1] if runs else None
            if last is None or last.status != "failed":
                continue
            items.append(
                {
                    "id": f"failed:{last.id}",
                    "kind": "failed",
                    "session_id": session.id,
                    "run_id": last.id,
                    "session_title": session.title or "",
                    "question": last.question,
                    "summary": redact_text(str(last.error or "运行失败")),
                    "status": last.status,
                    "created_at": _iso(last.finished_at or last.created_at),
                }
            )

        items.sort(key=lambda item: item.get("created_at") or "", reverse=True)
        return items

    @router.get("/api/runs/active")
    def list_active_runs(
        repo: Any = Depends(deps.get_repo),
    ) -> list[dict[str, Any]]:
        sessions = {item.id: item for item in repo.list_sessions()}
        result: list[dict[str, Any]] = []
        for run in repo.list_active_runs():
            item = _run_dict(run)
            session = sessions.get(run.session_id)
            pending = sum(
                1
                for approval in repo.list_approvals(run.id)
                if approval.status == "pending"
            )
            item.update(
                {
                    "session_title": getattr(session, "title", "") or "",
                    "workspace_id": getattr(session, "workspace_id", None),
                    "pending_approvals": pending,
                }
            )
            result.append(item)
        return result

    @router.get("/api/runs/{run_id}")
    def get_run(run_id: str, repo: Any = Depends(deps.get_repo)) -> dict[str, Any]:
        run = repo.get_run(run_id)
        if run is None:
            raise HTTPException(status_code=404, detail="运行不存在")
        return _run_dict(run)

    @router.post("/api/runs/{run_id}/cancel")
    def cancel_run(run_id: str, repo: Any = Depends(deps.get_repo)) -> dict[str, Any]:
        status = repo.request_cancel(run_id)
        if status is None:
            raise HTTPException(status_code=404, detail="运行不存在")
        # 同进程内立即打断正在执行的长命令，不必等工具自己超时
        signal_run_cancel(run_id)
        return {"id": run_id, "status": status}

    @router.post("/api/sessions/{session_id}/stop")
    def stop_session(
        session_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        result = repo.stop_session(session_id)
        for run_id in result.get("stopped_run_ids") or []:
            signal_run_cancel(str(run_id))
        repo.record_audit(
            category="execution",
            action="session.stopped",
            outcome="succeeded",
            severity="warning",
            summary=(
                "停止会话，取消 "
                f"{len(result.get('stopped_run_ids') or [])} 个运行"
            ),
            session_id=session_id,
            resource_type="session",
            resource_id=session_id,
            metadata=result,
        )
        return result

    @router.post("/api/runs/{run_id}/interject")
    def interject_run(
        run_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        queued = repo.get_run(run_id)
        if queued is None:
            raise HTTPException(status_code=404, detail="运行不存在")
        if queued.status == "interjected":
            active = next(
                (
                    run
                    for run in repo.list_runs(queued.session_id)
                    if run.id != queued.id and run.status in ACTIVE_STATUSES
                ),
                None,
            )
            return {
                "run": _run_dict(queued),
                "active_run": _run_dict(active or queued),
            }
        if queued.status == "running":
            raise HTTPException(
                status_code=409,
                detail="这条等待消息已经开始执行，无需插话",
            )
        if queued.status != "queued":
            raise HTTPException(
                status_code=409, detail="这条消息已经结束，无法插话"
            )
        active = next(
            (
                run
                for run in repo.list_runs(queued.session_id)
                if run.id != queued.id and run.status in ACTIVE_STATUSES
            ),
            None,
        )
        if active is None:
            raise HTTPException(
                status_code=409,
                detail="当前没有运行中的任务，消息将继续排队执行",
            )
        result = repo.interject_run(queued.id, active.id, queued.question)
        if result is None:
            raise HTTPException(status_code=409, detail="插话失败，请刷新后重试")
        return {
            "run": _run_dict(result[0]),
            "active_run": _run_dict(result[1]),
        }

    @router.patch("/api/runs/{run_id}/question")
    def update_queued_run_question(
        run_id: str,
        request: EditQueuedRunRequest,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        content = request.content.strip()
        if not content:
            raise HTTPException(status_code=400, detail="消息内容不能为空")
        run = repo.update_queued_question(run_id, content)
        if run is None:
            raise HTTPException(
                status_code=409, detail="只有等待中的消息可以编辑"
            )
        return _run_dict(run)

    @router.post("/api/runs/{run_id}/move")
    def move_queued_run(
        run_id: str,
        request: MoveQueuedRunRequest,
        repo: Any = Depends(deps.get_repo),
    ) -> list[dict[str, Any]]:
        queued = repo.move_queued_run(run_id, request.direction)
        if queued is None:
            raise HTTPException(
                status_code=409, detail="只有等待中的消息可以调整顺序"
            )
        return [_run_dict(item) for item in queued]

    @router.delete("/api/runs/{run_id}/queued")
    def delete_queued_run(
        run_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        if not repo.delete_queued_run(run_id):
            raise HTTPException(
                status_code=409, detail="只有等待中的消息可以删除"
            )
        return {"id": run_id, "deleted": True}


    @router.get("/api/sessions/{session_id}/file-checkpoints")
    def list_file_checkpoints(
        session_id: str, repo: Any = Depends(deps.get_repo)
    ) -> list[dict[str, Any]]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        return [
            repo.checkpoint_dict(record)
            for record in repo.list_file_checkpoints(session_id)
        ]

    @router.get("/api/file-checkpoints/{checkpoint_id}/diff")
    def get_file_checkpoint_diff(
        checkpoint_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        try:
            return file_checkpoint_diff(repo, checkpoint_id)
        except WorkspaceError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    @router.post("/api/file-checkpoints/{checkpoint_id}/restore")
    def restore_file_checkpoint(
        checkpoint_id: str,
        request: RestoreFileCheckpointRequest,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        record = repo.get_file_checkpoint(checkpoint_id)
        if record is None:
            raise HTTPException(status_code=404, detail="检查点不存在")
        try:
            restored = restore_workspace_checkpoint(
                repo, checkpoint_id, force=request.force
            )
        except FileCheckpointConflict as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except WorkspaceError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        try:
            repo.record_audit(
                category="execution",
                action="file.checkpoint_restored",
                outcome="succeeded",
                severity="warning",
                summary=f"回滚文件：{record.path}",
                session_id=record.session_id,
                run_id=record.run_id,
                resource_type="file",
                resource_id=checkpoint_id,
            )
        except Exception:
            pass
        return restored

    @router.get("/api/runs/{run_id}/approvals")
    def list_approvals(run_id: str, repo: Any = Depends(deps.get_repo)) -> list[dict[str, Any]]:
        if repo.get_run(run_id) is None:
            raise HTTPException(status_code=404, detail="运行不存在")
        return [_approval_dict(a) for a in repo.list_approvals(run_id)]

    @router.post("/api/approvals/{approval_id}/decision")
    def decide_approval(
        approval_id: str, request: DecisionRequest, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        outcome, record = repo.decide_approval(
            approval_id,
            decision=request.decision,
            decided_by=request.decided_by,
            lease_minutes=request.lease_minutes,
        )
        if outcome == "not_found":
            raise HTTPException(status_code=404, detail="审批不存在")
        if outcome == "expired":
            raise HTTPException(status_code=409, detail="审批已过期，需要重新发起")
        if outcome == "lease_not_supported":
            raise HTTPException(
                status_code=400, detail="该操作不支持授权租约，请选择仅本次批准"
            )
        if outcome == "conflict":
            current = record.status if record is not None else "unknown"
            if current == "expired":
                raise HTTPException(status_code=409, detail="审批已过期，需要重新发起")
            raise HTTPException(status_code=409, detail=f"审批已处于 {current} 状态，不能重复决策")
        remembered: list[str] = []
        if (
            request.decision == "approved"
            and request.remember_roots
            and record is not None
        ):
            remembered = _remember_outside_roots(repo, record)
        granted: list[str] = []
        always_allowed = None
        always_allow_error = None
        if request.decision == "approved" and record is not None:
            # 本地工具一旦获准执行，就把该目录授权给本次任务；授权随运行结束回收。
            granted = _grant_local_directory(repo, record)
            if request.always_allow:
                always_allowed, always_allow_error = _always_allow_directory(
                    deps, repo, record
                )
        lease = (
            repo.get_lease_by_approval(approval_id)
            if request.decision == "approved" and request.lease_minutes > 0
            else None
        )
        return {
            "outcome": outcome,
            "approval": _approval_dict(record),
            "lease": _lease_dict(lease) if lease is not None else None,
            "remembered_roots": remembered,
            "granted_directories": granted,
            "always_allowed": always_allowed,
            "always_allow_error": always_allow_error,
        }

    @router.get("/api/runs/{run_id}/client-tools")
    def list_client_tools(
        run_id: str, repo: Any = Depends(deps.get_repo)
    ) -> list[dict[str, Any]]:
        if repo.get_run(run_id) is None:
            raise HTTPException(status_code=404, detail="运行不存在")
        return [_client_tool_dict(record) for record in repo.list_client_tool_calls(run_id)]

    @router.post("/api/runs/{run_id}/client-tools/{call_id}/result")
    def submit_client_tool_result(
        run_id: str,
        call_id: str,
        request: ClientToolResultRequest,
        repo: Any = Depends(deps.get_repo),
    ) -> dict[str, Any]:
        run = repo.get_run(run_id)
        if run is None:
            raise HTTPException(status_code=404, detail="运行不存在")
        if run.status != "waiting_client_tool":
            # 前端在 SSE 重连/回放时会重复上报同一个结果，已处理过的调用直接返回原结果
            existing = next(
                (
                    item
                    for item in repo.list_client_tool_calls(run_id)
                    if item.call_id == call_id
                ),
                None,
            )
            if existing is not None and existing.status in {"completed", "consumed"}:
                return _client_tool_dict(existing)
            raise HTTPException(status_code=409, detail="运行当前不在等待客户端工具结果")
        record = repo.finish_client_tool_call(
            run_id=run_id,
            call_id=call_id,
            content=request.content,
            is_error=request.is_error,
        )
        if record is None:
            raise HTTPException(status_code=409, detail="客户端工具调用不存在或已处理")
        repo.append_event(
            run_id,
            "client_tool_result",
            {
                "call_id": call_id,
                "ok": not request.is_error,
                "content": request.content,
            },
        )
        repo.update_run_status(run_id, "queued")
        return _client_tool_dict(record)


    @router.get("/api/runs/{run_id}/events/history")
    def event_history(
        run_id: str, repo: Any = Depends(deps.get_repo)
    ) -> list[dict[str, Any]]:
        if repo.get_run(run_id) is None:
            raise HTTPException(status_code=404, detail="运行不存在")
        return run_history_payload(repo, run_id)

    @router.get("/api/runs/{run_id}/events")
    async def stream_events(
        run_id: str,
        after: int = 0,
        last_event_id: str | None = Header(default=None, alias="Last-Event-ID"),
        repo: Any = Depends(deps.get_repo),
    ) -> StreamingResponse:
        run = await anyio.to_thread.run_sync(repo.get_run, run_id)
        if run is None:
            raise HTTPException(status_code=404, detail="运行不存在")
        start = after
        if last_event_id:
            try:
                start = max(start, int(last_event_id))
            except ValueError:
                pass

        async def generate() -> Any:
            last = start
            subscription = run_event_bus.subscribe(run_id)
            idle_timeouts = 0
            try:
                while True:
                    # 先清信号再查库：查询期间产生的事件会让 wait 立刻返回
                    subscription.clear()
                    events = await anyio.to_thread.run_sync(
                        lambda: repo.list_events(run_id, after_seq=last)
                    )
                    for event in events:
                        last = event.seq
                        data = json.dumps(event.payload, ensure_ascii=False)
                        yield f"id: {event.seq}\nevent: {event.kind}\ndata: {data}\n\n"
                    current = await anyio.to_thread.run_sync(repo.get_run, run_id)
                    if (
                        current is not None
                        and current.status in TERMINAL_STATUSES
                        and not events
                    ):
                        break
                    try:
                        await asyncio.wait_for(
                            subscription.wait(), timeout=EVENT_POLL_SECONDS
                        )
                        idle_timeouts = 0
                    except asyncio.TimeoutError:
                        idle_timeouts += 1
                        if idle_timeouts >= HEARTBEAT_EVERY_TIMEOUTS:
                            idle_timeouts = 0
                            yield ": keep-alive\n\n"
            finally:
                subscription.close()

        return StreamingResponse(
            generate(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    return router
