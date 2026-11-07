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
import time
from datetime import datetime, timedelta, timezone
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
JOB_TIMEOUT_GRACE_SECONDS = 10
TRUNCATION_MARKER = "\n...[输出已截断]"

JOB_TERMINAL_STATUSES = ("succeeded", "failed", "timeout")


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
    updated = repo.update_agent_endpoint(endpoint_id, **fields)
    return updated


def rotate_endpoint(
    repo: Any, endpoint_id: str, *, enrollment_ttl_hours: int = ENROLLMENT_TTL_HOURS
) -> tuple[Any, str]:
    """重新签发注册令牌，并立即作废旧会话令牌。"""
    get_endpoint(repo, endpoint_id)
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
    timeout_seconds: int = DEFAULT_JOB_TIMEOUT_SECONDS,
    max_output_chars: int = DEFAULT_MAX_OUTPUT_CHARS,
) -> Any:
    record = get_endpoint(repo, endpoint_id)
    if record.status != "active":
        raise AgentTransportError("Agent 端点未启用，不能下发任务")
    text = _require_text(command, "命令", max_chars=MAX_COMMAND_CHARS)
    timeout = max(1, min(int(timeout_seconds or DEFAULT_JOB_TIMEOUT_SECONDS), MAX_JOB_TIMEOUT_SECONDS))
    limit = max(1, min(int(max_output_chars or DEFAULT_MAX_OUTPUT_CHARS), MAX_MAX_OUTPUT_CHARS))
    now = _now()
    return repo.create_agent_job(
        endpoint_id=record.id,
        workspace_id=record.workspace_id,
        server_alias=record.server_alias,
        command=text,
        timeout_seconds=timeout,
        max_output_chars=limit,
        status="queued",
        expires_at=now + timedelta(seconds=timeout + JOB_TIMEOUT_GRACE_SECONDS),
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


def try_run_remote(
    alias: str,
    command: str,
    *,
    timeout: int = DEFAULT_JOB_TIMEOUT_SECONDS,
    max_output_chars: int = DEFAULT_MAX_OUTPUT_CHARS,
    poll_interval: float = 0.1,
) -> str | None:
    """若别名由已启用的 Agent 端点接管则执行并返回输出，否则返回 None。

    端点存在但停用时抛出 ``AgentTransportError``，避免静默回退到 SSH；
    仍处于待注册状态的端点继续走原 SSH 链路。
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

    job = enqueue_job(
        repo,
        endpoint_id=endpoint.id,
        command=command,
        timeout_seconds=timeout,
        max_output_chars=max_output_chars,
    )
    deadline = time.monotonic() + max(1, int(timeout)) + 5
    current = job
    while True:
        current = repo.get_agent_job(job.id)
        if current is None:
            raise AgentTransportError("Agent 任务记录丢失")
        if current.status in JOB_TERMINAL_STATUSES:
            break
        if time.monotonic() >= deadline:
            repo.finish_agent_job(
                job.id,
                status="timeout",
                error="等待被控端执行结果超时",
            )
            raise AgentTransportError(
                f"Agent 端点「{endpoint.name}」执行超时（{timeout} 秒）"
            )
        time.sleep(poll_interval)

    if current.status == "succeeded":
        return _format_job_output(current, max_output_chars)
    detail = (current.error or current.stderr or "").strip()
    raise AgentTransportError(
        f"Agent 端点「{endpoint.name}」执行失败"
        + (f"：{detail}" if detail else f"（{current.status}）")
    )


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
    "enroll",
    "get_endpoint",
    "heartbeat",
    "list_endpoints",
    "list_jobs",
    "rotate_endpoint",
    "submit_result",
    "try_run_remote",
    "update_endpoint",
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
