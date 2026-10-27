"""监控指标、告警规则与告警实例。"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import (
    Boolean,
    Float,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column

from core.db.base import JSON_TYPE, Base, UTCDateTime


class MetricSampleRecord(Base):
    __tablename__ = "metric_samples"
    __table_args__ = (
        Index(
            "ix_metric_samples_series",
            "workspace_id",
            "server_id",
            "metric",
            "observed_at",
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    server_id: Mapped[str] = mapped_column(String(64), nullable=False)
    metric: Mapped[str] = mapped_column(String(64), nullable=False)
    dimensions: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    value: Mapped[float] = mapped_column(Float, nullable=False)
    unit: Mapped[str | None] = mapped_column(String(16))
    source: Mapped[str] = mapped_column(String(16), default="ssh", nullable=False)
    observed_at: Mapped[datetime] = mapped_column(UTCDateTime(), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )


class MetricRollupRecord(Base):
    __tablename__ = "metric_rollups"
    __table_args__ = (
        UniqueConstraint(
            "workspace_id",
            "server_id",
            "metric",
            "dimensions_key",
            "bucket",
            "bucket_start",
            name="uq_metric_rollups_series",
        ),
        Index(
            "ix_metric_rollups_series",
            "workspace_id",
            "server_id",
            "metric",
            "bucket",
            "bucket_start",
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    server_id: Mapped[str] = mapped_column(String(64), nullable=False)
    metric: Mapped[str] = mapped_column(String(64), nullable=False)
    dimensions: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    dimensions_key: Mapped[str] = mapped_column(String(300), default="{}", nullable=False)
    bucket: Mapped[str] = mapped_column(String(8), default="hour", nullable=False)
    bucket_start: Mapped[datetime] = mapped_column(UTCDateTime(), nullable=False)
    value_avg: Mapped[float] = mapped_column(Float, nullable=False)
    value_min: Mapped[float] = mapped_column(Float, nullable=False)
    value_max: Mapped[float] = mapped_column(Float, nullable=False)
    sample_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    unit: Mapped[str | None] = mapped_column(String(16))
    source: Mapped[str] = mapped_column(String(16), default="ssh", nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class AlertRuleRecord(Base):
    __tablename__ = "alert_rules"
    __table_args__ = (
        Index("ix_alert_rules_metric", "metric", "enabled"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    workspace_id: Mapped[str | None] = mapped_column(String(36))
    server_id: Mapped[str | None] = mapped_column(String(64))
    path_glob: Mapped[str | None] = mapped_column(String(500))
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    metric: Mapped[str] = mapped_column(String(64), nullable=False)
    comparator: Mapped[str] = mapped_column(String(8), default=">", nullable=False)
    threshold: Mapped[float] = mapped_column(Float, nullable=False)
    recovery_threshold: Mapped[float | None] = mapped_column(Float)
    consecutive: Mapped[int] = mapped_column(Integer, default=3, nullable=False)
    severity: Mapped[str] = mapped_column(String(16), default="warning", nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    builtin: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class AlertInstanceRecord(Base):
    __tablename__ = "alert_instances"
    __table_args__ = (
        UniqueConstraint(
            "workspace_id", "fingerprint", name="uq_alert_instances_fingerprint"
        ),
        Index("ix_alert_instances_server", "workspace_id", "server_id", "condition_state"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    server_id: Mapped[str] = mapped_column(String(64), nullable=False)
    rule_id: Mapped[str] = mapped_column(String(36), nullable=False)
    fingerprint: Mapped[str] = mapped_column(String(128), nullable=False)
    metric: Mapped[str] = mapped_column(String(64), nullable=False)
    dimensions: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    severity: Mapped[str] = mapped_column(String(16), default="warning", nullable=False)
    condition_state: Mapped[str] = mapped_column(
        String(16), default="firing", nullable=False
    )
    workflow_state: Mapped[str] = mapped_column(
        String(16), default="open", nullable=False
    )
    value: Mapped[float | None] = mapped_column(Float)
    threshold: Mapped[float] = mapped_column(Float, nullable=False)
    first_fired_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    last_fired_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    last_value_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    recovered_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    last_notified_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    notification_count: Mapped[int] = mapped_column(
        Integer, default=0, nullable=False
    )
    diagnostic_run_id: Mapped[str | None] = mapped_column(String(36))
    last_diagnosed_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    escalation_level: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    last_escalated_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class MonitorSourceRecord(Base):
    """外部监控数据源（当前支持 Prometheus 即时查询）。"""

    __tablename__ = "monitor_sources"
    __table_args__ = (Index("ix_monitor_sources_workspace", "workspace_id"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    kind: Mapped[str] = mapped_column(String(16), default="prometheus", nullable=False)
    base_url: Mapped[str] = mapped_column(String(500), nullable=False)
    token_ciphertext: Mapped[str | None] = mapped_column(Text)
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    # metric key -> PromQL，指标 key 与告警规则里的 metric 对齐
    queries: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    # Prometheus instance 标签 -> 服务器别名；为空时按服务器地址匹配
    instance_map: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    last_status: Mapped[str | None] = mapped_column(String(16))
    last_error: Mapped[str | None] = mapped_column(Text)
    last_checked_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class AlertEscalationRuleRecord(Base):
    """告警升级策略：firing 后 N 分钟仍未确认，把通知升级到指定渠道。"""

    __tablename__ = "alert_escalation_rules"
    __table_args__ = (Index("ix_alert_escalation_scope", "workspace_id"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    # 为空表示全局策略；项目级策略覆盖全局（多档升级可以建多行）
    workspace_id: Mapped[str | None] = mapped_column(String(36))
    after_minutes: Mapped[int] = mapped_column(Integer, default=15, nullable=False)
    channel_ids: Mapped[list[str]] = mapped_column(JSON_TYPE, default=list)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )
