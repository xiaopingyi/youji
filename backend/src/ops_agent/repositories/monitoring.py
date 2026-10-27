"""监控指标、告警规则与实例仓储。"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import delete, func, select, update

from core.db.models import RunRecord

from ops_agent.db.models import (
    AlertEscalationRuleRecord,
    AlertInstanceRecord,
    AlertRuleRecord,
    MetricRollupRecord,
    MetricSampleRecord,
    MonitorSourceRecord,
)
from ops_agent.repositories.base import _now

ACTIVE_CONDITION_STATES = ("firing", "unknown")
CLOSED_WORKFLOW_STATES = ("resolved", "suppressed")


class MonitoringRepositoryMixin:
    # ---------- rules ----------

    def list_alert_rules(
        self, *, enabled_only: bool = True, workspace_id: str | None = None
    ) -> list[AlertRuleRecord]:
        with self._sf() as session:
            query = select(AlertRuleRecord).order_by(
                AlertRuleRecord.created_at, AlertRuleRecord.id
            )
            if enabled_only:
                query = query.where(AlertRuleRecord.enabled.is_(True))
            if workspace_id is not None:
                query = query.where(
                    (AlertRuleRecord.workspace_id.is_(None))
                    | (AlertRuleRecord.workspace_id == workspace_id)
                )
            return list(session.scalars(query))

    def create_alert_rule(self, **fields: Any) -> AlertRuleRecord:
        with self._sf() as session:
            record = AlertRuleRecord(id=str(uuid.uuid4()), **fields)
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def get_alert_rule(self, rule_id: str) -> AlertRuleRecord | None:
        with self._sf() as session:
            return session.get(AlertRuleRecord, rule_id)

    def update_alert_rule(
        self, rule_id: str, **fields: Any
    ) -> AlertRuleRecord | None:
        with self._sf() as session:
            record = session.get(AlertRuleRecord, rule_id)
            if record is None:
                return None
            for key, value in fields.items():
                if hasattr(record, key):
                    setattr(record, key, value)
            session.commit()
            session.refresh(record)
            return record

    def delete_alert_rule(self, rule_id: str) -> bool:
        with self._sf() as session:
            record = session.get(AlertRuleRecord, rule_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def delete_alert_rules(
        self, *, workspace_id: str | None, builtin: bool = False
    ) -> int:
        with self._sf() as session:
            query = delete(AlertRuleRecord).where(
                AlertRuleRecord.workspace_id == workspace_id
            )
            if builtin is False:
                query = query.where(AlertRuleRecord.builtin.is_(False))
            result = session.execute(query)
            session.commit()
            return max(0, int(result.rowcount or 0))

    # ---------- samples ----------

    def add_metric_samples(self, samples: list[dict[str, Any]]) -> None:
        if not samples:
            return
        with self._sf() as session:
            session.add_all(
                MetricSampleRecord(id=str(uuid.uuid4()), **item) for item in samples
            )
            session.commit()

    def list_metric_samples(
        self,
        *,
        workspace_id: str,
        server_id: str,
        metric: str,
        limit: int = 50,
    ) -> list[MetricSampleRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(MetricSampleRecord)
                    .where(
                        MetricSampleRecord.workspace_id == workspace_id,
                        MetricSampleRecord.server_id == server_id,
                        MetricSampleRecord.metric == metric,
                    )
                    .order_by(MetricSampleRecord.observed_at.desc())
                    .limit(max(1, limit))
                )
            )

    def recent_metric_samples(
        self,
        *,
        workspace_id: str,
        server_id: str,
        limit: int = 500,
    ) -> list[MetricSampleRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(MetricSampleRecord)
                    .where(
                        MetricSampleRecord.workspace_id == workspace_id,
                        MetricSampleRecord.server_id == server_id,
                    )
                    .order_by(MetricSampleRecord.observed_at.desc())
                    .limit(max(1, limit))
                )
            )

    def latest_sample_at(self, workspace_id: str, server_id: str) -> Any:
        with self._sf() as session:
            return session.scalar(
                select(func.max(MetricSampleRecord.observed_at)).where(
                    MetricSampleRecord.workspace_id == workspace_id,
                    MetricSampleRecord.server_id == server_id,
                )
            )

    def list_metric_samples_between(
        self,
        *,
        start: datetime,
        end: datetime,
        limit: int = 200_000,
    ) -> list[MetricSampleRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(MetricSampleRecord)
                    .where(
                        MetricSampleRecord.observed_at >= start,
                        MetricSampleRecord.observed_at < end,
                    )
                    .order_by(MetricSampleRecord.observed_at)
                    .limit(max(1, limit))
                )
            )

    # ---------- rollups ----------

    def replace_metric_rollups(
        self,
        *,
        bucket: str,
        start: datetime,
        end: datetime,
        rows: list[dict[str, Any]],
    ) -> None:
        """重算一个窗口内的聚合；先删后插，保证重复执行幂等。"""
        with self._sf() as session:
            session.execute(
                delete(MetricRollupRecord).where(
                    MetricRollupRecord.bucket == bucket,
                    MetricRollupRecord.bucket_start >= start,
                    MetricRollupRecord.bucket_start < end,
                )
            )
            session.add_all(
                MetricRollupRecord(id=str(uuid.uuid4()), **item) for item in rows
            )
            session.commit()

    def list_metric_rollups_between(
        self,
        *,
        start: datetime,
        end: datetime,
        bucket: str | None = None,
        limit: int = 200_000,
    ) -> list[MetricRollupRecord]:
        with self._sf() as session:
            query = select(MetricRollupRecord).where(
                MetricRollupRecord.bucket_start >= start,
                MetricRollupRecord.bucket_start < end,
            )
            if bucket is not None:
                query = query.where(MetricRollupRecord.bucket == bucket)
            return list(
                session.scalars(
                    query.order_by(MetricRollupRecord.bucket_start).limit(max(1, limit))
                )
            )

    def query_metric_rollups(
        self,
        *,
        workspace_id: str,
        server_id: str,
        metric: str,
        bucket: str,
        start: datetime,
        end: datetime,
        limit: int = 5000,
    ) -> list[MetricRollupRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(MetricRollupRecord)
                    .where(
                        MetricRollupRecord.workspace_id == workspace_id,
                        MetricRollupRecord.server_id == server_id,
                        MetricRollupRecord.metric == metric,
                        MetricRollupRecord.bucket == bucket,
                        MetricRollupRecord.bucket_start >= start,
                        MetricRollupRecord.bucket_start < end,
                    )
                    .order_by(MetricRollupRecord.bucket_start)
                    .limit(max(1, limit))
                )
            )

    def prune_metric_data(
        self,
        *,
        raw_before: datetime,
        hourly_before: datetime,
        daily_before: datetime,
    ) -> dict[str, int]:
        with self._sf() as session:
            raw = session.execute(
                delete(MetricSampleRecord).where(
                    MetricSampleRecord.observed_at < raw_before
                )
            ).rowcount
            hourly = session.execute(
                delete(MetricRollupRecord).where(
                    MetricRollupRecord.bucket == "hour",
                    MetricRollupRecord.bucket_start < hourly_before,
                )
            ).rowcount
            daily = session.execute(
                delete(MetricRollupRecord).where(
                    MetricRollupRecord.bucket == "day",
                    MetricRollupRecord.bucket_start < daily_before,
                )
            ).rowcount
            session.commit()
        return {
            "raw": max(0, int(raw or 0)),
            "hourly": max(0, int(hourly or 0)),
            "daily": max(0, int(daily or 0)),
        }

    # ---------- alerts ----------

    def get_alert_by_fingerprint(
        self, workspace_id: str, fingerprint: str
    ) -> AlertInstanceRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(AlertInstanceRecord).where(
                    AlertInstanceRecord.workspace_id == workspace_id,
                    AlertInstanceRecord.fingerprint == fingerprint,
                )
            )

    def create_alert_instance(self, **fields: Any) -> AlertInstanceRecord:
        with self._sf() as session:
            record = AlertInstanceRecord(id=str(uuid.uuid4()), **fields)
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def update_alert_instance(
        self, alert_id: str, **fields: Any
    ) -> AlertInstanceRecord | None:
        with self._sf() as session:
            record = session.get(AlertInstanceRecord, alert_id)
            if record is None:
                return None
            for key, value in fields.items():
                if hasattr(record, key):
                    setattr(record, key, value)
            session.commit()
            session.refresh(record)
            return record

    def list_alert_instances(
        self,
        *,
        workspace_id: str,
        server_id: str | None = None,
        active_only: bool = False,
        limit: int = 200,
    ) -> list[AlertInstanceRecord]:
        with self._sf() as session:
            query = select(AlertInstanceRecord).where(
                AlertInstanceRecord.workspace_id == workspace_id
            )
            if server_id is not None:
                query = query.where(AlertInstanceRecord.server_id == server_id)
            if active_only:
                query = query.where(
                    AlertInstanceRecord.condition_state.in_(ACTIVE_CONDITION_STATES),
                    AlertInstanceRecord.workflow_state.notin_(CLOSED_WORKFLOW_STATES),
                )
            return list(
                session.scalars(
                    query.order_by(
                        AlertInstanceRecord.last_fired_at.desc(),
                        AlertInstanceRecord.created_at.desc(),
                    ).limit(max(1, limit))
                )
            )

    def get_alert_instance(self, alert_id: str) -> AlertInstanceRecord | None:
        with self._sf() as session:
            return session.get(AlertInstanceRecord, alert_id)

    def acknowledge_alert(self, alert_id: str) -> AlertInstanceRecord | None:
        with self._sf() as session:
            record = session.get(AlertInstanceRecord, alert_id)
            if record is None:
                return None
            record.workflow_state = "acknowledged"
            session.commit()
            session.refresh(record)
            return record

    def update_alert_workflow(
        self, alert_id: str, state: str
    ) -> AlertInstanceRecord | None:
        with self._sf() as session:
            record = session.get(AlertInstanceRecord, alert_id)
            if record is None:
                return None
            record.workflow_state = state
            session.commit()
            session.refresh(record)
            return record

    def count_active_alerts(
        self, workspace_id: str, server_id: str | None = None
    ) -> int:
        with self._sf() as session:
            query = select(func.count()).select_from(AlertInstanceRecord).where(
                AlertInstanceRecord.workspace_id == workspace_id,
                AlertInstanceRecord.condition_state.in_(ACTIVE_CONDITION_STATES),
                AlertInstanceRecord.workflow_state.notin_(CLOSED_WORKFLOW_STATES),
            )
            if server_id is not None:
                query = query.where(AlertInstanceRecord.server_id == server_id)
            return int(session.scalar(query) or 0)

    def mark_alert_notified(self, alert_id: str) -> None:
        with self._sf() as session:
            session.execute(
                update(AlertInstanceRecord)
                .where(AlertInstanceRecord.id == alert_id)
                .values(
                    last_notified_at=_now(),
                    notification_count=AlertInstanceRecord.notification_count + 1,
                )
            )
            session.commit()

    # ---------- monitor sources ----------

    def create_monitor_source(
        self,
        *,
        name: str,
        kind: str,
        base_url: str,
        workspace_id: str,
        token_ciphertext: str | None,
        queries: dict[str, Any],
        instance_map: dict[str, Any],
        enabled: bool = True,
    ) -> MonitorSourceRecord:
        with self._sf() as session:
            record = MonitorSourceRecord(
                id=str(uuid.uuid4()),
                name=name,
                kind=kind,
                base_url=base_url,
                workspace_id=workspace_id,
                token_ciphertext=token_ciphertext,
                queries=dict(queries),
                instance_map=dict(instance_map),
                enabled=enabled,
            )
            session.add(record)
            session.commit()
            return record

    def list_monitor_sources(
        self, *, workspace_id: str | None = None, enabled_only: bool = False
    ) -> list[MonitorSourceRecord]:
        with self._sf() as session:
            statement = select(MonitorSourceRecord).order_by(
                MonitorSourceRecord.created_at
            )
            if workspace_id:
                statement = statement.where(
                    MonitorSourceRecord.workspace_id == workspace_id
                )
            if enabled_only:
                statement = statement.where(MonitorSourceRecord.enabled.is_(True))
            return list(session.scalars(statement))

    def get_monitor_source(self, source_id: str) -> MonitorSourceRecord | None:
        with self._sf() as session:
            return session.get(MonitorSourceRecord, source_id)

    def update_monitor_source(
        self, source_id: str, **fields: Any
    ) -> MonitorSourceRecord | None:
        with self._sf() as session:
            record = session.get(MonitorSourceRecord, source_id)
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_monitor_source(self, source_id: str) -> bool:
        with self._sf() as session:
            record = session.get(MonitorSourceRecord, source_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def mark_monitor_source(
        self,
        source_id: str,
        *,
        status: str,
        error: str | None = None,
        checked_at: Any = None,
    ) -> None:
        with self._sf() as session:
            session.execute(
                update(MonitorSourceRecord)
                .where(MonitorSourceRecord.id == source_id)
                .values(
                    last_status=status,
                    last_error=error,
                    last_checked_at=checked_at or _now(),
                    updated_at=_now(),
                )
            )
            session.commit()

    # ---------- 告警升级策略 ----------

    def create_alert_escalation_rule(
        self,
        *,
        name: str,
        workspace_id: str | None,
        after_minutes: int,
        channel_ids: list[str],
        enabled: bool = True,
    ) -> AlertEscalationRuleRecord:
        with self._sf() as session:
            record = AlertEscalationRuleRecord(
                id=str(uuid.uuid4()),
                name=name,
                workspace_id=workspace_id,
                after_minutes=after_minutes,
                channel_ids=list(channel_ids),
                enabled=enabled,
            )
            session.add(record)
            session.commit()
            return record

    def list_alert_escalation_rules(
        self, *, workspace_id: str | None = None, enabled_only: bool = False
    ) -> list[AlertEscalationRuleRecord]:
        with self._sf() as session:
            statement = select(AlertEscalationRuleRecord)
            if workspace_id is not None:
                statement = statement.where(
                    AlertEscalationRuleRecord.workspace_id == workspace_id
                )
            if enabled_only:
                statement = statement.where(
                    AlertEscalationRuleRecord.enabled.is_(True)
                )
            statement = statement.order_by(AlertEscalationRuleRecord.after_minutes)
            return list(session.scalars(statement))

    def get_alert_escalation_rule(
        self, rule_id: str
    ) -> AlertEscalationRuleRecord | None:
        with self._sf() as session:
            return session.get(AlertEscalationRuleRecord, rule_id)

    def update_alert_escalation_rule(
        self, rule_id: str, **fields: Any
    ) -> AlertEscalationRuleRecord | None:
        with self._sf() as session:
            record = session.get(AlertEscalationRuleRecord, rule_id)
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_alert_escalation_rule(self, rule_id: str) -> bool:
        with self._sf() as session:
            record = session.get(AlertEscalationRuleRecord, rule_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def list_alerts_for_escalation(
        self, *, limit: int = 500
    ) -> list[AlertInstanceRecord]:
        """跨项目取所有处于 firing 且仍未被确认的告警。"""
        with self._sf() as session:
            return list(
                session.scalars(
                    select(AlertInstanceRecord)
                    .where(AlertInstanceRecord.condition_state == "firing")
                    .where(AlertInstanceRecord.workflow_state == "open")
                    .order_by(AlertInstanceRecord.last_fired_at)
                    .limit(max(1, limit))
                )
            )

    def find_active_alert_diagnostic(
        self, *, workspace_id: str, server_id: str, since: Any
    ) -> RunRecord | None:
        """同一服务器在冷却窗口内已有排队/运行中的排查 Run 时复用它。"""
        with self._sf() as session:
            statement = (
                select(AlertInstanceRecord.diagnostic_run_id)
                .where(
                    AlertInstanceRecord.workspace_id == workspace_id,
                    AlertInstanceRecord.server_id == server_id,
                    AlertInstanceRecord.diagnostic_run_id.is_not(None),
                    AlertInstanceRecord.last_diagnosed_at.is_not(None),
                    AlertInstanceRecord.last_diagnosed_at >= since,
                )
                .order_by(AlertInstanceRecord.last_diagnosed_at.desc())
                .limit(5)
            )
            for run_id in session.scalars(statement):
                run = session.get(RunRecord, run_id)
                if run is not None and run.status in (
                    "queued",
                    "running",
                    "waiting_approval",
                    "waiting_client_tool",
                ):
                    return run
        return None
