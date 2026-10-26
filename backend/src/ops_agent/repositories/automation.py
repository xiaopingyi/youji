"""定时任务与通知渠道。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select

from core.db import (
    NotificationChannelRecord,
    RunRecord,
    ScheduledTaskRecord,
)
from ops_agent.repositories.base import _now


class AutomationRepositoryMixin:
    # ---------- notification channels ----------

    def create_notification_channel(
        self,
        *,
        name: str,
        kind: str,
        config_ciphertext: str,
        events: list[str],
        enabled: bool = True,
    ) -> NotificationChannelRecord:
        with self._sf() as session:
            record = NotificationChannelRecord(
                id=str(uuid.uuid4()),
                name=name,
                kind=kind,
                config_ciphertext=config_ciphertext,
                events=list(events),
                enabled=enabled,
            )
            session.add(record)
            session.commit()
            return record

    def list_notification_channels(self) -> list[NotificationChannelRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(NotificationChannelRecord).order_by(
                        NotificationChannelRecord.created_at
                    )
                )
            )

    def get_notification_channel(
        self, channel_id: str
    ) -> NotificationChannelRecord | None:
        with self._sf() as session:
            return session.get(NotificationChannelRecord, channel_id)

    def update_notification_channel(
        self, channel_id: str, **fields: Any
    ) -> NotificationChannelRecord | None:
        with self._sf() as session:
            record = session.get(NotificationChannelRecord, channel_id)
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_notification_channel(self, channel_id: str) -> bool:
        with self._sf() as session:
            record = session.get(NotificationChannelRecord, channel_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    # ---------- scheduled tasks ----------

    def create_scheduled_task(
        self,
        *,
        name: str,
        prompt: str,
        cron_expression: str,
        agent_id: str | None,
        agent_version_id: str | None,
        notification_channel_ids: list[str],
        enabled: bool,
        next_run_at: Any,
        workspace_id: str | None = None,
        project_alias: str | None = None,
    ) -> ScheduledTaskRecord:
        with self._sf() as session:
            record = ScheduledTaskRecord(
                id=str(uuid.uuid4()),
                name=name,
                prompt=prompt,
                cron_expression=cron_expression,
                agent_id=agent_id,
                agent_version_id=agent_version_id,
                workspace_id=workspace_id,
                project_alias=project_alias,
                notification_channel_ids=list(notification_channel_ids),
                enabled=enabled,
                next_run_at=next_run_at,
            )
            session.add(record)
            session.commit()
            return record

    def list_scheduled_tasks(self) -> list[ScheduledTaskRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ScheduledTaskRecord).order_by(
                        ScheduledTaskRecord.created_at
                    )
                )
            )

    def get_scheduled_task(self, task_id: str) -> ScheduledTaskRecord | None:
        with self._sf() as session:
            return session.get(ScheduledTaskRecord, task_id)

    def update_scheduled_task(
        self, task_id: str, **fields: Any
    ) -> ScheduledTaskRecord | None:
        with self._sf() as session:
            record = session.get(ScheduledTaskRecord, task_id)
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_scheduled_task(self, task_id: str) -> bool:
        with self._sf() as session:
            record = session.get(ScheduledTaskRecord, task_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def list_runs_by_scheduled_task(
        self, task_id: str, limit: int = 20
    ) -> list[RunRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(RunRecord)
                    .where(RunRecord.scheduled_task_id == task_id)
                    .order_by(RunRecord.created_at.desc())
                    .limit(limit)
                )
            )
