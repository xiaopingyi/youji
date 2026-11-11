"""被控端 Agent API：注册、心跳、领取任务与上报结果。

这些接口使用独立的一次性注册令牌 / 会话令牌，不复用本地设置密钥。
令牌只以 SHA-256 摘要落库；响应里不会返回摘要。
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from ops_agent.api_deps import ApiDeps
from ops_agent.api_models import (
    OpsAgentEnrollRequest,
    OpsAgentHeartbeatRequest,
    OpsAgentJobClaimRequest,
    OpsAgentJobOutputRequest,
    OpsAgentJobResultRequest,
    OpsAgentUploadProgressRequest,
)
from ops_agent.ops.agent_transport import (
    AgentAuthError,
    AgentJobError,
    AgentTransportError,
    claim_job,
    enroll,
    append_job_output,
    heartbeat,
    job_status,
    refresh_session,
    report_upload_progress,
    submit_result,
    upload_manifest,
    upload_source,
)


def _bearer_token(request: Request) -> str:
    header = request.headers.get("authorization", "")
    scheme, _, value = header.partition(" ")
    token = value.strip()
    if scheme.lower() != "bearer" or not token:
        raise HTTPException(
            status_code=401,
            detail="缺少 Bearer 会话令牌",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return token


def _iso(value: Any) -> str | None:
    return value.isoformat() if value is not None else None


def _endpoint_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "workspace_id": record.workspace_id,
        "name": record.name,
        "server_alias": record.server_alias,
        "status": record.status,
        "token_prefix": record.token_prefix,
        "token_expires_at": _iso(record.token_expires_at),
        "enrollment_prefix": record.enrollment_prefix,
        "enrollment_expires_at": _iso(record.enrollment_expires_at),
        "enrolled_at": _iso(record.enrolled_at),
        "hostname": record.hostname,
        "agent_version": record.agent_version,
        "capabilities": dict(record.capabilities or {}),
        "last_seen_at": _iso(record.last_seen_at),
        "created_at": _iso(record.created_at),
        "updated_at": _iso(record.updated_at),
    }


def _job_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "endpoint_id": record.endpoint_id,
        "workspace_id": record.workspace_id,
        "server_alias": record.server_alias,
        "kind": getattr(record, "kind", "command"),
        "session_key": getattr(record, "session_key", None),
        "command": record.command,
        "timeout_seconds": record.timeout_seconds,
        "max_output_chars": record.max_output_chars,
        "status": record.status,
        "exit_code": record.exit_code,
        "stdout": record.stdout,
        "stderr": record.stderr,
        "error": record.error,
        "truncated": record.truncated,
        "created_at": _iso(record.created_at),
        "claimed_at": _iso(record.claimed_at),
        "finished_at": _iso(record.finished_at),
        "expires_at": _iso(record.expires_at),
    }


def _raise_transport(exc: AgentTransportError) -> None:
    if isinstance(exc, AgentAuthError):
        raise HTTPException(
            status_code=exc.status_code,
            detail=str(exc),
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc
    if isinstance(exc, AgentJobError):
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    raise HTTPException(status_code=400, detail=str(exc)) from exc


def build_agent_router(deps: ApiDeps) -> APIRouter:
    router = APIRouter(tags=["agent"])

    def repo():
        return deps.get_repo()

    @router.post("/api/agent/enroll")
    def enroll_endpoint(request: OpsAgentEnrollRequest) -> dict[str, Any]:
        try:
            record, session_token = enroll(
                repo(),
                token=request.token,
                hostname=request.hostname,
                agent_version=request.agent_version,
                capabilities=request.capabilities,
            )
        except AgentTransportError as exc:
            _raise_transport(exc)
        return {
            "endpoint": _endpoint_dict(record),
            "session_token": session_token,
            "expires_at": _iso(record.token_expires_at),
        }

    @router.post("/api/agent/heartbeat")
    def heartbeat_endpoint(
        request: Request, payload: OpsAgentHeartbeatRequest
    ) -> dict[str, Any]:
        token = _bearer_token(request)
        try:
            record = heartbeat(
                repo(),
                token=token,
                hostname=payload.hostname,
                agent_version=payload.agent_version,
                capabilities=payload.capabilities,
            )
        except AgentTransportError as exc:
            _raise_transport(exc)
        return {"endpoint": _endpoint_dict(record)}

    @router.post("/api/agent/refresh")
    def refresh_endpoint(request: Request) -> dict[str, Any]:
        token = _bearer_token(request)
        try:
            record, session_token = refresh_session(repo(), token=token)
        except AgentTransportError as exc:
            _raise_transport(exc)
        return {
            "endpoint": _endpoint_dict(record),
            "session_token": session_token,
        }

    @router.get("/api/agent/me")
    def me(request: Request) -> dict[str, Any]:
        from ops_agent.ops.agent_transport import authenticate

        token = _bearer_token(request)
        try:
            record = authenticate(repo(), token)
        except AgentTransportError as exc:
            _raise_transport(exc)
        return {"endpoint": _endpoint_dict(record)}

    @router.post("/api/agent/jobs/claim")
    def claim(request: Request, payload: OpsAgentJobClaimRequest) -> dict[str, Any]:
        token = _bearer_token(request)
        try:
            job = claim_job(
                repo(), token=token, wait_seconds=payload.wait_seconds
            )
        except AgentTransportError as exc:
            _raise_transport(exc)
        return {"job": _job_dict(job) if job is not None else None}

    @router.get("/api/agent/jobs/{job_id}")
    def job_status_route(job_id: str, request: Request) -> dict[str, Any]:
        token = _bearer_token(request)
        try:
            job = job_status(repo(), token=token, job_id=job_id)
        except AgentTransportError as exc:
            _raise_transport(exc)
        return {"job": _job_dict(job)}

    @router.get("/api/agent/jobs/{job_id}/upload")
    def upload_manifest_route(job_id: str, request: Request) -> dict[str, Any]:
        token = _bearer_token(request)
        try:
            manifest = upload_manifest(repo(), token=token, job_id=job_id)
        except AgentTransportError as exc:
            _raise_transport(exc)
        return {"upload": manifest}

    @router.get("/api/agent/jobs/{job_id}/data")
    def upload_data_route(
        job_id: str, request: Request, offset: int = 0
    ) -> StreamingResponse:
        token = _bearer_token(request)
        try:
            path, total, start = upload_source(
                repo(), token=token, job_id=job_id, offset=offset
            )
        except AgentTransportError as exc:
            _raise_transport(exc)

        def chunks() -> Any:
            with path.open("rb") as handle:
                handle.seek(start)
                while True:
                    chunk = handle.read(256 * 1024)
                    if not chunk:
                        return
                    yield chunk

        return StreamingResponse(
            chunks(),
            media_type="application/octet-stream",
            headers={
                "Content-Length": str(max(0, total - start)),
                "Cache-Control": "no-store",
            },
        )

    @router.post("/api/agent/jobs/{job_id}/progress")
    def upload_progress_route(
        job_id: str, request: Request, payload: OpsAgentUploadProgressRequest
    ) -> dict[str, Any]:
        token = _bearer_token(request)
        try:
            job = report_upload_progress(
                repo(), token=token, job_id=job_id, uploaded=payload.uploaded
            )
        except AgentTransportError as exc:
            _raise_transport(exc)
        return {"job": _job_dict(job)}

    @router.post("/api/agent/jobs/{job_id}/output")
    def append_job_output_route(
        job_id: str, request: Request, payload: OpsAgentJobOutputRequest
    ) -> dict[str, Any]:
        token = _bearer_token(request)
        try:
            record = append_job_output(
                repo(), token=token, job_id=job_id, chunk=payload.chunk
            )
        except AgentTransportError as exc:
            _raise_transport(exc)
        partial = getattr(record, "partial_stdout", None) or ""
        return {
            "accepted": len(payload.chunk),
            "total_chars": len(partial),
            "job_status": record.status,
        }

    @router.post("/api/agent/jobs/{job_id}/result")
    def result(
        job_id: str, request: Request, payload: OpsAgentJobResultRequest
    ) -> dict[str, Any]:
        token = _bearer_token(request)
        try:
            job = submit_result(
                repo(),
                token=token,
                job_id=job_id,
                status=payload.status,
                exit_code=payload.exit_code,
                stdout=payload.stdout,
                stderr=payload.stderr,
                error=payload.error,
                truncated=payload.truncated,
            )
        except AgentTransportError as exc:
            _raise_transport(exc)
        return {"job": _job_dict(job)}

    return router


__all__ = ["build_agent_router", "_endpoint_dict", "_job_dict"]
