"""常驻被控端（Agent 插件）传输层：注册、令牌、任务队列与网关。

设计边界：

- 被控端主动出网轮询，不需要被控端开放 SSH；
- 注册令牌只能使用一次，换取的会话令牌默认 24 小时有效；
- 数据库只保存令牌的 SHA-256 摘要与可公开前缀，不保存明文；
- 任务有超时与输出上限，后端与被控端双重约束；
- 只有显式启用的端点会接管 ``run_remote``，否则继续走原 SSH 链路。
"""

from __future__ import annotations

import hashlib
import secrets
import threading
import uuid
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from ops_agent.ops.scope import project_server_ids

ENROLLMENT_TTL_HOURS = 24
MAX_ENROLLMENT_TTL_HOURS = 168
SESSION_TTL_HOURS = 24
DEFAULT_JOB_TIMEOUT_SECONDS = 15
MAX_JOB_TIMEOUT_SECONDS = 300
DEFAULT_MAX_OUTPUT_CHARS = 20_000
MAX_MAX_OUTPUT_CHARS = 200_000
MAX_COMMAND_CHARS = 16_000
CLAIM_WAIT_SECONDS = 25
AGENT_SESSION_IDLE_SECONDS = 15 * 60
JOB_TIMEOUT_GRACE_SECONDS = 10
TRUNCATION_MARKER = "\n...[输出已截断]"

UPLOAD_JOB_KIND = "file_upload"
MAX_UPLOAD_JOB_TIMEOUT_SECONDS = 3600

JOB_TERMINAL_STATUSES = ("succeeded", "failed", "timeout", "cancelled")


class AgentTransportError(RuntimeError):
    """传输层业务错误（端点停用、任务失败、等待超时等）。"""


class AgentAuthError(AgentTransportError):
    """令牌缺失、无效、过期或端点停用。"""

    def __init__(self, message: str, *, status_code: int = 401) -> None:
        super().__init__(message)
        self.status_code = status_code


class AgentJobError(AgentTransportError):
    """任务状态或归属不合法。"""


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _as_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _issue_token() -> tuple[str, str, str]:
    token = secrets.token_urlsafe(32)
    return token, _hash_token(token), token[:8]


def _require_text(value: Any, label: str, *, max_chars: int = 200) -> str:
    text = str(value or "").strip()
    if not text:
        raise AgentTransportError(f"{label}不能为空")
    if len(text) > max_chars:
        raise AgentTransportError(f"{label}不能超过 {max_chars} 个字符")
    return text


def _truncate(value: str | None, limit: int) -> tuple[str | None, bool]:
    if value is None:
        return None, False
    if len(value) <= limit:
        return value, False
    marker = TRUNCATION_MARKER
    if limit <= len(marker):
        return value[:limit], True
    return value[: limit - len(marker)] + marker, True


def _format_job_output(job: Any, max_output_chars: int) -> str:
    output = ((job.stdout or "") + (job.stderr or "")).strip()
    if not output:
        output = (job.error or "").strip()
    if not output:
        return "(无输出)"
    if len(output) <= max_output_chars:
        return output
    marker = TRUNCATION_MARKER
    return output[: max(0, max_output_chars - len(marker))] + marker


# ---------- 端点管理 ----------


def _find_endpoint_for_alias(repo: Any, alias: str) -> Any | None:
    return repo.find_agent_endpoint_by_alias(alias)


def create_endpoint(
    repo: Any,
    *,
    workspace_id: str,
    name: str,
    server_alias: str,
    enrollment_ttl_hours: int = ENROLLMENT_TTL_HOURS,
) -> tuple[Any, str]:
    """创建端点并返回一次性注册令牌（明文只在这里出现一次）。"""
    if repo.get_workspace(workspace_id) is None:
        raise AgentTransportError("项目不存在")
    alias = _require_text(server_alias, "服务器别名", max_chars=64)
    if alias not in set(project_server_ids(repo, workspace_id)):
        raise AgentTransportError("服务器不在项目范围")
    label = _require_text(name, "端点名称", max_chars=120)
    ttl = max(1, min(int(enrollment_ttl_hours or ENROLLMENT_TTL_HOURS), MAX_ENROLLMENT_TTL_HOURS))
    for existing in repo.list_agent_endpoints(workspace_id=workspace_id):
        if existing.server_alias == alias and existing.status != "disabled":
            raise AgentTransportError(
                f"服务器 {alias} 已有 Agent 端点（{existing.name}），请先停用或删除"
            )
    token, token_hash, prefix = _issue_token()
    now = _now()
    record = repo.create_agent_endpoint(
        workspace_id=workspace_id,
        name=label,
        server_alias=alias,
        status="pending",
        enrollment_hash=token_hash,
        enrollment_prefix=prefix,
        enrollment_expires_at=now + timedelta(hours=ttl),
        capabilities={},
    )
    return record, token


def list_endpoints(repo: Any, *, workspace_id: str | None = None) -> list[Any]:
    if workspace_id and repo.get_workspace(workspace_id) is None:
        raise AgentTransportError("项目不存在")
    return repo.list_agent_endpoints(workspace_id=workspace_id)


def get_endpoint(repo: Any, endpoint_id: str) -> Any:
    record = repo.get_agent_endpoint(endpoint_id)
    if record is None:
        raise AgentTransportError("Agent 端点不存在")
    return record


def update_endpoint(
    repo: Any,
    endpoint_id: str,
    *,
    name: str | None = None,
    enabled: bool | None = None,
) -> Any:
    record = get_endpoint(repo, endpoint_id)
    fields: dict[str, Any] = {}
    if name is not None:
        fields["name"] = _require_text(name, "端点名称", max_chars=120)
    if enabled is not None:
        if enabled:
            token_alive = (
                record.token_hash is not None
                and _as_utc(record.token_expires_at) is not None
                and _as_utc(record.token_expires_at) > _now()
            )
            fields["status"] = "active" if token_alive else "pending"
        else:
            fields["status"] = "disabled"
            _close_active_sessions(repo, endpoint_id)
    updated = repo.update_agent_endpoint(endpoint_id, **fields)
    return updated


def rotate_endpoint(
    repo: Any, endpoint_id: str, *, enrollment_ttl_hours: int = ENROLLMENT_TTL_HOURS
) -> tuple[Any, str]:
    """重新签发注册令牌，并立即作废旧会话令牌。"""
    get_endpoint(repo, endpoint_id)
    _close_active_sessions(repo, endpoint_id)
    ttl = max(1, min(int(enrollment_ttl_hours or ENROLLMENT_TTL_HOURS), MAX_ENROLLMENT_TTL_HOURS))
    token, token_hash, prefix = _issue_token()
    updated = repo.update_agent_endpoint(
        endpoint_id,
        status="pending",
        token_hash=None,
        token_prefix=None,
        token_expires_at=None,
        enrollment_hash=token_hash,
        enrollment_prefix=prefix,
        enrollment_expires_at=_now() + timedelta(hours=ttl),
        enrolled_at=None,
    )
    return updated, token


def delete_endpoint(repo: Any, endpoint_id: str) -> bool:
    _close_active_sessions(repo, endpoint_id)
    deleted = repo.delete_agent_endpoint(endpoint_id)
    return deleted


# ---------- 被控端认证 ----------


def enroll(
    repo: Any,
    *,
    token: str,
    hostname: str | None = None,
    agent_version: str | None = None,
    capabilities: dict[str, Any] | None = None,
) -> tuple[Any, str]:
    raw = _require_text(token, "注册令牌", max_chars=200)
    record = repo.get_agent_endpoint_by_enrollment(_hash_token(raw))
    if record is None:
        raise AgentAuthError("注册令牌无效或已被使用")
    if record.status == "disabled":
        raise AgentAuthError("Agent 端点已停用", status_code=403)
    expires = _as_utc(record.enrollment_expires_at)
    if expires is not None and expires <= _now():
        raise AgentAuthError("注册令牌已过期，请重新签发", status_code=403)
    session_token, token_hash, prefix = _issue_token()
    now = _now()
    updated = repo.update_agent_endpoint(
        record.id,
        status="active",
        token_hash=token_hash,
        token_prefix=prefix,
        token_expires_at=now + timedelta(hours=SESSION_TTL_HOURS),
        # 注册令牌一次性使用：换到会话令牌后立即清除。
        enrollment_hash=None,
        enrollment_prefix=None,
        enrollment_expires_at=None,
        enrolled_at=now,
        last_seen_at=now,
        hostname=(hostname or record.hostname),
        agent_version=(agent_version or record.agent_version),
        capabilities=dict(capabilities or {}),
    )
    return updated, session_token


def authenticate(repo: Any, token: str | None) -> Any:
    raw = str(token or "").strip()
    if not raw:
        raise AgentAuthError("缺少 Agent 会话令牌")
    record = repo.get_agent_endpoint_by_token(_hash_token(raw))
    if record is None:
        raise AgentAuthError("Agent 会话令牌无效")
    if record.status == "disabled":
        raise AgentAuthError("Agent 端点已停用", status_code=403)
    if record.status != "active":
        raise AgentAuthError("Agent 端点尚未完成注册", status_code=403)
    expires = _as_utc(record.token_expires_at)
    if expires is None or expires <= _now():
        raise AgentAuthError("Agent 会话令牌已过期，请重新注册", status_code=403)
    return record


def refresh_session(repo: Any, *, token: str | None) -> tuple[Any, str]:
    """用当前有效会话令牌换发新令牌，旧令牌立即失效。"""
    record = authenticate(repo, token)
    new_token, token_hash, prefix = _issue_token()
    now = _now()
    updated = repo.update_agent_endpoint(
        record.id,
        token_hash=token_hash,
        token_prefix=prefix,
        token_expires_at=now + timedelta(hours=SESSION_TTL_HOURS),
        last_seen_at=now,
    )
    return updated, new_token


def heartbeat(
    repo: Any,
    *,
    token: str | None,
    hostname: str | None = None,
    agent_version: str | None = None,
    capabilities: dict[str, Any] | None = None,
) -> Any:
    record = authenticate(repo, token)
    fields: dict[str, Any] = {"last_seen_at": _now()}
    if hostname:
        fields["hostname"] = hostname[:255]
    if agent_version:
        fields["agent_version"] = agent_version[:64]
    if capabilities is not None:
        fields["capabilities"] = dict(capabilities)
    return repo.update_agent_endpoint(record.id, **fields)


# ---------- 任务队列 ----------


def enqueue_job(
    repo: Any,
    *,
    endpoint_id: str,
    command: str,
    kind: str = "command",
    session_key: str | None = None,
    timeout_seconds: int = DEFAULT_JOB_TIMEOUT_SECONDS,
    max_output_chars: int = DEFAULT_MAX_OUTPUT_CHARS,
) -> Any:
    record = get_endpoint(repo, endpoint_id)
    if record.status != "active":
        raise AgentTransportError("Agent 端点未启用，不能下发任务")
    if kind not in {"command", "session_open", "session_exec", "session_close"}:
        raise AgentTransportError(f"不支持的 Agent 任务类型：{kind}")
    if kind in {"command", "session_exec"}:
        text = _require_text(command, "命令", max_chars=MAX_COMMAND_CHARS)
    else:
        text = ""
    timeout = max(1, min(int(timeout_seconds or DEFAULT_JOB_TIMEOUT_SECONDS), MAX_JOB_TIMEOUT_SECONDS))
    limit = max(1, min(int(max_output_chars or DEFAULT_MAX_OUTPUT_CHARS), MAX_MAX_OUTPUT_CHARS))
    now = _now()
    return repo.create_agent_job(
        endpoint_id=record.id,
        workspace_id=record.workspace_id,
        server_alias=record.server_alias,
        kind=kind,
        session_key=session_key,
        command=text,
        timeout_seconds=timeout,
        max_output_chars=limit,
        status="queued",
        expires_at=now + timedelta(seconds=timeout + JOB_TIMEOUT_GRACE_SECONDS),
    )


def enqueue_upload_job(
    repo: Any,
    *,
    endpoint_id: str,
    local_path: str | Path,
    remote_path: str,
    temp_path: str,
    total_bytes: int,
    sha256: str,
    resume: bool,
    mode: int = 0o644,
    timeout_seconds: int = 600,
) -> Any:
    """下发文件上传任务；文件内容由被控端从受令牌保护的数据接口读取。"""
    record = get_endpoint(repo, endpoint_id)
    if record.status != "active":
        raise AgentTransportError("Agent 端点未启用，不能下发上传任务")
    capabilities = getattr(record, "capabilities", None)
    if not isinstance(capabilities, dict) or not capabilities.get("file_upload"):
        raise AgentTransportError(
            "Agent 端点客户端版本过旧，不支持文件上传；请升级被控端"
        )
    total = int(total_bytes)
    if total < 0:
        raise AgentTransportError("上传大小不合法")
    digest = str(sha256 or "").strip().lower()
    if len(digest) != 64:
        raise AgentTransportError("上传摘要不合法")
    timeout = max(
        30, min(int(timeout_seconds or 600), MAX_UPLOAD_JOB_TIMEOUT_SECONDS)
    )
    now = _now()
    return repo.create_agent_job(
        endpoint_id=record.id,
        workspace_id=record.workspace_id,
        server_alias=record.server_alias,
        kind=UPLOAD_JOB_KIND,
        session_key=None,
        command="",
        timeout_seconds=timeout,
        max_output_chars=1000,
        status="queued",
        payload={
            "local_path": str(local_path),
            "remote_path": str(remote_path),
            "temp_path": str(temp_path),
            "total_bytes": total,
            "sha256": digest,
            "resume": bool(resume),
            "mode": int(mode),
        },
        progress_bytes=0,
        expires_at=now + timedelta(seconds=timeout + JOB_TIMEOUT_GRACE_SECONDS),
    )


def _upload_job(repo: Any, *, token: str | None, job_id: str) -> Any:
    endpoint = authenticate(repo, token)
    job = repo.get_agent_job(job_id)
    if job is None or job.endpoint_id != endpoint.id:
        raise AgentJobError("任务不存在或不属于当前端点")
    if getattr(job, "kind", "command") != UPLOAD_JOB_KIND:
        raise AgentJobError("任务不是文件上传任务")
    return job


def upload_manifest(repo: Any, *, token: str | None, job_id: str) -> dict[str, Any]:
    job = _upload_job(repo, token=token, job_id=job_id)
    payload = dict(getattr(job, "payload", None) or {})
    return {
        "remote_path": payload.get("remote_path"),
        "temp_path": payload.get("temp_path"),
        "total_bytes": int(payload.get("total_bytes") or 0),
        "sha256": payload.get("sha256"),
        "resume": bool(payload.get("resume")),
        "mode": int(payload.get("mode") or 0o644),
    }


def upload_source(
    repo: Any, *, token: str | None, job_id: str, offset: int = 0
) -> tuple[Path, int, int]:
    job = _upload_job(repo, token=token, job_id=job_id)
    payload = dict(getattr(job, "payload", None) or {})
    path = Path(str(payload.get("local_path") or ""))
    total = int(payload.get("total_bytes") or 0)
    if not path.is_file():
        raise AgentTransportError("上传源文件不存在")
    start = max(0, min(int(offset or 0), total))
    return path, total, start


def report_upload_progress(
    repo: Any, *, token: str | None, job_id: str, uploaded: int
) -> Any:
    job = _upload_job(repo, token=token, job_id=job_id)
    total = int((getattr(job, "payload", None) or {}).get("total_bytes") or 0)
    return repo.set_agent_job_progress(
        job_id, max(0, min(int(uploaded or 0), total))
    )


