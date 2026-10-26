"""命令执行策略规则。"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import Boolean, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from core.db.base import JSON_TYPE, Base, UTCDateTime


class CommandPolicyRuleRecord(Base):
    __tablename__ = "command_policy_rules"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    description: Mapped[str | None] = mapped_column(Text)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    effect: Mapped[str] = mapped_column(String(8), nullable=False)
    tools: Mapped[list[str] | None] = mapped_column(JSON_TYPE, nullable=True)
    host_scope: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict, nullable=False)
    matcher: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict, nullable=False)
    matcher_version: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    reason: Mapped[str] = mapped_column(String(300), nullable=False)
    version: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    created_by: Mapped[str] = mapped_column(String(64), default="local-user", nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )
