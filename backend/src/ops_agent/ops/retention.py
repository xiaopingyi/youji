"""保留策略执行：Wiki 版本、证据与领域事件。"""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
from typing import Any

from ops_agent.config import Settings


def _prune_attachments(repo: Any, settings: Settings, now: datetime | None) -> dict[str, int]:
    days = int(getattr(settings, "attachment_retention_days", 90) or 0)
    if days <= 0 or not hasattr(repo, "prune_attachments"):
        return {"records": 0, "files": 0, "failed": 0}
    paths = repo.prune_attachments(retention_days=days, now=now)
    removed = 0
    failed = 0
    for raw in paths:
        try:
            Path(raw).unlink(missing_ok=True)
            removed += 1
        except OSError:
            failed += 1
    return {"records": len(paths), "files": removed, "failed": failed}


def maintain_retention(
    repo: Any, settings: Settings, *, now: datetime | None = None
) -> dict[str, Any]:
    wiki_versions = repo.prune_wiki_versions(
        max_versions=max(
            1, int(getattr(settings, "wiki_version_retention_versions", 20) or 20)
        ),
        max_days=max(
            1, int(getattr(settings, "wiki_version_retention_days", 90) or 90)
        ),
        now=now,
    )
    evidence = repo.prune_evidence(
        retention_days=max(
            1, int(getattr(settings, "evidence_retention_days", 30) or 30)
        ),
        max_bytes=max(
            0, int(getattr(settings, "evidence_max_bytes", 512 * 1024 * 1024) or 0)
        ),
        now=now,
    )
    events = repo.prune_ops_events(
        retention_days=max(
            1, int(getattr(settings, "ops_event_retention_days", 90) or 90)
        ),
        now=now,
    )
    deliveries = repo.prune_notification_deliveries(
        retention_days=30,
        max_records=500,
        now=now,
    )
    retention_days = int(
        getattr(settings, "run_event_retention_days", 180) or 0
    )
    run_events = (
        repo.prune_run_events(retention_days=retention_days, now=now)
        if retention_days > 0
        else {"runs": 0, "events": 0}
    )
    agent_days = int(getattr(settings, "agent_job_retention_days", 30) or 0)
    agent_jobs = (
        repo.prune_agent_jobs(retention_days=agent_days, now=now)
        if agent_days > 0 and hasattr(repo, "prune_agent_jobs")
        else 0
    )
    return {
        "wiki_versions": wiki_versions,
        "evidence": evidence,
        "events": events,
        "deliveries": deliveries,
        "run_events": run_events,
        "agent_jobs": agent_jobs,
        "attachments": _prune_attachments(repo, settings, now),
    }
