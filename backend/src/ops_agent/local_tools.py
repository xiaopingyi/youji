"""本机文件读取/写入与上传工具。"""

from __future__ import annotations

import hashlib
import os
import posixpath
import secrets as secrets_module
import tempfile
import time
from pathlib import Path
from typing import Any

from core.run_context import CURRENT_RUN_ID, is_cancelled
from core.tool_stream import emit_tool_progress
from core.tools.types import Tool

from ops_agent.local_access import LocalAccess, LocalAccessError
from ops_agent.local_grants import extra_roots
from ops_agent.servers import find_target
from ops_agent.ssh_chain import close_sftp, friendly_error, open_sftp_chain

UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024
UPLOAD_PROGRESS_INTERVAL = 0.4

LOCAL_LIST_TOOL = "local_list"
LOCAL_READ_TOOL = "local_read"
LOCAL_WRITE_TOOL = "local_write"
UPLOAD_TO_SERVER_TOOL = "upload_to_server"


def _local_boundary(capability: str):
    """越界路径交给策略层询问；敏感目录、只读等硬拒绝仍由工具自己报错。"""

    def check(arguments: dict[str, Any], settings: Any):
        if settings is None:
            return None
        raw = arguments.get("local_path") or arguments.get("path")
        if not raw:
            return None
        try:
            decision = _access(settings).resolve(str(raw), capability)
        except LocalAccessError as exc:
            text = str(exc)
            if "不在已授权的本地目录内" in text:
                return (
                    "local_scope_required",
                    f"目录未授权，允许后本任务可访问：{raw}",
                )
            if "未授权 " in text and " 操作" in text:
                return (
                    "local_capability_required",
                    f"目录未授权 {capability}，允许后本任务可用：{raw}",
                )
            return None
        if decision.ask:
            return ("local_rule_ask", f"路径规则要求确认：{decision.path}")
        return None

    return check


def _access(settings: Any) -> LocalAccess:
    return LocalAccess(
        settings,
        extra_roots=extra_roots(CURRENT_RUN_ID.get()),
    )


def _audit(
    repo: Any,
    action: str,
    *,
    path: str,
    ok: bool,
    detail: str = "",
    capability: str = "",
) -> None:
    if repo is None or not hasattr(repo, "record_audit"):
        return
    try:
        repo.record_audit(
            category="local_access",
            action=action,
            outcome="succeeded" if ok else "failed",
            severity="info" if ok else "warning",
            summary=f"{'允许' if ok else '拒绝'}本机 {capability or action}：{path}",
            resource_type="local_path",
            resource_id=path,
            source="tool",
            metadata={"path": path, "capability": capability, "detail": detail[:300]},
        )
    except Exception:  # noqa: BLE001 - 审计失败不影响工具结果
        pass


CAPABILITY_CACHE_KEY = "upload_capabilities"


def upload_job_id(host: str, local_path: str | Path, remote_path: str) -> str:
    key = f"{host}|{Path(local_path).expanduser().resolve(strict=False)}|{remote_path}"
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:32]


def _probe_capabilities(
    repo: Any,
    host: str,
    sftp: Any,
    temp_path: str,
) -> dict[str, Any]:
    cached: dict[str, Any] = {}
    if repo is not None and hasattr(repo, "get_app_state"):
        try:
            value = repo.get_app_state(CAPABILITY_CACHE_KEY, {})
            if isinstance(value, dict):
                cached = value
        except Exception:
            cached = {}
    existing = cached.get(host)
    if isinstance(existing, dict) and "random_write" in existing:
        checked_at = int(existing.get("checked_at") or 0)
        if time.time() - checked_at < 7 * 24 * 60 * 60:
            return existing

    capabilities = {
        "random_write": False,
        "append": False,
        "posix_rename": False,
        "checked_at": int(time.time()),
    }
    probe = f"{temp_path}.probe-{secrets_module.token_hex(3)}"
    renamed = f"{probe}.renamed"
    try:
        handle = sftp.open(probe, "wb")
        handle.write(b"0123456789")
        handle.close()
        try:
            handle = sftp.open(probe, "r+b")
            handle.seek(4)
            handle.write(b"XY")
            handle.close()
            capabilities["random_write"] = True
        except OSError:
            pass
        try:
            handle = sftp.open(probe, "ab")
            handle.write(b"Z")
            handle.close()
            capabilities["append"] = True
        except OSError:
            pass
        try:
            sftp.posix_rename(probe, renamed)
            capabilities["posix_rename"] = True
            try:
                sftp.remove(renamed)
            except OSError:
                pass
        except OSError:
            pass
    except OSError:
        pass
    finally:
        try:
            sftp.remove(probe)
        except OSError:
            pass
        try:
            sftp.remove(renamed)
        except OSError:
            pass

    if repo is not None and hasattr(repo, "set_app_state"):
        try:
            cached[host] = capabilities
            repo.set_app_state(CAPABILITY_CACHE_KEY, cached)
        except Exception:
            pass
    return capabilities


def _upload_progress(
    host: str,
    local_path: Path,
    remote_path: str,
    uploaded: int,
    total: int,
    started_at: float,
    phase: str,
    *,
    resumed_from: int = 0,
    job_id: str = "",
    capabilities: dict[str, Any] | None = None,
) -> None:
    elapsed = max(time.monotonic() - started_at, 0.001)
    percent = 100 if total <= 0 else min(100, int(uploaded * 100 / total))
    speed = int(uploaded / elapsed) if phase == "uploading" else 0
    emit_tool_progress(
        {
            "tool": UPLOAD_TO_SERVER_TOOL,
            "host": host,
            "local_path": str(local_path),
            "remote_path": remote_path,
            "phase": phase,
            "uploaded": uploaded,
            "total": total,
            "percent": percent,
            "speed_bps": speed,
            "resumed_from": resumed_from,
            "job_id": job_id,
            **({"capabilities": capabilities} if capabilities else {}),
        }
    )


def _chunked_put(
    sftp: Any,
    *,
    host: str,
    local_path: Path,
    remote_path: str,
    total: int,
    start_offset: int = 0,
    append_mode: bool = False,
    job_id: str = "",
    repo: Any = None,
    run_id: str | None = None,
) -> None:
    started_at = time.monotonic()
    last_emit = 0.0
    uploaded = start_offset
    _upload_progress(
        host,
        local_path,
        remote_path,
        uploaded,
        total,
        started_at,
        "uploading",
        resumed_from=start_offset,
        job_id=job_id,
    )
    if start_offset <= 0:
        mode = "wb"
    elif append_mode:
        mode = "ab"
    else:
        mode = "r+b"
    handle = sftp.open(remote_path, mode)
    try:
        if mode == "r+b" and start_offset > 0:
            handle.seek(start_offset)
        with local_path.open("rb") as source:
            if start_offset > 0:
                source.seek(start_offset)
            while True:
                if run_id and is_cancelled(run_id, repo):
                    raise LocalAccessError("上传已取消，可重新调用以续传")
                chunk = source.read(UPLOAD_CHUNK_BYTES)
                if not chunk:
                    break
                handle.write(chunk)
                uploaded += len(chunk)
                if repo is not None and job_id:
                    try:
                        repo.update_upload_job(
                            job_id,
                            offset_bytes=uploaded,
                            status="uploading",
                        )
                    except Exception:
                        pass
                now = time.monotonic()
                if (
                    now - last_emit >= UPLOAD_PROGRESS_INTERVAL
                    or uploaded >= total
                ):
                    last_emit = now
                    _upload_progress(
                        host,
                        local_path,
                        remote_path,
                        uploaded,
                        total,
                        started_at,
                        "uploading",
                        resumed_from=start_offset,
                        job_id=job_id,
                    )
        handle.flush()
    finally:
        handle.close()


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _remote_path(value: str, roots: tuple[str, ...]) -> str:
    raw = str(value or "").strip()
    if not raw.startswith("/"):
        raise LocalAccessError("远端路径必须是绝对路径")
    if ".." in Path(raw).parts:
        raise LocalAccessError("远端路径不合法")
    normalized = posixpath.normpath(raw)
    if normalized == "/":
        raise LocalAccessError("远端路径不合法")
    for root in roots or ():
        base = posixpath.normpath(str(root))
        if normalized == base or normalized.startswith(base.rstrip("/") + "/"):
            return normalized
    raise LocalAccessError("远端路径不在允许写入的目录内")


def _local_list(arguments: dict[str, Any], settings: Any, repo: Any) -> str:
    access = _access(settings)
    path = str(arguments.get("path") or "")
    try:
        decision = access.resolve(path, "read", must_exist=True)
    except LocalAccessError as exc:
        _audit(repo, "local.list", path=path, ok=False, detail=str(exc), capability="read")
        raise
    if not decision.path.is_dir():
        raise LocalAccessError("path 必须是文件夹")
    limit = max(1, min(int(arguments.get("limit") or 100), 300))
    lines: list[str] = []
    for index, child in enumerate(decision.path.iterdir()):
        if index >= limit:
            lines.append(f"... 仅显示前 {limit} 项")
            break
        try:
            stat = child.stat()
            kind = "dir" if child.is_dir() else "file"
            size = "" if kind == "dir" else f" {stat.st_size}B"
        except OSError:
            kind, size = "unknown", ""
        lines.append(f"{kind}\t{child.name}{size}")
    _audit(repo, "local.list", path=str(decision.path), ok=True, capability="read")
    return "\n".join(lines) or "（空目录）"


def _local_read(arguments: dict[str, Any], settings: Any, repo: Any) -> str:
    access = _access(settings)
    path = str(arguments.get("path") or "")
    try:
        decision = access.resolve(path, "read", must_exist=True)
    except LocalAccessError as exc:
        _audit(repo, "local.read", path=path, ok=False, detail=str(exc), capability="read")
        raise
    if not decision.path.is_file():
        raise LocalAccessError("path 必须是文件")
    limit = max(
        1,
        min(
            int(arguments.get("max_bytes") or settings.local_read_max_bytes),
            int(settings.local_read_max_bytes),
        ),
    )
    size = decision.path.stat().st_size
    if size > limit:
        raise LocalAccessError(
            f"文件过大（{size} 字节），超过读取上限 {limit} 字节"
        )
    data = decision.path.read_bytes()
    if b"\x00" in data[:4096]:
        raise LocalAccessError("检测到二进制文件，请使用上传工具传输")
    text = data.decode("utf-8", errors="replace")
    _audit(
        repo,
        "local.read",
        path=str(decision.path),
        ok=True,
        capability="read",
        detail=f"{len(data)} bytes",
    )
    return f"# {decision.path}（{len(data)} 字节）\n{text}"


def _local_write(arguments: dict[str, Any], settings: Any, repo: Any) -> str:
    access = _access(settings)
    raw_path = str(arguments.get("path") or "")
    content = str(arguments.get("content") or "")
    data = content.encode("utf-8")
    limit = int(settings.local_write_max_bytes)
    if len(data) > limit:
        _audit(
            repo,
            "local.write",
            path=raw_path,
            ok=False,
            detail="内容超过上限",
            capability="write",
        )
        raise LocalAccessError(
            f"写入内容 {len(data)} 字节，超过上限 {limit} 字节"
        )
    try:
        decision = access.resolve(raw_path, "write")
    except LocalAccessError as exc:
        _audit(
            repo,
            "local.write",
            path=raw_path,
            ok=False,
            detail=str(exc),
            capability="write",
        )
        raise
    target = decision.path
    if target.exists() and target.is_dir():
        raise LocalAccessError("目标是文件夹，不能写入")
    if target.is_symlink():
        raise LocalAccessError("拒绝写入符号链接")
    parent = target.parent
    if not parent.exists():
        if bool(arguments.get("create_dirs", True)):
            parent.mkdir(parents=True, exist_ok=True)
        else:
            raise LocalAccessError("父目录不存在")
    # 创建目录后重新校验，防止通过父级符号链接逃逸
    access.resolve(str(target), "write")
    mode = str(arguments.get("mode") or "overwrite")
    if mode not in {"overwrite", "append"}:
        raise LocalAccessError("mode 只能是 overwrite 或 append")
    if mode == "append":
        with target.open("a", encoding="utf-8") as handle:
            handle.write(content)
    else:
        existing_mode = target.stat().st_mode if target.exists() else None
        fd, temporary = tempfile.mkstemp(prefix=".local-", dir=str(parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(content)
            if existing_mode is not None:
                os.chmod(temporary, existing_mode)
            os.replace(temporary, target)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
    _audit(
        repo,
        "local.write",
        path=str(target),
        ok=True,
        capability="write",
        detail=f"{len(data)} bytes {mode}",
    )
    return f"已写入 {target}（{len(data)} 字节，{mode}）"


def _upload_via_agent(
    *,
    repo: Any,
    host: str,
    local_path: Path,
    remote_path: str,
    temporary: str,
    size: int,
    digest: str,
    mtime_ns: int,
    job_id: str,
    resume: bool,
    timeout: int,
) -> str:
    """Agent-only 主机：文件内容走受令牌保护的数据接口，由被控端落盘。"""
    from core.loop import AgentCancelled

    from ops_agent.ops.agent_transport import try_upload_to_agent

    if repo is not None and hasattr(repo, "upsert_upload_job"):
        try:
            repo.upsert_upload_job(
                id=job_id,
                host=host,
                local_path=str(local_path),
                remote_path=remote_path,
                temp_path=temporary,
                total_bytes=size,
                mtime_ns=mtime_ns,
                sha256=digest,
                offset_bytes=0,
                status="uploading",
                error=None,
            )
        except Exception:
            pass
    started_at = time.monotonic()
    resumed = {"from": 0}
    upload_timeout = max(
        int(timeout), min(3600, 120 + size // (1024 * 1024))
    )

    def progress(uploaded: int, total: int) -> None:
        if uploaded > 0 and not resumed["from"]:
            resumed["from"] = uploaded
        _upload_progress(
            host,
            local_path,
            remote_path,
            max(0, int(uploaded)),
            int(total or size),
            started_at,
            "uploading",
            resumed_from=resumed["from"],
            job_id=job_id,
        )

    _upload_progress(
        host,
        local_path,
        remote_path,
        0,
        size,
        started_at,
        "uploading",
        resumed_from=0,
        job_id=job_id,
    )
    try:
        handled = try_upload_to_agent(
            host,
            local_path,
            remote_path,
            temporary,
            total_bytes=size,
            sha256=digest,
            resume=resume,
            timeout=upload_timeout,
            on_progress=progress,
        )
    except AgentCancelled:
        if repo is not None and hasattr(repo, "update_upload_job"):
            try:
                repo.update_upload_job(
                    job_id, status="failed", error="上传已取消"
                )
            except Exception:
                pass
        raise
    except Exception as exc:  # noqa: BLE001 - 统一转为可读错误
        if isinstance(exc, LocalAccessError):
            raise
        if repo is not None and hasattr(repo, "update_upload_job"):
            try:
                repo.update_upload_job(
                    job_id, status="failed", error=str(exc)[:500]
                )
            except Exception:
                pass
        _audit(
            repo,
            "local.upload",
            path=str(local_path),
            ok=False,
            detail=str(exc),
            capability="upload",
        )
        raise LocalAccessError(f"上传失败：{friendly_error(exc)}") from exc

    if not handled:
        return ""

    if repo is not None and hasattr(repo, "delete_upload_job"):
        try:
            repo.delete_upload_job(job_id)
        except Exception:
            pass
    _upload_progress(
        host,
        local_path,
        remote_path,
        size,
        size,
        time.monotonic(),
        "done",
        resumed_from=resumed["from"],
        job_id=job_id,
    )
    _audit(
        repo,
        "local.upload",
        path=str(local_path),
        ok=True,
        capability="upload",
        detail=f"{host}:{remote_path} {size} bytes via agent",
    )
    return (
        f"已通过 Agent 通道上传到 {host}:{remote_path}"
        f"（{size} 字节，sha256 {digest[:12]}…）"
    )


def _upload_to_server(arguments: dict[str, Any], settings: Any, repo: Any) -> str:
    host = str(arguments.get("host") or "").strip()
    if host not in (getattr(settings, "target_hosts", ()) or ()):
        raise LocalAccessError(f"服务器 {host} 不在授权列表")
    local_raw = str(arguments.get("local_path") or "")
    access = _access(settings)
    try:
        decision = access.resolve(local_raw, "upload", must_exist=True)
    except LocalAccessError as exc:
        _audit(
            repo,
            "local.upload",
            path=local_raw,
            ok=False,
            detail=str(exc),
            capability="upload",
        )
        raise
    local_path = decision.path
    if not local_path.is_file():
        raise LocalAccessError("local_path 必须是文件")
    stat = local_path.stat()
    size = stat.st_size
    mtime_ns = int(stat.st_mtime_ns)
    limit = int(settings.local_upload_max_bytes)
    if size > limit:
        raise LocalAccessError(
            f"文件 {size} 字节，超过上传上限 {limit} 字节"
        )
    remote_path = _remote_path(
        str(arguments.get("remote_path") or ""),
        tuple(getattr(settings, "command_allowed_roots", ()) or ()),
    )
    target = find_target(settings, host)
    job_id = upload_job_id(host, local_path, remote_path)
    existing = (
        repo.get_upload_job(job_id)
        if repo is not None and hasattr(repo, "get_upload_job")
        else None
    )
    digest = _sha256(local_path)
    temporary = (
        existing.temp_path
        if existing is not None and existing.remote_path == remote_path
        else f"{remote_path}.upload-{job_id[:8]}"
    )
    timeout = max(5, min(int(arguments.get("timeout_seconds") or 30), 300))
    matched = bool(
        existing is not None
        and existing.sha256 == digest
        and existing.total_bytes == size
        and int(existing.mtime_ns) == mtime_ns
        and existing.remote_path == remote_path
    )
    from ops_agent.ops.agent_transport import agent_owns_alias

    if agent_owns_alias(host):
        agent_upload = _upload_via_agent(
            repo=repo,
            host=host,
            local_path=local_path,
            remote_path=remote_path,
            temporary=temporary,
            size=size,
            digest=digest,
            mtime_ns=mtime_ns,
            job_id=job_id,
            resume=matched,
            timeout=timeout,
        )
        if agent_upload:
            return agent_upload
    run_id = CURRENT_RUN_ID.get()
    sftp = None
    transports: list[Any] = []
    resumed_from = 0
    capabilities: dict[str, Any] = {}
    try:
        sftp, transports = open_sftp_chain(target, timeout=timeout)
        capabilities = _probe_capabilities(repo, host, sftp, temporary)
        if matched:
            temporary = existing.temp_path
            try:
                remote_size = sftp.stat(temporary).st_size
            except OSError:
                remote_size = 0
            if remote_size > size:
                try:
                    sftp.remove(temporary)
                except OSError:
                    pass
                remote_size = 0
            if remote_size == size:
                resumed_from = size
            elif 0 < remote_size < size and (
                capabilities.get("random_write") or capabilities.get("append")
            ):
                resumed_from = remote_size
            elif remote_size:
                try:
                    sftp.remove(temporary)
                except OSError:
                    pass
        else:
            if existing is not None:
                try:
                    sftp.remove(existing.temp_path)
                except OSError:
                    pass
            temporary = f"{remote_path}.upload-{job_id[:8]}"
            try:
                sftp.remove(temporary)
            except OSError:
                pass

        if repo is not None and hasattr(repo, "upsert_upload_job"):
            repo.upsert_upload_job(
                id=job_id,
                host=host,
                local_path=str(local_path),
                remote_path=remote_path,
                temp_path=temporary,
                total_bytes=size,
                mtime_ns=mtime_ns,
                sha256=digest,
                offset_bytes=resumed_from,
                status="uploading",
                error=None,
            )
        if resumed_from < size:
            append_mode = bool(
                resumed_from > 0
                and not capabilities.get("random_write")
                and capabilities.get("append")
            )
            _chunked_put(
                sftp,
                host=host,
                local_path=local_path,
                remote_path=temporary,
                total=size,
                start_offset=resumed_from,
                append_mode=append_mode,
                job_id=job_id,
                repo=repo,
                run_id=run_id,
            )
        _upload_progress(
            host,
            local_path,
            remote_path,
            size,
            size,
            time.monotonic(),
            "verifying",
            resumed_from=resumed_from,
            job_id=job_id,
        )
        uploaded = sftp.stat(temporary).st_size
        if uploaded != size:
            raise LocalAccessError(
                f"上传后大小不一致：本地 {size}，远端 {uploaded}"
            )
        if capabilities.get("posix_rename"):
            try:
                sftp.posix_rename(temporary, remote_path)
            except OSError:
                capabilities["posix_rename"] = False
        if not capabilities.get("posix_rename"):
            try:
                sftp.remove(remote_path)
            except OSError:
                pass
            sftp.rename(temporary, remote_path)
        try:
            sftp.chmod(remote_path, 0o644)
        except OSError:
            pass
        final_size = sftp.stat(remote_path).st_size
        if final_size != size:
            raise LocalAccessError(
                f"远端文件大小校验失败：期望 {size}，实际 {final_size}"
            )
    except Exception as exc:  # noqa: BLE001 - 统一转为可读错误
        if repo is not None and hasattr(repo, "update_upload_job"):
            try:
                repo.update_upload_job(
                    job_id,
                    status="failed",
                    error=str(exc)[:500],
                )
            except Exception:
                pass
        _audit(
            repo,
            "local.upload",
            path=str(local_path),
            ok=False,
            detail=str(exc),
            capability="upload",
        )
        if isinstance(exc, LocalAccessError):
            raise
        raise LocalAccessError(f"上传失败：{friendly_error(exc)}") from exc
    finally:
        close_sftp(sftp, transports)

    if repo is not None and hasattr(repo, "delete_upload_job"):
        try:
            repo.delete_upload_job(job_id)
        except Exception:
            pass
    _upload_progress(
        host,
        local_path,
        remote_path,
        size,
        size,
        time.monotonic(),
        "done",
        resumed_from=resumed_from,
        job_id=job_id,
        capabilities=capabilities,
    )
    _audit(
        repo,
        "local.upload",
        path=str(local_path),
        ok=True,
        capability="upload",
        detail=f"{host}:{remote_path} {size} bytes",
    )
    capability_labels = []
    if capabilities.get("random_write"):
        capability_labels.append("随机写")
    if capabilities.get("append"):
        capability_labels.append("追加")
    if capabilities.get("posix_rename"):
        capability_labels.append("原子重命名")
    caps_text = "、".join(capability_labels) or "未探测到随机写（续传从 0 开始）"
    resume_text = (
        f"从 {resumed_from} 字节续传"
        if resumed_from
        else "全新上传"
    )
    return (
        f"已上传 {local_path.name} → {host}:{remote_path}\n"
        f"大小：{size} 字节\nsha256：{digest}\n"
        f"方式：{resume_text}\n服务器能力：{caps_text}"
    )


def _write_summary(arguments: dict[str, Any]) -> str:
    return (
        f"写入本机文件 {arguments.get('path')} "
        f"（{len(str(arguments.get('content') or ''))} 字符）"
    )


def _upload_summary(arguments: dict[str, Any]) -> str:
    return (
        f"上传本机文件 {arguments.get('local_path')} → "
        f"{arguments.get('host')}:{arguments.get('remote_path')}"
    )


def build_local_tools(repo: Any = None) -> dict[str, Tool]:
    def run_list(arguments: dict[str, Any], settings: Any) -> str:
        return _local_list(arguments, settings, repo)

    def run_read(arguments: dict[str, Any], settings: Any) -> str:
        return _local_read(arguments, settings, repo)

    def run_write(arguments: dict[str, Any], settings: Any) -> str:
        return _local_write(arguments, settings, repo)

    def run_upload(arguments: dict[str, Any], settings: Any) -> str:
        return _upload_to_server(arguments, settings, repo)

    return {
        LOCAL_LIST_TOOL: Tool(
            name=LOCAL_LIST_TOOL,
            description=(
                "列出已授权本地目录中的文件。路径必须是绝对路径，且位于设置页"
                "“本地资源”授权的读目录内；敏感目录始终不可访问。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "绝对路径"},
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 300,
                        "description": "最多返回条数，默认 100",
                    },
                },
                "required": ["path"],
            },
            runner=run_list,
            boundary_check=_local_boundary("read"),
            domain="local",
            tags=("local", "files", "readonly"),
            content_trust="untrusted",
        ),
        LOCAL_READ_TOOL: Tool(
            name=LOCAL_READ_TOOL,
            description=(
                "读取已授权本地目录中的文本文件，受读取大小上限约束；"
                "二进制文件请使用上传工具。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "绝对路径"},
                    "max_bytes": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "读取上限，默认使用设置值",
                    },
                },
                "required": ["path"],
            },
            runner=run_read,
            boundary_check=_local_boundary("read"),
            domain="local",
            tags=("local", "files", "readonly"),
            content_trust="untrusted",
        ),
        LOCAL_WRITE_TOOL: Tool(
            name=LOCAL_WRITE_TOOL,
            description=(
                "写入已授权本地目录中的文本文件，需要人工审批；"
                "仅支持 overwrite 或 append，敏感目录与符号链接拒绝写入。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "绝对路径"},
                    "content": {"type": "string", "description": "文本内容"},
                    "mode": {
                        "type": "string",
                        "enum": ["overwrite", "append"],
                        "description": "覆盖或追加，默认 overwrite",
                    },
                    "create_dirs": {
                        "type": "boolean",
                        "description": "父目录不存在时是否创建，默认 true",
                    },
                },
                "required": ["path", "content"],
            },
            runner=run_write,
            requires_approval=True,
            boundary_check=_local_boundary("write"),
            approval_summary=_write_summary,
            domain="local",
            tags=("local", "files", "write"),
            read_only=False,
        ),
        UPLOAD_TO_SERVER_TOOL: Tool(
            name=UPLOAD_TO_SERVER_TOOL,
            description=(
                "把已授权本地上传目录中的文件通过 SFTP 上传到服务器；"
                "远端路径必须位于服务器允许写入的根目录内。需要人工审批，"
                "上传后校验大小并返回 sha256。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string", "description": "服务器别名"},
                    "local_path": {"type": "string", "description": "本机绝对路径"},
                    "remote_path": {"type": "string", "description": "远端绝对路径"},
                    "timeout_seconds": {
                        "type": "integer",
                        "minimum": 5,
                        "maximum": 300,
                        "description": "超时秒数，默认 30",
                    },
                },
                "required": ["host", "local_path", "remote_path"],
            },
            runner=run_upload,
            requires_approval=True,
            boundary_check=_local_boundary("upload"),
            approval_summary=_upload_summary,
            destructive=True,
            domain="local",
            tags=("local", "upload", "write"),
            read_only=False,
        ),
    }