def claim_job(
    repo: Any,
    *,
    token: str | None,
    wait_seconds: int = 0,
) -> Any | None:
    record = authenticate(repo, token)
    deadline = time.monotonic() + max(0, min(int(wait_seconds or 0), CLAIM_WAIT_SECONDS))
    while True:
        repo.expire_agent_jobs(now=_now())
        job = repo.claim_agent_job(record.id, now=_now())
        if job is not None:
            return job
        if time.monotonic() >= deadline:
            return None
        time.sleep(0.5)


def job_status(repo: Any, *, token: str | None, job_id: str) -> Any:
    """被控端查询任务状态，用于执行期间感知取消。"""
    endpoint = authenticate(repo, token)
    job = repo.get_agent_job(job_id)
    if job is None or job.endpoint_id != endpoint.id:
        raise AgentJobError("任务不存在或不属于当前端点")
    return job


def append_job_output(
    repo: Any,
    *,
    token: str | None,
    job_id: str,
    chunk: str,
) -> Any:
    endpoint = authenticate(repo, token)
    job = repo.get_agent_job(job_id)
    if job is None or job.endpoint_id != endpoint.id:
        raise AgentJobError("任务不存在或不属于当前端点")
    if job.status in JOB_TERMINAL_STATUSES:
        return job
    if job.status != "claimed":
        raise AgentJobError(f"任务状态不允许追加输出：{job.status}")
    text = str(chunk or "")
    if len(text) > 20000:
        text = text[-20000:]
    return repo.append_agent_job_output(
        job_id, text, limit=int(job.max_output_chars or DEFAULT_MAX_OUTPUT_CHARS)
    )


def submit_result(
    repo: Any,
    *,
    token: str | None,
    job_id: str,
    status: str,
    exit_code: int | None = None,
    stdout: str | None = None,
    stderr: str | None = None,
    error: str | None = None,
    truncated: bool = False,
) -> Any:
    endpoint = authenticate(repo, token)
    job = repo.get_agent_job(job_id)
    if job is None or job.endpoint_id != endpoint.id:
        raise AgentJobError("任务不存在或不属于当前端点")
    if job.status in JOB_TERMINAL_STATUSES:
        # 幂等：被控端重试上报时返回已有结果，不覆盖。
        return job
    if job.status != "claimed":
        raise AgentJobError(f"任务状态不允许上报结果：{job.status}")
    normalized = str(status or "").strip().lower()
    if normalized not in JOB_TERMINAL_STATUSES:
        raise AgentJobError("结果状态必须是 succeeded、failed 或 timeout")
    if normalized == "succeeded" and exit_code is not None and exit_code != 0:
        normalized = "failed"
    limit = max(1, int(job.max_output_chars or DEFAULT_MAX_OUTPUT_CHARS))
    safe_stdout, cut_stdout = _truncate(stdout, limit)
    safe_stderr, cut_stderr = _truncate(stderr, limit)
    safe_error, cut_error = _truncate(error, limit)
    if normalized == "timeout" and not safe_error:
        safe_error = "被控端执行超时"
    return repo.finish_agent_job(
        job_id,
        status=normalized,
        exit_code=exit_code,
        stdout=safe_stdout,
        stderr=safe_stderr,
        error=safe_error,
        truncated=bool(truncated or cut_stdout or cut_stderr or cut_error),
    )


def list_jobs(
    repo: Any,
    *,
    endpoint_id: str | None = None,
    status: str | None = None,
    limit: int = 100,
) -> list[Any]:
    return repo.list_agent_jobs(endpoint_id=endpoint_id, status=status, limit=limit)


# ---------- run_remote 网关 ----------


