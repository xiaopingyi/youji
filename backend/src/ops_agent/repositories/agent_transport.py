"""常驻被控端与命令任务仓储。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select, update

from ops_agent.db.models import (
    AgentEndpointRecord,
    AgentJobRecord,
    AgentSessionRecord,
)
from ops_agent.repositories.base import _now


class AgentTransportRepositoryMixin:
    # ---------- 端点 ----------

    def create_agent_endpoint(self, **fields: Any) -> AgentEndpointRecord:
        with self._sf() as session:
            record = AgentEndpointRecord(
                id=str(uuid.uuid4()),
                created_at=_now(),
                updated_at=_now(),
                **fields,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def list_agent_endpoints(
        self, *, workspace_id: str | None = None
    ) -> list[AgentEndpointRecord]:
        with self._sf() as session:
            statement = select(AgentEndpointRecord).order_by(
                AgentEndpointRecord.created_at, AgentEndpointRecord.id
            )
            if workspace_id:
                statement = statement.where(
                    AgentEndpointRecord.workspace_id == workspace_id
                )
            return list(session.scalars(statement))

    def get_agent_endpoint(self, endpoint_id: str) -> AgentEndpointRecord | None:
        with self._sf() as session:
            return session.get(AgentEndpointRecord, endpoint_id)

    def get_agent_endpoint_by_token(self, token_hash: str) -> AgentEndpointRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(AgentEndpointRecord).where(
                    AgentEndpointRecord.token_hash == token_hash
                )
            )

    def get_agent_endpoint_by_enrollment(
        self, token_hash: str
    ) -> AgentEndpointRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(AgentEndpointRecord).where(
                    AgentEndpointRecord.enrollment_hash == token_hash
                )
            )

    def get_agent_endpoint_by_alias(self, alias: str) -> AgentEndpointRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(AgentEndpointRecord)
                .where(
                    AgentEndpointRecord.server_alias == alias,
                    AgentEndpointRecord.status == "active",
                )
                .order_by(AgentEndpointRecord.created_at.desc())
                .limit(1)
            )

    def find_agent_endpoint_by_alias(self, alias: str) -> AgentEndpointRecord | None:
        """按别名查最新端点（含停用/待注册），用于区分回退与显式报错。"""
        with self._sf() as session:
            return session.scalar(
                select(AgentEndpointRecord)
                .where(AgentEndpointRecord.server_alias == alias)
                .order_by(AgentEndpointRecord.created_at.desc())
                .limit(1)
            )

    def list_agent_endpoint_aliases(self) -> set[str]:
        with self._sf() as session:
            return set(
                session.scalars(
                    select(AgentEndpointRecord.server_alias).where(
                        AgentEndpointRecord.status == "active"
                    )
                )
            )

    def update_agent_endpoint(
        self, endpoint_id: str, **fields: Any
    ) -> AgentEndpointRecord | None:
        with self._sf() as session:
            record = session.get(AgentEndpointRecord, endpoint_id)
            if record is None:
                return None
            for key, value in fields.items():
                if hasattr(record, key):
                    setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            session.refresh(record)
            return record

    def delete_agent_endpoint(self, endpoint_id: str) -> bool:
        with self._sf() as session:
            record = session.get(AgentEndpointRecord, endpoint_id)
            if record is None:
                return False
            for job in session.scalars(
                select(AgentJobRecord).where(AgentJobRecord.endpoint_id == endpoint_id)
            ):
                session.delete(job)
            session.delete(record)
            session.commit()
            return True

    # ---------- 任务 ----------

    def create_agent_job(self, **fields: Any) -> AgentJobRecord:
        with self._sf() as session:
            record = AgentJobRecord(
                id=str(uuid.uuid4()),
                created_at=_now(),
                **fields,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def get_agent_job(self, job_id: str) -> AgentJobRecord | None:
        with self._sf() as session:
            return session.get(AgentJobRecord, job_id)

    def claim_agent_job(
        self, endpoint_id: str, *, now: Any | None = None
    ) -> AgentJobRecord | None:
        current = now or _now()
        with self._sf() as session:
            job_id = session.scalar(
                select(AgentJobRecord.id)
                .where(
                    AgentJobRecord.endpoint_id == endpoint_id,
                    AgentJobRecord.status == "queued",
                )
                .order_by(AgentJobRecord.created_at, AgentJobRecord.id)
                .limit(1)
            )
            if not job_id:
                return None
            result = session.execute(
                update(AgentJobRecord)
                .where(
                    AgentJobRecord.id == job_id,
                    AgentJobRecord.status == "queued",
                )
                .values(status="claimed", claimed_at=current)
            )
            if result.rowcount != 1:
                session.rollback()
                return None
            session.commit()
            return session.get(AgentJobRecord, job_id)

    def append_agent_job_output(
        self, job_id: str, chunk: str, *, limit: int
    ) -> AgentJobRecord | None:
        with self._sf() as session:
            record = session.get(AgentJobRecord, job_id)
            if record is None:
                return None
            if record.status != "claimed":
                return record
            merged = (record.partial_stdout or "") + str(chunk or "")
            if len(merged) > limit:
                merged = merged[-limit:]
            record.partial_stdout = merged
            session.commit()
            session.refresh(record)
            return record

    def cancel_agent_job(
        self, job_id: str, *, reason: str = "运行已取消"
    ) -> AgentJobRecord | None:
        """把排队中或已领取的任务标记为取消；已结束的任务保持不变。"""
        with self._sf() as session:
            record = session.get(AgentJobRecord, job_id)
            if record is None:
                return None
            if record.status in ("queued", "claimed"):
                record.status = "cancelled"
                record.error = reason
                record.partial_stdout = None
                record.finished_at = _now()
                session.commit()
                session.refresh(record)
            return record

    def set_agent_job_progress(
        self, job_id: str, uploaded: int
    ) -> AgentJobRecord | None:
        with self._sf() as session:
            record = session.get(AgentJobRecord, job_id)
            if record is None:
                return None
            if record.status != "claimed":
                return record
            record.progress_bytes = max(0, int(uploaded))
            session.commit()
            session.refresh(record)
            return record

    def finish_agent_job(self, job_id: str, **fields: Any) -> AgentJobRecord | None:
        with self._sf() as session:
            record = session.get(AgentJobRecord, job_id)
            if record is None:
                return None
            for key, value in fields.items():
                if hasattr(record, key):
                    setattr(record, key, value)
            record.partial_stdout = None
            record.finished_at = _now()
            session.commit()
            session.refresh(record)
            return record

    def list_agent_jobs(
        self,
        *,
        endpoint_id: str | None = None,
        status: str | None = None,
        limit: int = 100,
    ) -> list[AgentJobRecord]:
        bounded = max(1, min(int(limit or 100), 500))
        with self._sf() as session:
            statement = select(AgentJobRecord).order_by(
                AgentJobRecord.created_at.desc()
            )
            if endpoint_id:
                statement = statement.where(
                    AgentJobRecord.endpoint_id == endpoint_id
                )
            if status:
                statement = statement.where(AgentJobRecord.status == status)
            return list(session.scalars(statement.limit(bounded)))

    def expire_agent_jobs(self, *, now: Any | None = None) -> int:
        current = now or _now()
        with self._sf() as session:
            result = session.execute(
                update(AgentJobRecord)
                .where(
                    AgentJobRecord.status.in_(("queued", "claimed")),
                    AgentJobRecord.expires_at.is_not(None),
                    AgentJobRecord.expires_at <= current,
                )
                .values(
                    status="timeout",
                    error="任务超时：被控端未在期限内完成",
                    finished_at=current,
                )
            )
            session.commit()
            return int(result.rowcount or 0)


    # ---------- 会话 ----------

    def upsert_agent_session(self, **fields: Any) -> AgentSessionRecord:
        session_key = str(fields["id"])
        with self._sf() as session:
            record = session.get(AgentSessionRecord, session_key)
            if record is None:
                record = AgentSessionRecord(**fields)
                session.add(record)
            else:
                for key, value in fields.items():
                    setattr(record, key, value)
            session.commit()
            session.refresh(record)
            return record

    def get_agent_session(self, session_key: str) -> AgentSessionRecord | None:
        with self._sf() as session:
            return session.get(AgentSessionRecord, session_key)

    def get_agent_session_by_endpoint(
        self, endpoint_id: str, *, status: str = "active"
    ) -> AgentSessionRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(AgentSessionRecord)
                .where(
                    AgentSessionRecord.endpoint_id == endpoint_id,
                    AgentSessionRecord.status == status,
                )
                .order_by(AgentSessionRecord.last_used_at.desc())
            )

    def touch_agent_session(
        self, session_key: str, *, when: Any | None = None
    ) -> AgentSessionRecord | None:
        with self._sf() as session:
            record = session.get(AgentSessionRecord, session_key)
            if record is None:
                return None
            record.last_used_at = when or _now()
            session.commit()
            session.refresh(record)
            return record

    def close_agent_session(
        self, session_key: str, *, when: Any | None = None
    ) -> AgentSessionRecord | None:
        with self._sf() as session:
            record = session.get(AgentSessionRecord, session_key)
            if record is None:
                return None
            record.status = "closed"
            record.closed_at = when or _now()
            session.commit()
            session.refresh(record)
            return record

    def list_agent_sessions(
        self, *, endpoint_id: str | None = None, status: str | None = None
    ) -> list[AgentSessionRecord]:
        with self._sf() as session:
            query = select(AgentSessionRecord)
            if endpoint_id:
                query = query.where(
                    AgentSessionRecord.endpoint_id == endpoint_id
                )
            if status:
                query = query.where(AgentSessionRecord.status == status)
            return list(
                session.scalars(
                    query.order_by(AgentSessionRecord.last_used_at.desc())
                )
            )
