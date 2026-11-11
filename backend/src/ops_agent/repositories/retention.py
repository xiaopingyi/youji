"""保留清理：Wiki 版本、证据附件、告警/任务事件。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import delete, func, select

from core.db import AttachmentRecord, RunEventRecord, RunRecord
from ops_agent.db.models import (
    AgentJobRecord,
    AlertInstanceRecord,
    FileOperationRecord,
    OpsEvidenceRecord,
    OpsJobRecord,
    WikiPageRecord,
    WikiVersionRecord,
)
from ops_agent.repositories.base import TERMINAL_STATUSES


def _now() -> datetime:
    return datetime.now(timezone.utc)


class RetentionRepositoryMixin:
    def prune_wiki_versions(
        self,
        *,
        max_versions: int,
        max_days: int,
        now: datetime | None = None,
    ) -> int:
        current = now or _now()
        cutoff = current - timedelta(days=max(1, int(max_days)))
        keep_versions = max(1, int(max_versions))
        deleted = 0
        with self._sf() as session:
            pages = list(session.scalars(select(WikiPageRecord)))
            for page in pages:
                versions = list(
                    session.scalars(
                        select(WikiVersionRecord)
                        .where(WikiVersionRecord.page_id == page.id)
                        .order_by(WikiVersionRecord.version.desc())
                    )
                )
                for index, version in enumerate(versions):
                    if version.pinned or version.version == page.current_version:
                        continue
                    if index < keep_versions:
                        continue
                    created_at = version.created_at
                    if created_at is not None and created_at >= cutoff:
                        continue
                    session.delete(version)
                    deleted += 1
            session.commit()
        return deleted

    def prune_evidence(
        self,
        *,
        retention_days: int,
        max_bytes: int,
        now: datetime | None = None,
    ) -> dict[str, int]:
        current = now or _now()
        cutoff = current - timedelta(days=max(1, int(retention_days)))
        deleted_expired = 0
        deleted_capacity = 0
        with self._sf() as session:
            result = session.execute(
                delete(OpsEvidenceRecord).where(
                    (OpsEvidenceRecord.expires_at.is_not(None))
                    & (OpsEvidenceRecord.expires_at < current)
                )
            )
            deleted_expired = max(0, int(result.rowcount or 0))
            result = session.execute(
                delete(OpsEvidenceRecord).where(
                    OpsEvidenceRecord.observed_at < cutoff
                )
            )
            deleted_expired += max(0, int(result.rowcount or 0))
            session.commit()

            total = int(
                session.scalar(
                    select(func.coalesce(func.sum(OpsEvidenceRecord.size_bytes), 0))
                )
                or 0
            )
            if total > max_bytes:
                rows = list(
                    session.scalars(
                        select(OpsEvidenceRecord).order_by(
                            OpsEvidenceRecord.observed_at.asc()
                        )
                    )
                )
                for row in rows:
                    if total <= max_bytes:
                        break
                    total -= int(row.size_bytes or 0)
                    session.delete(row)
                    deleted_capacity += 1
                session.commit()
        return {"expired": deleted_expired, "capacity": deleted_capacity}

    def prune_ops_events(
        self, *, retention_days: int, now: datetime | None = None
    ) -> dict[str, int]:
        current = now or _now()
        cutoff = current - timedelta(days=max(1, int(retention_days)))
        with self._sf() as session:
            alerts = session.execute(
                delete(AlertInstanceRecord).where(
                    AlertInstanceRecord.condition_state == "recovered",
                    AlertInstanceRecord.workflow_state.in_(("resolved", "suppressed")),
                    AlertInstanceRecord.last_fired_at.is_not(None),
                    AlertInstanceRecord.last_fired_at < cutoff,
                )
            ).rowcount
            jobs = session.execute(
                delete(OpsJobRecord).where(
                    OpsJobRecord.status.in_(
                        ("succeeded", "failed", "cancelled", "partial")
                    ),
                    OpsJobRecord.finished_at.is_not(None),
                    OpsJobRecord.finished_at < cutoff,
                )
            ).rowcount
            operations = session.execute(
                delete(FileOperationRecord).where(
                    FileOperationRecord.status.in_(("succeeded", "failed")),
                    FileOperationRecord.finished_at.is_not(None),
                    FileOperationRecord.finished_at < cutoff,
                )
            ).rowcount
            session.commit()
        return {
            "alerts": max(0, int(alerts or 0)),
            "jobs": max(0, int(jobs or 0)),
            "file_operations": max(0, int(operations or 0)),
        }

    def prune_run_events(
        self, *, retention_days: int, now: datetime | None = None
    ) -> dict[str, int]:
        """清掉已结束运行的历史事件；消息与最终回答在另外的表，不受影响。"""
        current = now or _now()
        cutoff = current - timedelta(days=max(1, int(retention_days)))
        deleted_events = 0
        with self._sf() as session:
            run_ids = list(
                session.scalars(
                    select(RunRecord.id).where(
                        RunRecord.status.in_(TERMINAL_STATUSES),
                        RunRecord.finished_at.is_not(None),
                        RunRecord.finished_at < cutoff,
                    )
                )
            )
            for start in range(0, len(run_ids), 500):
                chunk = run_ids[start : start + 500]
                deleted = session.execute(
                    delete(RunEventRecord).where(RunEventRecord.run_id.in_(chunk))
                ).rowcount
                deleted_events += max(0, int(deleted or 0))
            session.commit()
        return {"runs": len(run_ids), "events": deleted_events}

    def prune_agent_jobs(
        self, *, retention_days: int, now: datetime | None = None
    ) -> int:
        """清理已结束的 Agent 任务；排队/执行中的任务不在这里删除。"""
        current = now or _now()
        cutoff = current - timedelta(days=max(1, int(retention_days)))
        with self._sf() as session:
            deleted = session.execute(
                delete(AgentJobRecord).where(
                    AgentJobRecord.status.in_(
                        ("succeeded", "failed", "timeout", "cancelled")
                    ),
                    func.coalesce(
                        AgentJobRecord.finished_at, AgentJobRecord.created_at
                    )
                    < cutoff,
                )
            ).rowcount
            session.commit()
        return max(0, int(deleted or 0))

    def prune_attachments(
        self, *, retention_days: int, now: datetime | None = None
    ) -> list[str]:
        """删除过期附件记录并返回其存储路径，由调用方删除文件。"""
        current = now or _now()
        cutoff = current - timedelta(days=max(1, int(retention_days)))
        with self._sf() as session:
            records = list(
                session.scalars(
                    select(AttachmentRecord).where(
                        AttachmentRecord.created_at < cutoff
                    )
                )
            )
            paths = [
                str(record.storage_path)
                for record in records
                if record.storage_path
            ]
            for record in records:
                session.delete(record)
            session.commit()
        return paths