class _Gateway:
    """保存当前进程使用的仓储；每次调用直接查库，避免多进程缓存不一致。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._repo: Any | None = None

    def configure(self, repo: Any | None) -> None:
        with self._lock:
            self._repo = repo

    def repo(self) -> Any | None:
        with self._lock:
            return self._repo


_gateway = _Gateway()


def configure_agent_gateway(repo: Any | None) -> None:
    """在 API / Worker 启动时注入仓储；传 None 可关闭网关。"""
    _gateway.configure(repo)


def _cancel_run_job(repo: Any, job: Any) -> None:
    """取消任务并让被控端尽快停止：会话命令随 shell 一起回收。"""
    try:
        repo.cancel_agent_job(job.id, reason="运行已取消")
    except Exception:  # noqa: BLE001 - 取消失败也要让运行立即结束
        pass
    kind = getattr(job, "kind", "command")
    session_key = getattr(job, "session_key", None)
    if kind == "session_exec" and session_key:
        try:
            repo.close_agent_session(session_key)
        except Exception:  # noqa: BLE001
            pass
    if kind == "session_open" and session_key:
        # 端点可能已经打开 shell；补一条关闭任务，避免被控端残留会话。
        try:
            enqueue_job(
                repo,
                endpoint_id=job.endpoint_id,
                command="",
                kind="session_close",
                session_key=session_key,
                timeout_seconds=3,
                max_output_chars=1000,
            )
        except Exception:  # noqa: BLE001
            pass


def _wait_for_job(
    repo: Any,
    job: Any,
    *,
    timeout: int,
    max_output_chars: int,
    label: str,
    partial_sink: Any = None,
    progress_sink: Any = None,
    run_id: str | None = None,
) -> Any:
    from core.loop import AgentCancelled
    from core.run_context import is_cancelled

    deadline = time.monotonic() + max(1, int(timeout)) + 5
    current = job
    last_partial = 0
    last_progress = -1
    last_cancel_check = 0.0
    while True:
        current = repo.get_agent_job(job.id)
        if current is None:
            raise AgentTransportError("Agent 任务记录丢失")
        if partial_sink is not None:
            partial = getattr(current, "partial_stdout", None) or ""
            if len(partial) > last_partial:
                partial_sink(len(partial), partial[-4000:])
                last_partial = len(partial)
        if progress_sink is not None:
            progress = int(getattr(current, "progress_bytes", 0) or 0)
            if progress > last_progress:
                last_progress = progress
                total = int(
                    (getattr(current, "payload", None) or {}).get("total_bytes")
                    or 0
                )
                progress_sink(progress, total)
        if current.status in JOB_TERMINAL_STATUSES:
            break
        now = time.monotonic()
        if run_id and now - last_cancel_check >= 0.3:
            last_cancel_check = now
            if is_cancelled(run_id, repo):
                _cancel_run_job(repo, current)
                raise AgentCancelled("运行已取消，Agent 命令已终止")
        if now >= deadline:
            repo.finish_agent_job(
                job.id,
                status="timeout",
                error="等待被控端执行结果超时",
            )
            raise AgentTransportError(
                f"Agent 端点「{label}」执行超时（{timeout} 秒）"
            )
        time.sleep(0.1)
    if current.status == "succeeded":
        return current
    if current.status == "cancelled":
        raise AgentCancelled("运行已取消，Agent 命令已终止")
    detail = (current.error or current.stderr or "").strip()
    raise AgentTransportError(
        f"Agent 端点「{label}」执行失败"
        + (f"：{detail}" if detail else f"（{current.status}）")
    )


def _session_supported(endpoint: Any) -> bool:
    capabilities = getattr(endpoint, "capabilities", None)
    return isinstance(capabilities, dict) and bool(
        capabilities.get("shell_session")
    )


def _close_agent_session(repo: Any, session: Any, *, timeout: int = 5) -> None:
    try:
        job = enqueue_job(
            repo,
            endpoint_id=session.endpoint_id,
            command="",
            kind="session_close",
            session_key=session.id,
            timeout_seconds=timeout,
            max_output_chars=1000,
        )
        _wait_for_job(
            repo,
            job,
            timeout=timeout,
            max_output_chars=1000,
            label=session.server_alias,
        )
    except Exception:  # noqa: BLE001 - 关闭失败也要清理本地记录
        pass
    try:
        repo.close_agent_session(session.id)
    except Exception:  # noqa: BLE001
        pass


def _close_active_sessions(repo: Any, endpoint_id: str) -> None:
    try:
        sessions = repo.list_agent_sessions(endpoint_id=endpoint_id, status="active")
    except Exception:  # noqa: BLE001
        return
    for session in sessions:
        _close_agent_session(repo, session, timeout=3)


def _ensure_agent_session(
    repo: Any,
    endpoint: Any,
    *,
    timeout: int,
    run_id: str | None = None,
) -> Any | None:
    record = repo.get_agent_session_by_endpoint(endpoint.id)
    now = _now()
    if record is not None and record.status == "active":
        last_used = _as_utc(record.last_used_at)
        if last_used is not None and (
            now - last_used
        ).total_seconds() <= AGENT_SESSION_IDLE_SECONDS:
            return record
        _close_agent_session(repo, record)
    session_key = uuid.uuid4().hex
    try:
        job = enqueue_job(
            repo,
            endpoint_id=endpoint.id,
            command="",
            kind="session_open",
            session_key=session_key,
            timeout_seconds=min(max(5, int(timeout)), 15),
            max_output_chars=1000,
        )
        _wait_for_job(
            repo,
            job,
            timeout=min(max(5, int(timeout)), 15),
            max_output_chars=1000,
            label=endpoint.name,
            run_id=run_id,
        )
    except AgentTransportError:
        return None
    return repo.upsert_agent_session(
        id=session_key,
        endpoint_id=endpoint.id,
        workspace_id=endpoint.workspace_id,
        server_alias=endpoint.server_alias,
        status="active",
        last_used_at=now,
    )


def _session_lost(exc: AgentTransportError) -> bool:
    text = str(exc).lower()
    return any(
        marker in text
        for marker in (
            "会话不存在或已关闭",
            "session missing",
            "session closed",
        )
    )


def try_upload_to_agent(
    alias: str,
    local_path: str | Path,
    remote_path: str,
    temp_path: str,
    *,
    total_bytes: int,
    sha256: str,
    resume: bool,
    timeout: int = 600,
    on_progress: Any = None,
) -> bool:
    """Agent 端点接管时通过被控端上传文件；未接管返回 False。"""
    repo = _gateway.repo()
    if repo is None:
        return False
    try:
        endpoint = _find_endpoint_for_alias(repo, alias)
    except Exception:  # noqa: BLE001 - 查询失败按未接管处理
        return False
    if endpoint is None:
        return False
    if endpoint.status == "disabled":
        raise AgentTransportError(f"Agent 端点「{endpoint.name}」已停用")
    if endpoint.status != "active":
        return False
    expires = _as_utc(endpoint.token_expires_at)
    if expires is None or expires <= _now():
        raise AgentTransportError(
            f"Agent 端点「{endpoint.name}」会话已过期，请重新注册或重签令牌"
        )
    job = enqueue_upload_job(
        repo,
        endpoint_id=endpoint.id,
        local_path=local_path,
        remote_path=remote_path,
        temp_path=temp_path,
        total_bytes=total_bytes,
        sha256=sha256,
        resume=resume,
        timeout_seconds=timeout,
    )

    def sink(uploaded: int, total: int) -> None:
        if on_progress is None:
            return
        try:
            on_progress(uploaded, total)
        except Exception:  # noqa: BLE001 - 进度回调失败不影响上传
            pass

    from core.run_context import CURRENT_RUN_ID

    _wait_for_job(
        repo,
        job,
        timeout=int(job.timeout_seconds or timeout),
        max_output_chars=1000,
        label=endpoint.name,
        progress_sink=sink,
        run_id=CURRENT_RUN_ID.get(),
    )
    return True


def try_run_remote(
    alias: str,
    command: str,
    *,
    timeout: int = DEFAULT_JOB_TIMEOUT_SECONDS,
    max_output_chars: int = DEFAULT_MAX_OUTPUT_CHARS,
    poll_interval: float = 0.1,
) -> str | None:
    """若别名由已启用的 Agent 端点接管则执行并返回输出，否则返回 None。

    端点声明 ``shell_session`` 时优先复用持久 shell；会话打开失败或旧端点
    没有该能力时退回一次性命令任务。
    """
    repo = _gateway.repo()
    if repo is None:
        return None
    try:
        endpoint = _find_endpoint_for_alias(repo, alias)
    except Exception:  # noqa: BLE001 - 网关查询失败时回退既有 SSH 链路
        return None
    if endpoint is None:
        return None
    if endpoint.status == "disabled":
        raise AgentTransportError(f"Agent 端点「{endpoint.name}」已停用")
    if endpoint.status != "active":
        return None
    expires = _as_utc(endpoint.token_expires_at)
    if expires is None or expires <= _now():
        raise AgentTransportError(
            f"Agent 端点「{endpoint.name}」会话已过期，请重新注册或重签令牌"
        )

    from core.run_context import CURRENT_RUN_ID
    from core.tool_stream import emit_tool_output

    run_id = CURRENT_RUN_ID.get()
    if _session_supported(endpoint):
        session = _ensure_agent_session(
            repo, endpoint, timeout=timeout, run_id=run_id
        )
        if session is not None:
            try:
                job = enqueue_job(
                    repo,
                    endpoint_id=endpoint.id,
                    command=command,
                    kind="session_exec",
                    session_key=session.id,
                    timeout_seconds=timeout,
                    max_output_chars=max_output_chars,
                )
                current = _wait_for_job(
                    repo,
                    job,
                    timeout=timeout,
                    max_output_chars=max_output_chars,
                    label=endpoint.name,
                    partial_sink=emit_tool_output,
                    run_id=run_id,
                )
                repo.touch_agent_session(session.id)
                return _format_job_output(current, max_output_chars)
            except AgentTransportError as exc:
                if not _session_lost(exc):
                    raise
                _close_agent_session(repo, session)
                retry = _ensure_agent_session(
                    repo, endpoint, timeout=timeout, run_id=run_id
                )
                if retry is not None:
                    job = enqueue_job(
                        repo,
                        endpoint_id=endpoint.id,
                        command=command,
                        kind="session_exec",
                        session_key=retry.id,
                        timeout_seconds=timeout,
                        max_output_chars=max_output_chars,
                    )
                    current = _wait_for_job(
                        repo,
                        job,
                        timeout=timeout,
                        max_output_chars=max_output_chars,
                        label=endpoint.name,
                        partial_sink=emit_tool_output,
                        run_id=run_id,
                    )
                    repo.touch_agent_session(retry.id)
                    return _format_job_output(current, max_output_chars)

    job = enqueue_job(
        repo,
        endpoint_id=endpoint.id,
        command=command,
        timeout_seconds=timeout,
        max_output_chars=max_output_chars,
    )
    current = _wait_for_job(
        repo,
        job,
        timeout=timeout,
        max_output_chars=max_output_chars,
        label=endpoint.name,
        partial_sink=emit_tool_output,
        run_id=run_id,
    )
    return _format_job_output(current, max_output_chars)


__all__ = [
    "AgentAuthError",
    "AgentJobError",
    "AgentTransportError",
    "JOB_TERMINAL_STATUSES",
    "authenticate",
    "claim_job",
    "configure_agent_gateway",
    "create_endpoint",
    "delete_endpoint",
    "enqueue_job",
    "enqueue_upload_job",
    "enroll",
    "get_endpoint",
    "heartbeat",
    "job_status",
    "list_endpoints",
    "list_jobs",
    "rotate_endpoint",
    "submit_result",
    "try_run_remote",
    "try_upload_to_agent",
    "update_endpoint",
    "upload_manifest",
    "upload_source",
    "report_upload_progress",
]


def agent_owns_alias(alias: str) -> bool:
    """别名是否由常驻 Agent 端点接管（含已停用：此时不应绕过它走 SSH）。"""
    repo = _gateway.repo()
    if repo is None:
        return False
    try:
        endpoint = _find_endpoint_for_alias(repo, alias)
    except Exception:  # noqa: BLE001 - 查询失败按未接管处理
        return False
    return endpoint is not None and endpoint.status in ("active", "disabled")
