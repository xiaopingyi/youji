"""定时任务与通知渠道。"""

from __future__ import annotations

import uuid
from datetime import timedelta
from typing import Any

from sqlalchemy import delete, func, select

from core.db import (
    NotificationChannelRecord,
    NotificationDeliveryRecord,
    NotificationRouteRecord,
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

    # ---------- notification deliveries ----------

    def create_notification_delivery(
        self,
        *,
        channel_id: str,
        channel_name: str,
        kind: str,
        event: str,
        title: str,
        content: str = "",
        status: str,
        attempts: int,
        response_code: int | None = None,
        error: str | None = None,
        next_retry_at: Any = None,
    ) -> NotificationDeliveryRecord:
        with self._sf() as session:
            record = NotificationDeliveryRecord(
                id=str(uuid.uuid4()),
                channel_id=channel_id,
                channel_name=channel_name,
                kind=kind,
                event=event,
                title=title,
                content=content,
                status=status,
                attempts=attempts,
                response_code=response_code,
                error=error,
                next_retry_at=next_retry_at,
            )
            session.add(record)
            session.commit()
            return record

    def update_notification_delivery(
        self, delivery_id: str, **fields: Any
    ) -> NotificationDeliveryRecord | None:
        with self._sf() as session:
            record = session.get(NotificationDeliveryRecord, delivery_id)
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

    def get_notification_delivery(
        self, delivery_id: str
    ) -> NotificationDeliveryRecord | None:
        with self._sf() as session:
            return session.get(NotificationDeliveryRecord, delivery_id)

    def list_notification_deliveries(
        self, *, limit: int = 50, event: str | None = None
    ) -> list[NotificationDeliveryRecord]:
        with self._sf() as session:
            statement = select(NotificationDeliveryRecord)
            if event:
                statement = statement.where(
                    NotificationDeliveryRecord.event == event
                )
            statement = statement.order_by(
                NotificationDeliveryRecord.created_at.desc()
            ).limit(max(1, min(int(limit), 200)))
            return list(session.scalars(statement))

    def list_retryable_notification_deliveries(
        self, *, now: Any, limit: int = 20
    ) -> list[NotificationDeliveryRecord]:
        with self._sf() as session:
            statement = (
                select(NotificationDeliveryRecord)
                .where(NotificationDeliveryRecord.status == "failed")
                .where(NotificationDeliveryRecord.next_retry_at.is_not(None))
                .where(NotificationDeliveryRecord.next_retry_at <= now)
                .order_by(NotificationDeliveryRecord.next_retry_at)
                .limit(max(1, min(int(limit), 100)))
            )
            return list(session.scalars(statement))

    def prune_notification_deliveries(
        self,
        *,
        retention_days: int = 30,
        max_records: int = 500,
        now: Any = None,
    ) -> int:
        """投递记录保留：先按天数过期，再按条数截断（保留最新）。"""
        moment = now or _now()
        cutoff = moment - timedelta(days=max(1, int(retention_days)))
        with self._sf() as session:
            deleted = session.execute(
                delete(NotificationDeliveryRecord).where(
                    NotificationDeliveryRecord.created_at < cutoff
                )
            ).rowcount or 0
            total = session.scalar(
                select(func.count()).select_from(NotificationDeliveryRecord)
            ) or 0
            excess = int(total) - max(1, int(max_records))
            if excess > 0:
                stale_ids = list(
                    session.scalars(
                        select(NotificationDeliveryRecord.id)
                        .order_by(NotificationDeliveryRecord.created_at)
                        .limit(excess)
                    )
                )
                if stale_ids:
                    deleted += session.execute(
                        delete(NotificationDeliveryRecord).where(
                            NotificationDeliveryRecord.id.in_(stale_ids)
                        )
                    ).rowcount or 0
            session.commit()
            return int(deleted)

    # ---------- notification routes ----------

    def create_notification_route(
        self,
        *,
        name: str,
        workspace_id: str | None,
        server_id: str | None,
        events: list[str],
        min_severity: str,
        channel_ids: list[str],
        enabled: bool = True,
        metric_glob: str | None = None,
    ) -> NotificationRouteRecord:
        with self._sf() as session:
            record = NotificationRouteRecord(
                id=str(uuid.uuid4()),
                name=name,
                workspace_id=workspace_id,
                server_id=server_id,
                events=list(events),
                metric_glob=metric_glob,
                min_severity=min_severity,
                channel_ids=list(channel_ids),
                enabled=enabled,
            )
            session.add(record)
            session.commit()
            return record

    def list_notification_routes(self) -> list[NotificationRouteRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(NotificationRouteRecord).order_by(
                        NotificationRouteRecord.created_at
                    )
                )
            )

    def get_notification_route(
        self, route_id: str
    ) -> NotificationRouteRecord | None:
        with self._sf() as session:
            return session.get(NotificationRouteRecord, route_id)

    def update_notification_route(
        self, route_id: str, **fields: Any
    ) -> NotificationRouteRecord | None:
        with self._sf() as session:
            record = session.get(NotificationRouteRecord, route_id)
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_notification_route(self, route_id: str) -> bool:
        with self._sf() as session:
            record = session.get(NotificationRouteRecord, route_id)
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
