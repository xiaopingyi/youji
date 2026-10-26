"""运维后台任务：扫描、Wiki 刷新与项目概览。"""

from __future__ import annotations

from typing import Any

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
            results.append(
                {
                    "server_id": server_id,
                    "status": "succeeded" if ok else "failed",
                    "batch_id": batch_id,
                }
            )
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
