"""自定义工具与 MCP Server"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column

from core.db.base import (
    BIGINT_PK,
    EMBEDDING_DIM,
    JSON_TYPE,
    Base,
    EmbeddingVector,
    UTCDateTime,
)

class CustomToolRecord(Base):
    __tablename__ = "custom_tools"
    __table_args__ = (UniqueConstraint("name", name="uq_custom_tools_name"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    name: Mapped[str] = mapped_column(String(64))
    description: Mapped[str] = mapped_column(String(500))
    method: Mapped[str] = mapped_column(String(8))
    url: Mapped[str] = mapped_column(String(1000))
    headers_ciphertext: Mapped[str | None] = mapped_column(Text)
    input_schema: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    allowed_hosts: Mapped[list[str]] = mapped_column(JSON_TYPE, default=list)
    domain: Mapped[str | None] = mapped_column(String(64))
    tags: Mapped[list[str]] = mapped_column(JSON_TYPE, default=list)
    read_only: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    approval_mode: Mapped[str] = mapped_column(String(16), default="auto", nullable=False)
    timeout_seconds: Mapped[int] = mapped_column(Integer, default=15, nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    version: Mapped[str] = mapped_column(String(16), default="1.0", nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class McpServerRecord(Base):
    __tablename__ = "mcp_servers"
    __table_args__ = (UniqueConstraint("name", name="uq_mcp_servers_name"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    name: Mapped[str] = mapped_column(String(64))
    description: Mapped[str | None] = mapped_column(String(500))
    command: Mapped[str] = mapped_column(String(500))
    args: Mapped[list[str]] = mapped_column(JSON_TYPE, default=list)
    env_ciphertext: Mapped[str | None] = mapped_column(Text)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    approval_mode: Mapped[str] = mapped_column(String(16), default="auto", nullable=False)
    allowed_tools: Mapped[list[str]] = mapped_column(JSON_TYPE, default=list)
    trust_readonly_annotations: Mapped[bool] = mapped_column(
        Boolean, default=False, nullable=False
    )
    timeout_seconds: Mapped[int] = mapped_column(Integer, default=30, nullable=False)
    preset_id: Mapped[str | None] = mapped_column(String(64))
    workspace_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )
