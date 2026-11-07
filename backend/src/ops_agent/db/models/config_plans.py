"""自然语言配置计划：草稿、审批状态与加密密钥。"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import Index, String, Text, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from core.db.base import JSON_TYPE, Base, UTCDateTime


class ConfigPlanRecord(Base):
    __tablename__ = "config_plans"
    __table_args__ = (
        Index("ix_config_plans_status", "status"),
        Index("ix_config_plans_workspace", "workspace_id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    workspace_id: Mapped[str | None] = mapped_column(String(36))
    operations: Mapped[list[dict[str, Any]]] = mapped_column(JSON_TYPE, default=list)
    plan: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    plan_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="draft", nullable=False)
    approval_id: Mapped[str | None] = mapped_column(String(36))
    result: Mapped[dict[str, Any] | None] = mapped_column(JSON_TYPE)
    error: Mapped[str | None] = mapped_column(Text)
    created_by: Mapped[str] = mapped_column(
        String(64), default="local-user", nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )
    applied_at: Mapped[datetime | None] = mapped_column(UTCDateTime())


class ConfigPlanSecretRecord(Base):
    __tablename__ = "config_plan_secrets"
    __table_args__ = (
        UniqueConstraint(
            "plan_id", "secret_key", name="uq_config_plan_secrets_key"
        ),
        Index("ix_config_plan_secrets_plan", "plan_id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    plan_id: Mapped[str] = mapped_column(String(36), nullable=False)
    secret_key: Mapped[str] = mapped_column(String(100), nullable=False)
    ciphertext: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )
