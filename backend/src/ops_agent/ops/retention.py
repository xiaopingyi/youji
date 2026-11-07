"""保留策略执行：Wiki 版本、证据与领域事件。"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from ops_agent.config import Settings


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
    return {
        "wiki_versions": wiki_versions,
        "evidence": evidence,
        "events": events,
        "deliveries": deliveries,
        "run_events": run_events,
    }
