"""服务器、接入节点、交互流程与连接链路"""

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

class ServerTargetRecord(Base):
    __tablename__ = "server_targets"
    __table_args__ = (UniqueConstraint("alias", name="uq_server_targets_alias"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    alias: Mapped[str] = mapped_column(String(64))
    name: Mapped[str] = mapped_column(String(200))
    group_name: Mapped[str | None] = mapped_column(String(100))
    description: Mapped[str | None] = mapped_column(String(500))
    config_alias: Mapped[str | None] = mapped_column(String(64))
    interaction_profile_id: Mapped[str | None] = mapped_column(String(36))
    interaction_vars: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    address: Mapped[str | None] = mapped_column(String(255))
    ssh_user: Mapped[str | None] = mapped_column(String(64))
    ssh_port: Mapped[int] = mapped_column(Integer, default=22, nullable=False)
    identity_file: Mapped[str | None] = mapped_column(String(500))
    auth_method: Mapped[str] = mapped_column(
        String(16), default="agent", nullable=False
    )
    password_ciphertext: Mapped[str | None] = mapped_column(Text)
    otp_credential_id: Mapped[str | None] = mapped_column(String(36))
    otp_mode: Mapped[str] = mapped_column(
        String(16), default="interactive", nullable=False
    )
    jump_target_id: Mapped[str | None] = mapped_column(String(36))
    jump_only: Mapped[bool] = mapped_column(
        Boolean, default=False, nullable=False
    )
    compat_mode: Mapped[str] = mapped_column(
        String(16), default="native", nullable=False
    )
    compat_menu_pattern: Mapped[str] = mapped_column(
        String(200), default="OTP", nullable=False
    )
    compat_menu_choice: Mapped[str] = mapped_column(
        String(100), default="1", nullable=False
    )
    compat_otp_pattern: Mapped[str] = mapped_column(
        String(200), default="OTP", nullable=False
    )
    compat_tssh_path: Mapped[str | None] = mapped_column(String(500))
    compat_post_steps: Mapped[str | None] = mapped_column(Text)
    compat_user: Mapped[str | None] = mapped_column(String(64))
    compat_password_ciphertext: Mapped[str | None] = mapped_column(Text)
    restartable_services: Mapped[list[str]] = mapped_column(JSON_TYPE, default=list)
    read_roots: Mapped[list[str]] = mapped_column(JSON_TYPE, default=list)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    last_tested_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    last_test_ok: Mapped[bool | None] = mapped_column(Boolean)
    last_test_error: Mapped[str | None] = mapped_column(String(500))
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class AccessNodeRecord(Base):
    __tablename__ = "access_nodes"
    __table_args__ = (UniqueConstraint("name", name="uq_access_nodes_name"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    kind: Mapped[str] = mapped_column(
        String(16), default="jump", nullable=False
    )
    group_name: Mapped[str | None] = mapped_column(String(100))
    description: Mapped[str | None] = mapped_column(String(500))
    config_alias: Mapped[str | None] = mapped_column(String(64))
    address: Mapped[str | None] = mapped_column(String(255))
    ssh_user: Mapped[str | None] = mapped_column(String(64))
    ssh_port: Mapped[int] = mapped_column(Integer, default=22, nullable=False)
    identity_file: Mapped[str | None] = mapped_column(String(500))
    auth_method: Mapped[str] = mapped_column(
        String(16), default="agent", nullable=False
    )
    password_ciphertext: Mapped[str | None] = mapped_column(Text)
    otp_credential_id: Mapped[str | None] = mapped_column(String(36))
    flow: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class InteractionProfileRecord(Base):
    __tablename__ = "interaction_profiles"
    __table_args__ = (
        UniqueConstraint("name", name="uq_interaction_profiles_name"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    description: Mapped[str | None] = mapped_column(String(500))
    steps: Mapped[str] = mapped_column(Text, default="")
    timeout_seconds: Mapped[int] = mapped_column(Integer, default=12, nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class ConnectionLinkRecord(Base):
    __tablename__ = "connection_links"
    __table_args__ = (UniqueConstraint("name", name="uq_connection_links_name"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    description: Mapped[str | None] = mapped_column(String(500))
    group_name: Mapped[str | None] = mapped_column(String(100))
    target_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("server_targets.id", ondelete="CASCADE"),
        index=True,
    )
    node_ids: Mapped[list[str]] = mapped_column(JSON_TYPE, default=list)
    resource_strategy: Mapped[str] = mapped_column(
        String(16), default="match", nullable=False
    )
    resource_value: Mapped[str | None] = mapped_column(String(255))
    resource_pattern: Mapped[str] = mapped_column(
        String(200), default="退出", nullable=False
    )
    expected_address: Mapped[str | None] = mapped_column(String(255))
    account_prompt: Mapped[str] = mapped_column(
        String(200), default="账户:", nullable=False
    )
    password_prompt: Mapped[str] = mapped_column(
        String(200), default="密码:", nullable=False
    )
    is_default: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )
