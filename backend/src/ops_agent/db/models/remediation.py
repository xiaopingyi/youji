"""自动处置策略：告警触发的受限自动修复。

默认 dry-run：只创建变更草稿等待人工审批；只有显式关闭 dry-run 且
打开 auto_approve 才会自动批准并执行。所有策略都必须定义回滚步骤。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import Boolean, Index, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from core.db.base import JSON_TYPE, Base, UTCDateTime


class AutoRemediationPolicyRecord(Base):
    __tablename__ = "auto_remediation_policies"
    __table_args__ = (
        Index("ix_auto_remediation_workspace", "workspace_id"),
        Index("ix_auto_remediation_rule", "rule_id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    rule_id: Mapped[str | None] = mapped_column(String(36))
    metric: Mapped[str | None] = mapped_column(String(64))
    server_id: Mapped[str | None] = mapped_column(String(64))
    tool_name: Mapped[str] = mapped_column(String(64), nullable=False)
    arguments: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    verify_tool_name: Mapped[str | None] = mapped_column(String(64))
    verify_arguments: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    rollback_tool_name: Mapped[str] = mapped_column(String(64), nullable=False)
    rollback_arguments: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    dry_run: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    auto_approve: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    max_attempts_per_hour: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    cooldown_minutes: Mapped[int] = mapped_column(Integer, default=30, nullable=False)
    allowed_start_hour: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    allowed_end_hour: Mapped[int] = mapped_column(Integer, default=24, nullable=False)
    consecutive_failures: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    disabled_reason: Mapped[str | None] = mapped_column(Text)
    last_triggered_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    last_change_id: Mapped[str | None] = mapped_column(String(36))
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )
