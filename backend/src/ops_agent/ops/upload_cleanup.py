"""上传任务清理：过期失败/中断任务与远端临时文件。"""

from __future__ import annotations

import shlex
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from ops_agent.servers import find_target
from ops_agent.ssh_chain import close_sftp, open_sftp_chain

CLEANUP_STATUSES = ("failed", "pending", "uploading")
DEFAULT_RETENTION_DAYS = 7
MAX_JOBS_PER_RUN = 20
CONNECT_TIMEOUT_SECONDS = 15


def _stale(job: Any, cutoff: datetime) -> bool:
    if getattr(job, "status", "") not in CLEANUP_STATUSES:
        return False
    updated = getattr(job, "updated_at", None)
    if updated is None:
        return False
    if updated.tzinfo is None:
        updated = updated.replace(tzinfo=timezone.utc)
    return updated < cutoff


def _temp_path_allowed(job: Any) -> bool:
    """只允许删除上传流程自己生成的临时文件。"""
    remote = str(getattr(job, "remote_path", "") or "")
    temporary = str(getattr(job, "temp_path", "") or "")
    if not remote or not temporary or temporary == remote:
        return False
    return remote.startswith("/") and temporary.startswith(remote + ".upload-")


def _agent_owned(host: str) -> bool:
    from ops_agent.ops.agent_transport import agent_owns_alias

    return agent_owns_alias(host)


def _remove_via_agent(host: str, remote_path: str) -> None:
    from ops_agent.ops.agent_transport import try_run_remote

    try_run_remote(
        host,
        f"rm -f -- {shlex.quote(remote_path)}",
        timeout=10,
        max_output_chars=1000,
    )


def _keep(repo: Any, job: Any, message: str) -> None:
    try:
        repo.update_upload_job(job.id, error=message[:500])
    except Exception:  # noqa: BLE001 - 清理失败不影响维护循环
        pass


def cleanup_stale_upload_jobs(
    repo: Any,
    settings: Any,
    *,
    now: datetime | None = None,
    retention_days: int | None = None,
    limit: int = MAX_JOBS_PER_RUN,
    connector: Callable[[Any], tuple[Any, list[Any]]] | None = None,
) -> dict[str, int]:
    """删除超过保留期的失败/中断任务及其远端临时文件。

    主机不可达或临时文件删不掉时保留记录，下一轮维护继续重试。
    """
    stats = {"scanned": 0, "removed": 0, "kept": 0}
    if repo is None or not hasattr(repo, "list_upload_jobs"):
        return stats
    days = retention_days
    if days is None:
        days = int(
            getattr(settings, "upload_job_retention_days", DEFAULT_RETENTION_DAYS)
            or DEFAULT_RETENTION_DAYS
        )
    cutoff = (now or datetime.now(timezone.utc)) - timedelta(days=max(1, days))
    connect = connector or (
        lambda target: open_sftp_chain(target, timeout=CONNECT_TIMEOUT_SECONDS)
    )
    for job in repo.list_upload_jobs():
        if stats["scanned"] >= max(1, limit):
            break
        if not _stale(job, cutoff):
            continue
        stats["scanned"] += 1
        if not _temp_path_allowed(job):
            _keep(repo, job, "临时文件路径不合法，已跳过清理")
            stats["kept"] += 1
            continue
        if _agent_owned(job.host):
            try:
                _remove_via_agent(job.host, job.temp_path)
                repo.delete_upload_job(job.id)
                stats["removed"] += 1
            except Exception as exc:  # noqa: BLE001 - 单台主机失败不影响其他任务
                _keep(repo, job, f"清理 Agent 临时文件失败：{exc}")
                stats["kept"] += 1
            continue
        target = find_target(settings, job.host)
        if target is None:
            _keep(repo, job, "服务器配置不存在，暂时无法清理远端临时文件")
            stats["kept"] += 1
            continue
        sftp = None
        transports: list[Any] = []
        try:
            sftp, transports = connect(target)
            try:
                sftp.remove(job.temp_path)
            except FileNotFoundError:
                pass
            repo.delete_upload_job(job.id)
            stats["removed"] += 1
        except Exception as exc:  # noqa: BLE001 - 单台主机失败不影响其他任务
            _keep(repo, job, f"清理远端临时文件失败：{exc}")
            stats["kept"] += 1
        finally:
            close_sftp(sftp, transports)
    return stats
