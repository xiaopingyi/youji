"""运行、审批、客户端工具与 SSE 事件路由。"""

from __future__ import annotations

import json
from typing import Any

import anyio
from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.responses import StreamingResponse

from ops_agent.api_deps import ApiDeps
from ops_agent.api_models import (
    ClientToolResultRequest,
    CreateRunRequest,
    DecisionRequest,
    EditQueuedRunRequest,
)
from ops_agent.api_views import (
    _approval_dict,
    _client_tool_dict,
    _lease_dict,
    _run_dict,
)
from ops_agent.repo import TERMINAL_STATUSES
from core.redaction import redact_payload
from ops_agent.repositories.base import ACTIVE_STATUSES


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
        return _run_dict(repo.get_run(run.id))

    @router.get("/api/sessions/{session_id}/runs")
    def list_runs(session_id: str, repo: Any = Depends(deps.get_repo)) -> list[dict[str, Any]]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        return [_run_dict(r) for r in repo.list_runs(session_id)]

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
        return {"id": run_id, "status": status}

    @router.post("/api/sessions/{session_id}/stop")
    def stop_session(
        session_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        if repo.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        result = repo.stop_session(session_id)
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

    @router.delete("/api/runs/{run_id}/queued")
    def delete_queued_run(
        run_id: str, repo: Any = Depends(deps.get_repo)
    ) -> dict[str, Any]:
        if not repo.delete_queued_run(run_id):
            raise HTTPException(
                status_code=409, detail="只有等待中的消息可以删除"
            )
        return {"id": run_id, "deleted": True}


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
        lease = (
            repo.get_lease_by_approval(approval_id)
            if request.decision == "approved" and request.lease_minutes > 0
            else None
        )
        return {
            "outcome": outcome,
            "approval": _approval_dict(record),
            "lease": _lease_dict(lease) if lease is not None else None,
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
        return [
            {"seq": event.seq, "kind": event.kind, "payload": redact_payload(event.payload)}
            for event in repo.list_events(run_id, after_seq=0)
            if event.kind not in {"assistant_delta", "assistant_thinking"}
        ]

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
            while True:
                events = await anyio.to_thread.run_sync(
                    lambda: repo.list_events(run_id, after_seq=last)
                )
                for event in events:
                    last = event.seq
                    data = json.dumps(event.payload, ensure_ascii=False)
                    yield f"id: {event.seq}\nevent: {event.kind}\ndata: {data}\n\n"
                current = await anyio.to_thread.run_sync(repo.get_run, run_id)
                if current is not None and current.status in TERMINAL_STATUSES and not events:
                    break
                await anyio.sleep(0.4)

        return StreamingResponse(
            generate(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    return router
