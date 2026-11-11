"""运维项目、任务、观测、证据与事件表。"""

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


class ProjectResourceRecord(Base):
    __tablename__ = "project_resources"
    __table_args__ = (
        UniqueConstraint(
            "workspace_id", "resource_type", "resource_id",
            name="uq_project_resources_member",
        ),
        Index("ix_project_resources_workspace", "workspace_id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    resource_type: Mapped[str] = mapped_column(String(16), default="server", nullable=False)
    resource_id: Mapped[str] = mapped_column(String(64), nullable=False)
    environment: Mapped[str | None] = mapped_column(String(64))
    role: Mapped[str | None] = mapped_column(String(64))
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class OpsJobRecord(Base):
    __tablename__ = "ops_jobs"
    __table_args__ = (
        Index("ix_ops_jobs_status", "status"),
        Index("ix_ops_jobs_workspace", "workspace_id"),
        UniqueConstraint(
            "workspace_id", "idempotency_key", name="uq_ops_jobs_idempotency"
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    workspace_id: Mapped[str | None] = mapped_column(String(36))
    job_type: Mapped[str] = mapped_column(String(32), nullable=False)
    scope_type: Mapped[str] = mapped_column(String(16), default="server", nullable=False)
    scope_id: Mapped[str | None] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(24), default="queued", nullable=False)
    progress: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    payload: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    result: Mapped[dict[str, Any] | None] = mapped_column(JSON_TYPE)
    error: Mapped[str | None] = mapped_column(Text)
    idempotency_key: Mapped[str | None] = mapped_column(String(128))
    created_by: Mapped[str] = mapped_column(String(64), default="local-user", nullable=False)
    attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    started_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    finished_at: Mapped[datetime | None] = mapped_column(UTCDateTime())


class OpsObservationBatchRecord(Base):
    __tablename__ = "ops_observation_batches"
    __table_args__ = (
        Index("ix_ops_batches_resource", "workspace_id", "resource_id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    resource_id: Mapped[str] = mapped_column(String(64), nullable=False)
    mode: Mapped[str] = mapped_column(String(16), default="quick", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="running", nullable=False)
    planned: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    succeeded: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    failed: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    skipped: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    coverage: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    error: Mapped[str | None] = mapped_column(Text)
    started_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    finished_at: Mapped[datetime | None] = mapped_column(UTCDateTime())


class OpsEvidenceRecord(Base):
    __tablename__ = "ops_evidence"
    __table_args__ = (
        Index("ix_ops_evidence_resource", "workspace_id", "resource_id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    resource_id: Mapped[str] = mapped_column(String(64), nullable=False)
    batch_id: Mapped[str | None] = mapped_column(String(36))
    source_type: Mapped[str] = mapped_column(String(32), default="collector", nullable=False)
    collector_id: Mapped[str] = mapped_column(String(64), nullable=False)
    content_redacted: Mapped[str] = mapped_column(Text, default="", nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    truncated: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    exit_code: Mapped[int | None] = mapped_column(Integer)
    content_hash: Mapped[str | None] = mapped_column(String(64))
    observed_at: Mapped[datetime] = mapped_column(UTCDateTime(), nullable=False)
    expires_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )


class OpsObservationRecord(Base):
    __tablename__ = "ops_observations"
    __table_args__ = (
        Index(
            "ix_ops_observations_lookup",
            "workspace_id", "resource_id", "category", "observed_at",
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    batch_id: Mapped[str] = mapped_column(String(36), nullable=False)
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    resource_id: Mapped[str] = mapped_column(String(64), nullable=False)
    category: Mapped[str] = mapped_column(String(32), nullable=False)
    fact_key: Mapped[str] = mapped_column(String(160), nullable=False)
    value: Mapped[Any] = mapped_column(JSON_TYPE)
    unit: Mapped[str | None] = mapped_column(String(32))
    origin: Mapped[str] = mapped_column(String(16), default="observed", nullable=False)
    collector_id: Mapped[str] = mapped_column(String(64), nullable=False)
    collector_version: Mapped[str] = mapped_column(String(32), default="1", nullable=False)
    observed_at: Mapped[datetime] = mapped_column(UTCDateTime(), nullable=False)
    received_at: Mapped[datetime] = mapped_column(UTCDateTime(), nullable=False)
    expires_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    evidence_id: Mapped[str | None] = mapped_column(String(36))
    collection_status: Mapped[str] = mapped_column(
        String(24), default="success", nullable=False
    )
    coverage: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    schema_version: Mapped[int] = mapped_column(Integer, default=1, nullable=False)


class OpsFactRecord(Base):
    __tablename__ = "ops_facts"
    __table_args__ = (
        UniqueConstraint(
            "workspace_id", "resource_id", "category", "fact_key",
            name="uq_ops_facts_key",
        ),
        Index("ix_ops_facts_resource", "workspace_id", "resource_id", "category"),
    )

    workspace_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    resource_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    category: Mapped[str] = mapped_column(String(32), primary_key=True)
    fact_key: Mapped[str] = mapped_column(String(160), primary_key=True)
    value: Mapped[Any] = mapped_column(JSON_TYPE)
    unit: Mapped[str | None] = mapped_column(String(32))
    origin: Mapped[str] = mapped_column(String(16), default="observed", nullable=False)
    collector_id: Mapped[str] = mapped_column(String(64), nullable=False)
    collector_version: Mapped[str] = mapped_column(String(32), default="1", nullable=False)
    observed_at: Mapped[datetime] = mapped_column(UTCDateTime(), nullable=False)
    received_at: Mapped[datetime] = mapped_column(UTCDateTime(), nullable=False)
    expires_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    evidence_id: Mapped[str | None] = mapped_column(String(36))
    collection_status: Mapped[str] = mapped_column(
        String(24), default="success", nullable=False
    )
    coverage: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    batch_id: Mapped[str] = mapped_column(String(36), nullable=False)
    schema_version: Mapped[int] = mapped_column(Integer, default=1, nullable=False)


class OpsOutboxRecord(Base):
    __tablename__ = "ops_outbox"
    __table_args__ = (
        Index("ix_ops_outbox_pending", "processed_at", "created_at"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    event_type: Mapped[str] = mapped_column(String(64), nullable=False)
    payload: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    last_error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    processed_at: Mapped[datetime | None] = mapped_column(UTCDateTime())


class OpsJobEffectRecord(Base):
    __tablename__ = "ops_job_effects"
    __table_args__ = (
        UniqueConstraint("event_id", "handler", name="uq_ops_job_effect"),
    )

    event_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    handler: Mapped[str] = mapped_column(String(64), primary_key=True)
    processed_at: Mapped[datetime] = mapped_column(UTCDateTime(), nullable=False)


class OpsResourceLockRecord(Base):
    __tablename__ = "ops_resource_locks"

    resource_key: Mapped[str] = mapped_column(String(255), primary_key=True)
    owner_token: Mapped[str] = mapped_column(String(64), nullable=False)
    version: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime(), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class UploadJobRecord(Base):
    """可续传上传任务：记录本地指纹、远端临时文件与已传偏移。"""

    __tablename__ = "upload_jobs"
    __table_args__ = (Index("ix_upload_jobs_host", "host", "status"),)

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    host: Mapped[str] = mapped_column(String(64), nullable=False)
    local_path: Mapped[str] = mapped_column(String(1000), nullable=False)
    remote_path: Mapped[str] = mapped_column(String(1000), nullable=False)
    temp_path: Mapped[str] = mapped_column(String(1000), nullable=False)
    total_bytes: Mapped[int] = mapped_column(Integer, nullable=False)
    mtime_ns: Mapped[int] = mapped_column(Integer, nullable=False)
    sha256: Mapped[str] = mapped_column(String(64), nullable=False)
    offset_bytes: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    status: Mapped[str] = mapped_column(
        String(16), default="pending", nullable=False
    )
    error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )
