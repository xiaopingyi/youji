"""文件备份规则、版本与操作记录。"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import (
    Boolean,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column

from core.db.base import JSON_TYPE, Base, UTCDateTime


class BackupRuleRecord(Base):
    __tablename__ = "backup_rules"
    __table_args__ = (
        Index("ix_backup_rules_scope", "scope", "priority"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    scope: Mapped[str] = mapped_column(String(16), default="global", nullable=False)
    workspace_id: Mapped[str | None] = mapped_column(String(36))
    server_id: Mapped[str | None] = mapped_column(String(64))
    path_glob: Mapped[str | None] = mapped_column(String(500))
    kind: Mapped[str] = mapped_column(String(16), default="auto", nullable=False)
    destination: Mapped[str] = mapped_column(String(16), default="auto", nullable=False)
    name_pattern: Mapped[str] = mapped_column(
        String(200),
        default="{filename}_bak{date}_v{version}",
        nullable=False,
    )
    max_size_bytes: Mapped[int] = mapped_column(
        Integer, default=200 * 1024 * 1024, nullable=False
    )
    retention_versions: Mapped[int] = mapped_column(Integer, default=10, nullable=False)
    retention_days: Mapped[int] = mapped_column(Integer, default=30, nullable=False)
    priority: Mapped[int] = mapped_column(Integer, default=100, nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    options: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class FileBackupRecord(Base):
    __tablename__ = "file_backups"
    __table_args__ = (
        Index("ix_file_backups_source", "workspace_id", "server_id", "source_path"),
        UniqueConstraint(
            "server_id", "source_path", "version",
            name="uq_file_backups_version",
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    server_id: Mapped[str] = mapped_column(String(64), nullable=False)
    source_path: Mapped[str] = mapped_column(String(1000), nullable=False)
    backup_path: Mapped[str] = mapped_column(String(1200), nullable=False)
    kind: Mapped[str] = mapped_column(String(16), default="text", nullable=False)
    destination: Mapped[str] = mapped_column(String(16), default="local", nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    rule_id: Mapped[str | None] = mapped_column(String(36))
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    pinned: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="verified", nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    expires_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    run_id: Mapped[str | None] = mapped_column(String(36))
    operation_id: Mapped[str | None] = mapped_column(String(36))


class FileOperationRecord(Base):
    __tablename__ = "file_operations"
    __table_args__ = (
        Index("ix_file_operations_source", "workspace_id", "server_id", "path"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    server_id: Mapped[str] = mapped_column(String(64), nullable=False)
    path: Mapped[str] = mapped_column(String(1000), nullable=False)
    operation: Mapped[str] = mapped_column(String(24), nullable=False)
    before_hash: Mapped[str | None] = mapped_column(String(64))
    after_hash: Mapped[str | None] = mapped_column(String(64))
    backup_id: Mapped[str | None] = mapped_column(String(36))
    approval_id: Mapped[str | None] = mapped_column(String(36))
    status: Mapped[str] = mapped_column(String(24), default="pending", nullable=False)
    error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    finished_at: Mapped[datetime | None] = mapped_column(UTCDateTime())


class BackupReservationRecord(Base):
    __tablename__ = "backup_reservations"
    __table_args__ = (
        Index("ix_backup_reservations_server", "server_id", "expires_at"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    server_id: Mapped[str] = mapped_column(String(64), nullable=False)
    path: Mapped[str] = mapped_column(String(1000), nullable=False)
    reserved_bytes: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    owner: Mapped[str] = mapped_column(String(64), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime(), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
