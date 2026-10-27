"""自动处置策略仓储。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select

from ops_agent.db.models import AutoRemediationPolicyRecord
from ops_agent.repositories.base import _now


class RemediationRepositoryMixin:
    def create_remediation_policy(self, **fields: Any) -> AutoRemediationPolicyRecord:
        with self._sf() as session:
            record = AutoRemediationPolicyRecord(
                id=str(uuid.uuid4()),
                created_at=_now(),
                updated_at=_now(),
                **fields,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def list_remediation_policies(
        self, *, workspace_id: str | None = None
    ) -> list[AutoRemediationPolicyRecord]:
        with self._sf() as session:
            statement = select(AutoRemediationPolicyRecord).order_by(
                AutoRemediationPolicyRecord.created_at,
                AutoRemediationPolicyRecord.id,
            )
            if workspace_id:
                statement = statement.where(
                    AutoRemediationPolicyRecord.workspace_id == workspace_id
                )
            return list(session.scalars(statement))

    def get_remediation_policy(
        self, policy_id: str
    ) -> AutoRemediationPolicyRecord | None:
        with self._sf() as session:
            return session.get(AutoRemediationPolicyRecord, policy_id)

    def update_remediation_policy(
        self, policy_id: str, **fields: Any
    ) -> AutoRemediationPolicyRecord | None:
        with self._sf() as session:
            record = session.get(AutoRemediationPolicyRecord, policy_id)
            if record is None:
                return None
            for key, value in fields.items():
                if hasattr(record, key):
                    setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            session.refresh(record)
            return record

    def delete_remediation_policy(self, policy_id: str) -> bool:
        with self._sf() as session:
            record = session.get(AutoRemediationPolicyRecord, policy_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True
