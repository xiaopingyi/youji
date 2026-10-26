"""审计日志写入与查询。"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Mapping

from sqlalchemy import func, or_, select

from core.audit import make_audit_record
from core.db import AuditLogRecord


class AuditRepositoryMixin:
    def record_audit(
        self,
        *,
        category: str,
        action: str,
        outcome: str,
        summary: str,
        severity: str = "info",
        session_id: str | None = None,
        run_id: str | None = None,
        resource_type: str | None = None,
        resource_id: str | None = None,
        request_id: str | None = None,
        source: str = "api",
        changes: Mapping[str, Any] | None = None,
        metadata: Mapping[str, Any] | None = None,
        error_code: str | None = None,
        actor_type: str = "local",
        actor_id: str | None = None,
        device_id: str | None = None,
        occurred_at: datetime | None = None,
    ) -> AuditLogRecord:
        with self._sf() as session:
            record = make_audit_record(
                category=category,
                action=action,
                outcome=outcome,
                summary=summary,
                severity=severity,
                session_id=session_id,
                run_id=run_id,
                resource_type=resource_type,
                resource_id=resource_id,
                request_id=request_id,
                source=source,
                changes=changes,
                metadata=metadata,
                error_code=error_code,
                actor_type=actor_type,
                actor_id=actor_id,
                device_id=device_id,
                occurred_at=occurred_at,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def list_audit_logs(
        self,
        *,
        category: str | None = None,
        action: str | None = None,
        outcome: str | None = None,
        actor_id: str | None = None,
        device_id: str | None = None,
        session_id: str | None = None,
        run_id: str | None = None,
        resource_type: str | None = None,
        resource_id: str | None = None,
        query: str | None = None,
        start: datetime | None = None,
        end: datetime | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[AuditLogRecord], int]:
        conditions = []
        if category:
            conditions.append(AuditLogRecord.category == category)
        if action:
            conditions.append(AuditLogRecord.action == action)
        if outcome:
            conditions.append(AuditLogRecord.outcome == outcome)
        if actor_id:
            conditions.append(AuditLogRecord.actor_id == actor_id)
        if device_id:
            conditions.append(AuditLogRecord.device_id == device_id)
        if session_id:
            conditions.append(AuditLogRecord.session_id == session_id)
        if run_id:
            conditions.append(AuditLogRecord.run_id == run_id)
        if resource_type:
            conditions.append(AuditLogRecord.resource_type == resource_type)
        if resource_id:
            conditions.append(AuditLogRecord.resource_id == resource_id)
        if start:
            conditions.append(AuditLogRecord.recorded_at >= start)
        if end:
            conditions.append(AuditLogRecord.recorded_at <= end)
        if query:
            pattern = f"%{query.strip()}%"
            conditions.append(
                or_(
                    AuditLogRecord.summary.ilike(pattern),
                    AuditLogRecord.action.ilike(pattern),
                    AuditLogRecord.resource_id.ilike(pattern),
                )
            )
        with self._sf() as session:
            base = select(AuditLogRecord)
            count_query = select(func.count()).select_from(AuditLogRecord)
            for condition in conditions:
                base = base.where(condition)
                count_query = count_query.where(condition)
            total = int(session.scalar(count_query) or 0)
            rows = list(
                session.scalars(
                    base.order_by(
                        AuditLogRecord.recorded_at.desc(),
                        AuditLogRecord.id.desc(),
                    )
                    .offset(max(0, offset))
                    .limit(max(1, min(limit, 10000)))
                )
            )
            return rows, total

    def get_audit_log(self, audit_id: str) -> AuditLogRecord | None:
        with self._sf() as session:
            return session.get(AuditLogRecord, audit_id)
