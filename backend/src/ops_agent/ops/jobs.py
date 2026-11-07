"""运维后台任务：扫描、Wiki 刷新、备份清理与项目概览。"""

from __future__ import annotations

import dataclasses
from datetime import datetime, timezone
from typing import Any

from ops_agent.ops.ai_wiki import run_ai_wiki_job
from ops_agent.ops.backup import BackupService
from ops_agent.ops.checks import run_check_scan
from ops_agent.ops.collectors import collect_server
from ops_agent.ops.observations import ingest_scan
from ops_agent.ops.scope import project_server_ids, resolve_server_scope
from ops_agent.ops.wiki import refresh_project_wiki, refresh_server_wiki


def enqueue_scan(
    repo: Any,
    *,
    workspace_id: str,
    server_ids: list[str] | None = None,
    mode: str = "quick",
    created_by: str = "local-user",
    idempotency_key: str | None = None,
) -> Any:
    scope = project_server_ids(repo, workspace_id)
    if not scope:
        raise ValueError("项目尚未绑定服务器")
    requested = sorted(set(server_ids or scope))
    invalid = [item for item in requested if item not in scope]
    if invalid:
        raise ValueError(f"服务器不在项目范围：{', '.join(invalid)}")
    return repo.create_ops_job(
        job_type="scan",
        workspace_id=workspace_id,
        scope_type="project" if len(requested) > 1 else "server",
        scope_id=requested[0] if len(requested) == 1 else workspace_id,
        payload={"servers": requested, "mode": mode},
        idempotency_key=idempotency_key,
        created_by=created_by,
    )


def enqueue_check_scan(
    repo: Any,
    *,
    workspace_id: str,
    server_ids: list[str] | None = None,
    created_by: str = "local-user",
    idempotency_key: str | None = None,
) -> Any:
    scope = project_server_ids(repo, workspace_id)
    if not scope:
        raise ValueError("项目尚未绑定服务器")
    requested = sorted(set(server_ids or scope))
    invalid = [item for item in requested if item not in scope]
    if invalid:
        raise ValueError(f"服务器不在项目范围：{', '.join(invalid)}")
    return repo.create_ops_job(
        job_type="check_scan",
        workspace_id=workspace_id,
        scope_type="project" if len(requested) > 1 else "server",
        scope_id=requested[0] if len(requested) == 1 else workspace_id,
        payload={"servers": requested},
        idempotency_key=idempotency_key,
        created_by=created_by,
    )


def enqueue_wiki_refresh(
    repo: Any,
    *,
    workspace_id: str,
    server_ids: list[str] | None = None,
    created_by: str = "local-user",
) -> Any:
    return repo.create_ops_job(
        job_type="wiki_refresh",
        workspace_id=workspace_id,
        scope_type="project",
        scope_id=workspace_id,
        payload={"servers": sorted(set(server_ids or []))},
        created_by=created_by,
    )


def enqueue_ai_wiki(
    repo: Any,
    *,
    workspace_id: str,
    server_ids: list[str] | None = None,
    created_by: str = "local-user",
) -> Any:
    scope = project_server_ids(repo, workspace_id)
    if not scope:
        raise ValueError("项目尚未绑定服务器")
    requested = sorted(set(server_ids or scope))
    invalid = [item for item in requested if item not in scope]
    if invalid:
        raise ValueError(f"服务器不在项目范围：{', '.join(invalid)}")
    return repo.create_ops_job(
        job_type="wiki_ai",
        workspace_id=workspace_id,
        scope_type="project",
        scope_id=workspace_id,
        payload={"servers": requested},
        created_by=created_by,
    )


def maybe_enqueue_backup_cleanup(
    repo: Any,
    *,
    settings: Any,
    now: datetime | None = None,
) -> list[str]:
    """定时为有备份的项目入队清理任务；默认关闭，需显式开启。"""
    if not bool(getattr(settings, "backup_auto_cleanup", False)):
        return []
    try:
        interval = int(
            getattr(settings, "backup_auto_cleanup_interval_hours", 24) or 24
        )
    except (TypeError, ValueError):
        interval = 24
    interval = max(1, interval)
    current = now or datetime.now(timezone.utc)
    bucket = int(current.timestamp() // (interval * 3600))
    created: list[str] = []
    for workspace in repo.list_workspaces():
        if getattr(workspace, "archived_at", None) is not None:
            continue
        if not getattr(workspace, "enabled", True):
            continue
        if not repo.list_file_backup_sources(workspace_id=workspace.id):
            continue
        key = f"backup_cleanup:{bucket}"
        if repo.find_ops_job_by_key(workspace.id, key) is not None:
            continue
        job = repo.create_ops_job(
            job_type="backup_cleanup",
            workspace_id=workspace.id,
            scope_type="project",
            scope_id=workspace.id,
            payload={"trigger": "schedule"},
            idempotency_key=key,
            created_by="scheduler",
        )
        created.append(job.id)
    return created


def _backup_cleanup_job(repo: Any, settings: Any, job: Any) -> dict[str, Any]:
    """按保留策略删除过期备份；只处理项目范围内已登记的版本。"""
    workspace_id = str(job.workspace_id or "")
    allowed = set(resolve_server_scope(repo, settings, workspace_id=workspace_id))
    sources = repo.list_file_backup_sources(workspace_id=workspace_id)
    service = BackupService(
        repo,
        dataclasses.replace(settings, knowledge_workspace_id=workspace_id),
    )
    results: list[dict[str, Any]] = []
    deleted_total = 0
    freed_total = 0
    succeeded = 0
    failed = 0
    skipped = 0
    for index, (_workspace, server_id, source_path) in enumerate(sources, start=1):
        base = {"server_id": server_id, "path": source_path}
        if server_id not in allowed:
            skipped += 1
            results.append({**base, "status": "skipped", "reason": "server_not_authorized"})
        else:
            lock_key = f"{server_id}:{source_path}"
            owner = f"backup_cleanup:{job.id}"
            if not repo.acquire_resource_lock(lock_key, owner, ttl_seconds=120):
                skipped += 1
                results.append({**base, "status": "skipped", "reason": "busy"})
            else:
                try:
                    plan = service.cleanup_plan(
                        workspace_id=workspace_id,
                        server_id=server_id,
                        source_path=source_path,
                    )
                    removed: list[dict[str, Any]] = []
                    for item in plan:
                        service.delete_backup(
                            workspace_id=workspace_id,
                            server_id=server_id,
                            backup_id=str(item["backup_id"]),
                        )
                        removed.append(item)
                    freed = sum(int(item.get("size_bytes") or 0) for item in removed)
                    deleted_total += len(removed)
                    freed_total += freed
                    succeeded += 1
                    if removed:
                        repo.record_audit(
                            category="ops",
                            action="backup.cleanup",
                            outcome="succeeded",
                            summary=(
                                f"定时清理备份 {source_path}：删除 {len(removed)} 个版本，"
                                f"释放 {freed} 字节"
                            ),
                            resource_type="file_backup",
                            resource_id=source_path,
                            source="scheduler",
                            actor_type="system",
                            actor_id="scheduler",
                            metadata={
                                "job_id": job.id,
                                "workspace_id": workspace_id,
                                "server_id": server_id,
                                "versions": [item.get("version") for item in removed],
                                "backup_ids": [item.get("backup_id") for item in removed],
                                "freed_bytes": freed,
                            },
                        )
                    results.append(
                        {
                            **base,
                            "status": "succeeded",
                            "deleted": len(removed),
                            "freed_bytes": freed,
                        }
                    )
                except Exception as exc:
                    failed += 1
                    error = f"{type(exc).__name__}: {exc}"[:500]
                    results.append({**base, "status": "failed", "error": error})
                    try:
                        repo.record_audit(
                            category="ops",
                            action="backup.cleanup",
                            outcome="failed",
                            severity="warning",
                            summary=f"定时清理备份失败 {source_path}：{error}",
                            resource_type="file_backup",
                            resource_id=source_path,
                            source="scheduler",
                            actor_type="system",
                            actor_id="scheduler",
                            error_code=type(exc).__name__,
                            metadata={
                                "job_id": job.id,
                                "workspace_id": workspace_id,
                                "server_id": server_id,
                            },
                        )
                    except Exception:
                        pass
                finally:
                    repo.release_resource_lock(lock_key, owner)
        repo.update_ops_job(
            job.id,
            progress={
                "done": index,
                "planned": len(sources),
                "deleted": deleted_total,
                "freed_bytes": freed_total,
                "succeeded": succeeded,
                "failed": failed,
                "skipped": skipped,
                "sources": results,
            },
        )
    status = "succeeded"
    if failed and not succeeded and not skipped:
        status = "failed"
    elif failed or skipped:
        status = "partial"
    return {
        "status": status,
        "planned": len(sources),
        "deleted": deleted_total,
        "freed_bytes": freed_total,
        "succeeded": succeeded,
        "failed": failed,
        "skipped": skipped,
        "sources": results,
    }


def _scan_job(repo: Any, settings: Any, job: Any) -> dict[str, Any]:
    workspace_id = str(job.workspace_id or "")
    payload = dict(job.payload or {})
    mode = str(payload.get("mode") or "quick")
    requested = list(payload.get("servers") or [])
    allowed = resolve_server_scope(repo, settings, workspace_id=workspace_id)
    planned = [item for item in requested if item in allowed]
    skipped = [item for item in requested if item not in allowed]
    results: list[dict[str, Any]] = []
    succeeded = 0
    failed = 0
    for index, server_id in enumerate(planned, start=1):
        try:
            collectors = collect_server(settings, server_id, mode=mode)
            batch_id = ingest_scan(
                repo,
                workspace_id=workspace_id,
                server_id=server_id,
                results=collectors,
                mode=mode,
            )
            refresh_server_wiki(repo, workspace_id, server_id)
            ok = any(item.status in {"success", "partial"} for item in collectors)
            succeeded += 1 if ok else 0
            failed += 0 if ok else 1
            entry: dict[str, Any] = {
                "server_id": server_id,
                "status": "succeeded" if ok else "failed",
                "batch_id": batch_id,
            }
            if not ok:
                # 采集器没抛异常但全部返回失败时，error 字段原本是空白的，
                # 前端只能看到一个 failed 状态、看不到原因。
                # 这里把各采集器的失败信息拼起来，保证失败一定有据可查。
                reasons = [
                    f"{item.collector_id}: {item.error or '采集失败'}"
                    for item in collectors
                    if item.status not in {"success", "partial"}
                ]
                entry["error"] = ("；".join(reasons) or "采集器未返回任何结果")[:500]
            results.append(entry)
        except Exception as exc:
            failed += 1
            results.append(
                {
                    "server_id": server_id,
                    "status": "failed",
                    "error": f"{type(exc).__name__}: {exc}"[:500],
                }
            )
        repo.update_ops_job(
            job.id,
            progress={
                "done": index,
                "planned": len(planned),
                "succeeded": succeeded,
                "failed": failed,
                "skipped": len(skipped),
                "servers": results,
            },
        )
    try:
        workspace = repo.get_workspace(workspace_id)
        refresh_project_wiki(
            repo,
            workspace_id,
            getattr(workspace, "name", None) or "项目",
        )
    except Exception:
        pass
    status = "succeeded"
    if failed and not succeeded:
        status = "failed"
    elif failed or skipped:
        status = "partial"
    return {
        "status": status,
        "servers": results,
        "skipped": skipped,
        "planned": len(planned),
    }


def process_next_ops_job(
    repo: Any,
    *,
    settings: Any,
    settings_service: Any,
) -> bool:
    job = repo.claim_next_ops_job()
    if job is None:
        return False
    try:
        operational = settings_service.resolve_operational_settings(settings)
        if job.job_type == "scan":
            result = _scan_job(repo, operational, job)
            repo.update_ops_job(
                job.id,
                status=result["status"],
                result=result,
                finished=True,
            )
        elif job.job_type == "wiki_refresh":
            workspace_id = str(job.workspace_id or "")
            payload = dict(job.payload or {})
            servers = payload.get("servers") or project_server_ids(repo, workspace_id)
            for server_id in servers:
                refresh_server_wiki(repo, workspace_id, server_id)
            workspace = repo.get_workspace(workspace_id)
            refresh_project_wiki(
                repo,
                workspace_id,
                getattr(workspace, "name", None) or "项目",
            )
            repo.update_ops_job(
                job.id,
                status="succeeded",
                result={"servers": servers},
                finished=True,
            )
        elif job.job_type == "wiki_ai":
            result = run_ai_wiki_job(
                repo,
                job=job,
                settings=settings,
                settings_service=settings_service,
            )
            repo.update_ops_job(
                job.id,
                status=result["status"],
                result=result,
                finished=True,
            )
        elif job.job_type == "backup_cleanup":
            result = _backup_cleanup_job(repo, operational, job)
            repo.update_ops_job(
                job.id,
                status=result["status"],
                result=result,
                finished=True,
            )
        elif job.job_type == "check_scan":
            result = run_check_scan(repo, operational, job)
            repo.update_ops_job(
                job.id,
                status=result["status"],
                result=result,
                finished=True,
            )
        else:
            repo.update_ops_job(
                job.id,
                status="failed",
                error=f"未知任务类型：{job.job_type}",
                finished=True,
            )
    except Exception as exc:
        repo.update_ops_job(
            job.id,
            status="failed",
            error=f"{type(exc).__name__}: {exc}"[:2000],
            finished=True,
        )
    return True
