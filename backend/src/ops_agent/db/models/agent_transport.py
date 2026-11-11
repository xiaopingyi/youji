"""常驻被控端（Agent 插件）与命令任务队列。

被控端主动轮询后端领取任务，适用于只能反向出网、无法被 SSH 直连的机器。
令牌只保存 SHA-256 摘要；任务输出有长度上限，超时由后端与被控端双重约束。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import Boolean, ForeignKey, Index, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from core.db.base import JSON_TYPE, Base, UTCDateTime


class AgentEndpointRecord(Base):
    __tablename__ = "agent_endpoints"
    __table_args__ = (
        Index("ix_agent_endpoints_workspace", "workspace_id"),
        Index("ix_agent_endpoints_alias", "server_alias"),
        Index("ix_agent_endpoints_token", "token_hash"),
        Index("ix_agent_endpoints_enrollment", "enrollment_hash"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    server_alias: Mapped[str] = mapped_column(String(64), nullable=False)
    status: Mapped[str] = mapped_column(String(16), default="pending", nullable=False)
    token_hash: Mapped[str | None] = mapped_column(String(64))
    token_prefix: Mapped[str | None] = mapped_column(String(16))
    token_expires_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    enrollment_hash: Mapped[str | None] = mapped_column(String(64))
    enrollment_prefix: Mapped[str | None] = mapped_column(String(16))
    enrollment_expires_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    enrolled_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    hostname: Mapped[str | None] = mapped_column(String(255))
    agent_version: Mapped[str | None] = mapped_column(String(64))
    capabilities: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    last_seen_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class AgentJobRecord(Base):
    __tablename__ = "agent_jobs"
    __table_args__ = (
        Index("ix_agent_jobs_endpoint", "endpoint_id"),
        Index("ix_agent_jobs_status", "status"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    endpoint_id: Mapped[str] = mapped_column(
        ForeignKey("agent_endpoints.id", ondelete="CASCADE"), nullable=False
    )
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    server_alias: Mapped[str] = mapped_column(String(64), nullable=False)
    kind: Mapped[str] = mapped_column(
        String(16), default="command", nullable=False
    )
    session_key: Mapped[str | None] = mapped_column(String(64))
    command: Mapped[str] = mapped_column(Text, nullable=False)
    timeout_seconds: Mapped[int] = mapped_column(Integer, default=15, nullable=False)
    max_output_chars: Mapped[int] = mapped_column(
        Integer, default=20000, nullable=False
    )
    status: Mapped[str] = mapped_column(String(16), default="queued", nullable=False)
    # 文件上传等任务的服务端私有参数，不通过任务接口返回给被控端。
    payload: Mapped[dict[str, Any] | None] = mapped_column(JSON_TYPE)
    progress_bytes: Mapped[int] = mapped_column(
        Integer, default=0, nullable=False
    )
    exit_code: Mapped[int | None] = mapped_column(Integer)
    stdout: Mapped[str | None] = mapped_column(Text)
    partial_stdout: Mapped[str | None] = mapped_column(Text)
    stderr: Mapped[str | None] = mapped_column(Text)
    error: Mapped[str | None] = mapped_column(Text)
    truncated: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    claimed_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    finished_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    expires_at: Mapped[datetime | None] = mapped_column(UTCDateTime())


class AgentSessionRecord(Base):
    """被控端持久 shell 会话；服务端只记录会话标识与最近使用时间。"""

    __tablename__ = "agent_sessions"
    __table_args__ = (
        Index("ix_agent_sessions_endpoint", "endpoint_id", "status"),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    endpoint_id: Mapped[str] = mapped_column(
        ForeignKey("agent_endpoints.id", ondelete="CASCADE"), nullable=False
    )
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    server_alias: Mapped[str] = mapped_column(String(64), nullable=False)
    status: Mapped[str] = mapped_column(
        String(16), default="active", nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    last_used_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    closed_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
