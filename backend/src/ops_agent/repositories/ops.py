"""运维项目资源、任务、观测、证据、事件与资源锁仓储。"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable

from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError

from ops_agent.db.models import (
    AlertInstanceRecord,
    OpsEvidenceRecord,
    OpsFactRecord,
    OpsJobEffectRecord,
    OpsJobRecord,
    OpsObservationBatchRecord,
    OpsObservationRecord,
    OpsOutboxRecord,
    OpsResourceLockRecord,
    ProjectResourceRecord,
)
from ops_agent.repositories.base import _now


class OpsRepositoryMixin:
    # ---------- project resources ----------

    def list_project_resources(
        self, workspace_id: str, *, enabled_only: bool = True
    ) -> list[ProjectResourceRecord]:
        with self._sf() as session:
            query = select(ProjectResourceRecord).where(
                ProjectResourceRecord.workspace_id == workspace_id
            )
            if enabled_only:
                query = query.where(ProjectResourceRecord.enabled.is_(True))
            return list(
                session.scalars(
                    query.order_by(ProjectResourceRecord.created_at)
                )
            )

    def get_project_resource(
        self, workspace_id: str, resource_id: str
    ) -> ProjectResourceRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(ProjectResourceRecord).where(
                    ProjectResourceRecord.workspace_id == workspace_id,
                    ProjectResourceRecord.resource_type == "server",
                    ProjectResourceRecord.resource_id == resource_id,
                )
            )

    def add_project_resource(
        self,
        workspace_id: str,
        resource_id: str,
        *,
        environment: str | None = None,
        role: str | None = None,
        enabled: bool = True,
    ) -> ProjectResourceRecord:
        with self._sf() as session:
            record = session.scalar(
                select(ProjectResourceRecord).where(
                    ProjectResourceRecord.workspace_id == workspace_id,
                    ProjectResourceRecord.resource_type == "server",
                    ProjectResourceRecord.resource_id == resource_id,
                )
            )
            if record is None:
                record = ProjectResourceRecord(
                    id=str(uuid.uuid4()),
                    workspace_id=workspace_id,
                    resource_type="server",
                    resource_id=resource_id,
                    environment=environment,
                    role=role,
                    enabled=enabled,
                )
                session.add(record)
            else:
                record.enabled = enabled
                record.environment = environment
                record.role = role
            session.commit()
            session.refresh(record)
            return record

    def remove_project_resource(self, workspace_id: str, resource_id: str) -> bool:
        with self._sf() as session:
            result = session.execute(
                delete(ProjectResourceRecord).where(
                    ProjectResourceRecord.workspace_id == workspace_id,
                    ProjectResourceRecord.resource_id == resource_id,
                )
            )
            removed = bool(result.rowcount)
            if removed:
                # 只删绑定会留下孤立的告警实例：监控页会显示「0 台服务器」
                # 却仍有「1 条活动告警」，看着像数据错乱。
                # 移出工作区意味着不再采样，未关闭的告警应当同步收尾。
                session.execute(
                    update(AlertInstanceRecord)
                    .where(
                        AlertInstanceRecord.workspace_id == workspace_id,
                        AlertInstanceRecord.server_id == resource_id,
                        AlertInstanceRecord.workflow_state.in_(
                            ["open", "acknowledged", "investigating"]
                        ),
                    )
                    .values(
                        workflow_state="resolved",
                        recovered_at=datetime.now(timezone.utc),
                    )
                )
            session.commit()
            return removed

    def projects_for_resource(self, resource_id: str) -> list[str]:
        with self._sf() as session:
            return [
                str(item)
                for item in session.scalars(
                    select(ProjectResourceRecord.workspace_id).where(
                        ProjectResourceRecord.resource_type == "server",
                        ProjectResourceRecord.resource_id == resource_id,
                        ProjectResourceRecord.enabled.is_(True),
                    )
                )
            ]

    # ---------- jobs ----------

    def create_ops_job(
        self,
        *,
        job_type: str,
        workspace_id: str | None = None,
        scope_type: str = "server",
        scope_id: str | None = None,
        payload: dict[str, Any] | None = None,
        idempotency_key: str | None = None,
        created_by: str = "local-user",
    ) -> OpsJobRecord:
        if idempotency_key:
            existing = self.find_ops_job_by_key(workspace_id, idempotency_key)
            if existing is not None:
                return existing
        with self._sf() as session:
            record = OpsJobRecord(
                id=str(uuid.uuid4()),
                workspace_id=workspace_id,
                job_type=job_type,
                scope_type=scope_type,
                scope_id=scope_id,
                payload=dict(payload or {}),
                idempotency_key=idempotency_key,
                created_by=created_by,
                status="queued",
                progress={},
            )
            session.add(record)
            try:
                session.commit()
            except IntegrityError:
                session.rollback()
                if idempotency_key:
                    existing = self.find_ops_job_by_key(
                        workspace_id, idempotency_key
                    )
                    if existing is not None:
                        return existing
                raise
            session.refresh(record)
            return record

    def find_ops_job_by_key(
        self, workspace_id: str | None, idempotency_key: str
    ) -> OpsJobRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(OpsJobRecord).where(
                    OpsJobRecord.workspace_id == workspace_id,
                    OpsJobRecord.idempotency_key == idempotency_key,
                )
            )

    def get_ops_job(self, job_id: str) -> OpsJobRecord | None:
        with self._sf() as session:
            return session.get(OpsJobRecord, job_id)

    def list_ops_jobs(
        self, workspace_id: str | None = None, *, limit: int = 50
    ) -> list[OpsJobRecord]:
        with self._sf() as session:
            query = select(OpsJobRecord).order_by(
                OpsJobRecord.created_at.desc()
            ).limit(limit)
            if workspace_id is not None:
                query = query.where(OpsJobRecord.workspace_id == workspace_id)
            return list(session.scalars(query))

    def claim_next_ops_job(self) -> OpsJobRecord | None:
        with self._sf() as session:
            job = session.scalar(
                select(OpsJobRecord)
                .where(OpsJobRecord.status == "queued")
                .order_by(OpsJobRecord.created_at)
                .limit(1)
            )
            if job is None:
                return None
            result = session.execute(
                update(OpsJobRecord)
                .where(
                    OpsJobRecord.id == job.id,
                    OpsJobRecord.status == "queued",
                )
                .values(
                    status="running",
                    started_at=_now(),
                    attempts=OpsJobRecord.attempts + 1,
                )
            )
            session.commit()
            if result.rowcount != 1:
                return None
            session.refresh(job)
            return job

    def update_ops_job(
        self,
        job_id: str,
        *,
        status: str | None = None,
        progress: dict[str, Any] | None = None,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        finished: bool = False,
    ) -> None:
        values: dict[str, Any] = {}
        if status is not None:
            values["status"] = status
        if progress is not None:
            values["progress"] = progress
        if result is not None:
            values["result"] = result
        if error is not None:
            values["error"] = error
        if finished:
            values["finished_at"] = _now()
        if not values:
            return
        with self._sf() as session:
            session.execute(
                update(OpsJobRecord)
                .where(OpsJobRecord.id == job_id)
                .values(**values)
            )
            session.commit()

    # ---------- observations / evidence ----------

    def create_observation_batch(
        self,
        *,
        workspace_id: str,
        resource_id: str,
        mode: str,
        planned: int,
    ) -> OpsObservationBatchRecord:
        with self._sf() as session:
            record = OpsObservationBatchRecord(
                id=str(uuid.uuid4()),
                workspace_id=workspace_id,
                resource_id=resource_id,
                mode=mode,
                status="running",
                planned=planned,
                started_at=_now(),
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def finish_observation_batch(
        self,
        batch_id: str,
        *,
        status: str,
        succeeded: int,
        failed: int,
        skipped: int,
        coverage: dict[str, Any],
        error: str | None = None,
    ) -> None:
        with self._sf() as session:
            session.execute(
                update(OpsObservationBatchRecord)
                .where(OpsObservationBatchRecord.id == batch_id)
                .values(
                    status=status,
                    succeeded=succeeded,
                    failed=failed,
                    skipped=skipped,
                    coverage=coverage,
                    error=error,
                    finished_at=_now(),
                )
            )
            session.commit()

    def add_evidence(
        self,
        *,
        workspace_id: str,
        resource_id: str,
        batch_id: str | None,
        collector_id: str,
        content_redacted: str,
        size_bytes: int,
        truncated: bool,
        exit_code: int | None,
        content_hash: str | None,
        observed_at: datetime,
        expires_at: datetime | None,
    ) -> OpsEvidenceRecord:
        with self._sf() as session:
            record = OpsEvidenceRecord(
                id=str(uuid.uuid4()),
                workspace_id=workspace_id,
                resource_id=resource_id,
                batch_id=batch_id,
                collector_id=collector_id,
                content_redacted=content_redacted,
                size_bytes=size_bytes,
                truncated=truncated,
                exit_code=exit_code,
                content_hash=content_hash,
                observed_at=observed_at,
                expires_at=expires_at,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def get_evidence(self, evidence_id: str) -> OpsEvidenceRecord | None:
        with self._sf() as session:
            return session.get(OpsEvidenceRecord, evidence_id)

    def add_observations(
        self,
        *,
        batch_id: str,
        workspace_id: str,
        resource_id: str,
        observations: Iterable[dict[str, Any]],
    ) -> int:
        now = _now()
        count = 0
        with self._sf() as session:
            for item in observations:
                value = item.get("value")
                history = OpsObservationRecord(
                    id=str(uuid.uuid4()),
                    batch_id=batch_id,
                    workspace_id=workspace_id,
                    resource_id=resource_id,
                    category=str(item["category"]),
                    fact_key=str(item["fact_key"]),
                    value=value,
                    unit=item.get("unit"),
                    origin=str(item.get("origin") or "observed"),
                    collector_id=str(item["collector_id"]),
                    collector_version=str(item.get("collector_version") or "1"),
                    observed_at=item.get("observed_at") or now,
                    received_at=now,
                    expires_at=item.get("expires_at"),
                    evidence_id=item.get("evidence_id"),
                    collection_status=str(item.get("collection_status") or "success"),
                    coverage=dict(item.get("coverage") or {}),
                )
                session.add(history)
                current = session.get(
                    OpsFactRecord,
                    (
                        workspace_id,
                        resource_id,
                        str(item["category"]),
                        str(item["fact_key"]),
                    ),
                )
                if current is None:
                    current = OpsFactRecord(
                        workspace_id=workspace_id,
                        resource_id=resource_id,
                        category=str(item["category"]),
                        fact_key=str(item["fact_key"]),
                        value=value,
                        unit=item.get("unit"),
                        origin=str(item.get("origin") or "observed"),
                        collector_id=str(item["collector_id"]),
                        collector_version=str(item.get("collector_version") or "1"),
                        observed_at=item.get("observed_at") or now,
                        received_at=now,
                        expires_at=item.get("expires_at"),
                        evidence_id=item.get("evidence_id"),
                        collection_status=str(item.get("collection_status") or "success"),
                        coverage=dict(item.get("coverage") or {}),
                        batch_id=batch_id,
                    )
                    session.add(current)
                else:
                    current.value = value
                    current.unit = item.get("unit")
                    current.origin = str(item.get("origin") or "observed")
                    current.collector_id = str(item["collector_id"])
                    current.collector_version = str(item.get("collector_version") or "1")
                    current.observed_at = item.get("observed_at") or now
                    current.received_at = now
                    current.expires_at = item.get("expires_at")
                    current.evidence_id = item.get("evidence_id")
                    current.collection_status = str(
                        item.get("collection_status") or "success"
                    )
                    current.coverage = dict(item.get("coverage") or {})
                    current.batch_id = batch_id
                count += 1
            session.commit()
        return count

    def list_facts(
        self,
        workspace_id: str,
        resource_id: str,
        *,
        category: str | None = None,
    ) -> list[OpsFactRecord]:
        with self._sf() as session:
            query = select(OpsFactRecord).where(
                OpsFactRecord.workspace_id == workspace_id,
                OpsFactRecord.resource_id == resource_id,
            )
            if category is not None:
                query = query.where(OpsFactRecord.category == category)
            return list(
                session.scalars(
                    query.order_by(OpsFactRecord.category, OpsFactRecord.fact_key)
                )
            )

    # ---------- outbox ----------

    def append_ops_event(
        self, event_type: str, payload: dict[str, Any]
    ) -> OpsOutboxRecord:
        with self._sf() as session:
            record = OpsOutboxRecord(
                id=str(uuid.uuid4()),
                event_type=event_type,
                payload=dict(payload),
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def list_pending_ops_events(self, *, limit: int = 20) -> list[OpsOutboxRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(OpsOutboxRecord)
                    .where(OpsOutboxRecord.processed_at.is_(None))
                    .order_by(OpsOutboxRecord.created_at)
                    .limit(limit)
                )
            )

    def mark_ops_event_processed(
        self, event_id: str, *, error: str | None = None
    ) -> None:
        with self._sf() as session:
            record = session.get(OpsOutboxRecord, event_id)
            if record is None:
                return
            if error is None:
                record.processed_at = _now()
            else:
                record.attempts += 1
                record.last_error = error[:2000]
            session.commit()

    def ops_effect_seen(self, event_id: str, handler: str) -> bool:
        with self._sf() as session:
            return (
                session.get(OpsJobEffectRecord, (event_id, handler)) is not None
            )

    def mark_ops_effect(self, event_id: str, handler: str) -> None:
        with self._sf() as session:
            if session.get(OpsJobEffectRecord, (event_id, handler)) is None:
                session.add(
                    OpsJobEffectRecord(
                        event_id=event_id,
                        handler=handler,
                        processed_at=_now(),
                    )
                )
                session.commit()

    # ---------- locks ----------

    def acquire_resource_lock(
        self, resource_key: str, owner: str, *, ttl_seconds: int = 120
    ) -> bool:
        now = _now()
        expires = now + timedelta(seconds=ttl_seconds)
        with self._sf() as session:
            record = session.get(OpsResourceLockRecord, resource_key)
            if record is not None and record.expires_at > now:
                return False
            if record is None:
                session.add(
                    OpsResourceLockRecord(
                        resource_key=resource_key,
                        owner_token=owner,
                        expires_at=expires,
                        version=1,
                    )
                )
            else:
                record.owner_token = owner
                record.expires_at = expires
                record.version += 1
            session.commit()
            return True

    def release_resource_lock(self, resource_key: str, owner: str) -> None:
        with self._sf() as session:
            record = session.get(OpsResourceLockRecord, resource_key)
            if record is not None and record.owner_token == owner:
                session.delete(record)
                session.commit()
