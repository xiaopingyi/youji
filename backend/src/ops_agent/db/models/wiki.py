"""Server Wiki：页面、版本与人工备注。"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import (
    Boolean,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column

from core.db.base import BIGINT_PK, JSON_TYPE, Base, EmbeddingVector, UTCDateTime


class WikiPageRecord(Base):
    __tablename__ = "wiki_pages"
    __table_args__ = (
        UniqueConstraint(
            "workspace_id", "scope_type", "scope_id", "category",
            name="uq_wiki_pages_scope",
        ),
        Index("ix_wiki_pages_workspace", "workspace_id", "scope_type"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    scope_type: Mapped[str] = mapped_column(String(16), nullable=False)
    scope_id: Mapped[str] = mapped_column(String(64), nullable=False)
    category: Mapped[str] = mapped_column(String(32), nullable=False)
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    content_md: Mapped[str] = mapped_column(Text, default="", nullable=False)
    content_json: Mapped[dict[str, Any]] = mapped_column(JSON_TYPE, default=dict)
    content_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    current_version: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    freshness_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class WikiChunkRecord(Base):
    __tablename__ = "wiki_chunks"
    __table_args__ = (
        UniqueConstraint("page_id", "seq", name="uq_wiki_chunks_page_seq"),
        Index("ix_wiki_chunks_workspace", "workspace_id"),
    )

    id: Mapped[int] = mapped_column(BIGINT_PK, primary_key=True, autoincrement=True)
    page_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("wiki_pages.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    workspace_id: Mapped[str] = mapped_column(String(36), nullable=False)
    seq: Mapped[int] = mapped_column(Integer, nullable=False)
    heading: Mapped[str] = mapped_column(String(200), default="", nullable=False)
    content: Mapped[str] = mapped_column(Text, default="", nullable=False)
    content_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    embedding: Mapped[list[float] | None] = mapped_column(
        EmbeddingVector(), nullable=True
    )
    embedding_model_key: Mapped[str | None] = mapped_column(String(200))
    embedding_status: Mapped[str] = mapped_column(
        String(16), default="pending", nullable=False
    )
    embedding_attempts: Mapped[int] = mapped_column(
        Integer, default=0, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class WikiVersionRecord(Base):
    __tablename__ = "wiki_versions"
    __table_args__ = (
        UniqueConstraint("page_id", "version", name="uq_wiki_versions_page_version"),
        Index("ix_wiki_versions_page", "page_id", "version"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    page_id: Mapped[str] = mapped_column(String(36), nullable=False)
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    content_md: Mapped[str] = mapped_column(Text, default="", nullable=False)
    content_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    change_kind: Mapped[str] = mapped_column(String(16), default="refresh", nullable=False)
    pinned: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )


class WikiNoteRecord(Base):
    __tablename__ = "wiki_notes"
    __table_args__ = (UniqueConstraint("page_id", name="uq_wiki_notes_page"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    page_id: Mapped[str] = mapped_column(String(36), nullable=False)
    content_md: Mapped[str] = mapped_column(Text, default="", nullable=False)
    updated_by: Mapped[str] = mapped_column(String(64), default="local-user", nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )
