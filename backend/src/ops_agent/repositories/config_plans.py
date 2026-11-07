"""配置计划与计划密钥的数据访问。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select

from ops_agent.db.models.config_plans import (
    ConfigPlanRecord,
    ConfigPlanSecretRecord,
)
from ops_agent.repositories.base import _now


class ConfigPlanRepositoryMixin:
    def create_config_plan(
        self,
        *,
        title: str,
        operations: list[dict[str, Any]],
        plan: dict[str, Any],
        plan_hash: str,
        workspace_id: str | None = None,
        created_by: str = "local-user",
    ) -> ConfigPlanRecord:
        with self._sf() as session:
            record = ConfigPlanRecord(
                id=str(uuid.uuid4()),
                title=title,
                workspace_id=workspace_id,
                operations=list(operations),
                plan=plan,
                plan_hash=plan_hash,
                status=str(plan.get("status") or "draft"),
                created_by=created_by,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def get_config_plan(self, plan_id: str) -> ConfigPlanRecord | None:
        with self._sf() as session:
            return session.get(ConfigPlanRecord, plan_id)

    def list_config_plans(self, limit: int = 50) -> list[ConfigPlanRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ConfigPlanRecord)
                    .order_by(ConfigPlanRecord.created_at.desc())
                    .limit(max(1, min(limit, 200)))
                )
            )

    def update_config_plan(
        self,
        plan_id: str,
        *,
        status: str | None = None,
        plan: dict[str, Any] | None = None,
        approval_id: str | None = None,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        applied: bool = False,
    ) -> ConfigPlanRecord | None:
        with self._sf() as session:
            record = session.get(ConfigPlanRecord, plan_id)
            if record is None:
                return None
            if status is not None:
                record.status = status
            if plan is not None:
                record.plan = plan
            if approval_id is not None:
                record.approval_id = approval_id
            if result is not None:
                record.result = result
            if error is not None:
                record.error = error
            if applied:
                record.applied_at = _now()
            session.commit()
            session.refresh(record)
            return record

    def upsert_config_plan_secret(
        self, plan_id: str, secret_key: str, ciphertext: str
    ) -> ConfigPlanSecretRecord:
        with self._sf() as session:
            record = session.scalar(
                select(ConfigPlanSecretRecord).where(
                    ConfigPlanSecretRecord.plan_id == plan_id,
                    ConfigPlanSecretRecord.secret_key == secret_key,
                )
            )
            if record is None:
                record = ConfigPlanSecretRecord(
                    id=str(uuid.uuid4()),
                    plan_id=plan_id,
                    secret_key=secret_key,
                    ciphertext=ciphertext,
                )
                session.add(record)
            else:
                record.ciphertext = ciphertext
            session.commit()
            session.refresh(record)
            return record

    def list_config_plan_secrets(
        self, plan_id: str
    ) -> list[ConfigPlanSecretRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ConfigPlanSecretRecord).where(
                        ConfigPlanSecretRecord.plan_id == plan_id
                    )
                )
            )
