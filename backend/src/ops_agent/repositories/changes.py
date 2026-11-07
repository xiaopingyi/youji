"""变更记录与变更步骤仓储。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select

from ops_agent.db.models import ChangeRecord, ChangeStepRecord
from ops_agent.repositories.base import _now


class ChangeRepositoryMixin:
    def create_change(
        self,
        *,
        workspace_id: str,
        title: str,
        created_by: str,
        summary: str | None = None,
        source: str = "manual",
        risk_level: str = "none",
        impact: str | None = None,
        policy_revision: int | None = None,
        correlation_id: str | None = None,
        steps: list[dict[str, Any]] | None = None,
    ) -> ChangeRecord:
        with self._sf() as session:
            change = ChangeRecord(
                id=str(uuid.uuid4()),
                workspace_id=workspace_id,
                title=title,
                summary=summary,
                source=source,
                status="draft",
                risk_level=risk_level,
                impact=impact,
                policy_revision=policy_revision,
                correlation_id=correlation_id,
                created_by=created_by,
                created_at=_now(),
                updated_at=_now(),
            )
            session.add(change)
            session.flush()
            for item in steps or []:
                session.add(
                    ChangeStepRecord(
                        id=str(uuid.uuid4()),
                        change_id=change.id,
                        sequence=int(item["sequence"]),
                        kind=str(item.get("kind") or "forward"),
                        tool_name=str(item["tool_name"]),
                        arguments=dict(item.get("arguments") or {}),
                        summary=str(item["summary"]),
                        host=item.get("host"),
                        status=str(item.get("status") or "pending"),
                        read_only=bool(item.get("read_only")),
                        created_at=_now(),
                    )
                )
            session.commit()
            session.refresh(change)
            return change

    def list_changes(
        self,
        *,
        workspace_id: str | None = None,
        status: str | None = None,
        limit: int = 100,
    ) -> list[ChangeRecord]:
        bounded = max(1, min(int(limit or 100), 500))
        with self._sf() as session:
            statement = select(ChangeRecord).order_by(
                ChangeRecord.created_at.desc(), ChangeRecord.id.desc()
            )
            if workspace_id:
                statement = statement.where(
                    ChangeRecord.workspace_id == workspace_id
                )
            if status:
                statement = statement.where(ChangeRecord.status == status)
            return list(session.scalars(statement.limit(bounded)))

    def get_change(self, change_id: str) -> ChangeRecord | None:
        with self._sf() as session:
            return session.get(ChangeRecord, change_id)

    def list_change_steps(
        self, change_id: str, *, kind: str | None = None
    ) -> list[ChangeStepRecord]:
        with self._sf() as session:
            statement = (
                select(ChangeStepRecord)
                .where(ChangeStepRecord.change_id == change_id)
                .order_by(ChangeStepRecord.sequence, ChangeStepRecord.created_at)
            )
            if kind:
                statement = statement.where(ChangeStepRecord.kind == kind)
            return list(session.scalars(statement))

    def list_change_steps_by_approvals(
        self, approval_ids: list[str]
    ) -> list[ChangeStepRecord]:
        if not approval_ids:
            return []
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ChangeStepRecord)
                    .where(ChangeStepRecord.approval_id.in_(approval_ids))
                    .order_by(ChangeStepRecord.created_at.desc())
                )
            )

    def get_change_step(self, step_id: str) -> ChangeStepRecord | None:
        with self._sf() as session:
            return session.get(ChangeStepRecord, step_id)

    def update_change(self, change_id: str, **fields: Any) -> ChangeRecord | None:
        with self._sf() as session:
            record = session.get(ChangeRecord, change_id)
            if record is None:
                return None
            for key, value in fields.items():
                if hasattr(record, key):
                    setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            session.refresh(record)
            return record

    def create_change_step(
        self, change_id: str, **fields: Any
    ) -> ChangeStepRecord:
        with self._sf() as session:
            record = ChangeStepRecord(
                id=str(uuid.uuid4()),
                change_id=change_id,
                created_at=_now(),
                **fields,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def delete_change_step(self, step_id: str) -> bool:
        with self._sf() as session:
            record = session.get(ChangeStepRecord, step_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def update_change_step(
        self, step_id: str, **fields: Any
    ) -> ChangeStepRecord | None:
        with self._sf() as session:
            record = session.get(ChangeStepRecord, step_id)
            if record is None:
                return None
            for key, value in fields.items():
                if hasattr(record, key):
                    setattr(record, key, value)
            session.commit()
            session.refresh(record)
            return record

    def delete_change(self, change_id: str) -> bool:
        with self._sf() as session:
            record = session.get(ChangeRecord, change_id)
            if record is None:
                return False
            for step in session.scalars(
                select(ChangeStepRecord).where(
                    ChangeStepRecord.change_id == change_id
                )
            ):
                session.delete(step)
            session.delete(record)
            session.commit()
            return True
