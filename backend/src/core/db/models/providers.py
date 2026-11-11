"""模型厂商、模型条目、OTP 与应用设置"""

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
class ModelProviderRecord(Base):
    __tablename__ = "model_providers"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    base_url: Mapped[str] = mapped_column(String(500))
    protocol: Mapped[str] = mapped_column(
        String(16), default="openai", nullable=False
    )
    model: Mapped[str] = mapped_column(String(200))
    context_window: Mapped[int] = mapped_column(Integer, default=128000, nullable=False)
    max_output_tokens: Mapped[int] = mapped_column(Integer, default=4096, nullable=False)
    context_budget_tokens: Mapped[int] = mapped_column(
        Integer, default=0, nullable=False
    )
    context_source: Mapped[str] = mapped_column(
        String(16), default="manual", nullable=False
    )
    input_price_per_million: Mapped[float] = mapped_column(
        Float, default=0.0, nullable=False
    )
    output_price_per_million: Mapped[float] = mapped_column(
        Float, default=0.0, nullable=False
    )
    reasoning_effort: Mapped[str | None] = mapped_column(String(16))
    embedding_base_url: Mapped[str | None] = mapped_column(String(500))
    embedding_model: Mapped[str | None] = mapped_column(String(200))
    supports_tool_list_change: Mapped[bool] = mapped_column(
        Boolean, default=True, nullable=False
    )
    is_default: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class ProviderModelRecord(Base):
    __tablename__ = "provider_models"
    __table_args__ = (
        UniqueConstraint(
            "provider_id", "model_id", name="uq_provider_models_provider_model"
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    provider_id: Mapped[str] = mapped_column(
        ForeignKey("model_providers.id", ondelete="CASCADE"), index=True
    )
    model_id: Mapped[str] = mapped_column(String(200), nullable=False)
    display_name: Mapped[str | None] = mapped_column(String(200))
    protocol: Mapped[str] = mapped_column(
        String(16), default="openai", nullable=False
    )
    context_window: Mapped[int] = mapped_column(
        Integer, default=32768, nullable=False
    )
    max_output_tokens: Mapped[int] = mapped_column(
        Integer, default=4096, nullable=False
    )
    context_budget_tokens: Mapped[int] = mapped_column(
        Integer, default=0, nullable=False
    )
    context_source: Mapped[str] = mapped_column(
        String(16), default="default", nullable=False
    )
    input_price_per_million: Mapped[float] = mapped_column(
        Float, default=0.0, nullable=False
    )
    output_price_per_million: Mapped[float] = mapped_column(
        Float, default=0.0, nullable=False
    )
    reasoning_mode: Mapped[str] = mapped_column(
        String(16), default="none", nullable=False
    )
    reasoning_effort: Mapped[str | None] = mapped_column(String(16))
    reasoning_budget_tokens: Mapped[int] = mapped_column(
        Integer, default=0, nullable=False
    )
    extra_body_json: Mapped[str | None] = mapped_column(Text)
    supports_tools: Mapped[bool | None] = mapped_column(Boolean)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    is_default: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    last_tested_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    last_test_ok: Mapped[bool | None] = mapped_column(Boolean)
    last_test_error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class SecretRecord(Base):
    """配置密钥密文；settings.json 只保存 ``secret://`` 引用。"""

    __tablename__ = "secrets"

    ref: Mapped[str] = mapped_column(String(200), primary_key=True)
    ciphertext: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    rotated_at: Mapped[datetime | None] = mapped_column(UTCDateTime())


class AppStateRecord(Base):
    """内部运行状态与计数，不与用户配置混放。"""

    __tablename__ = "app_state"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value_json: Mapped[Any] = mapped_column(JSON_TYPE, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class ConfigStateRecord(Base):
    """settings.json 投影版本：文件是配置源，数据库只记录已应用的版本。"""

    __tablename__ = "config_state"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default="default")
    revision: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    source_path: Mapped[str] = mapped_column(String(1000), default="", nullable=False)
    source_hash: Mapped[str | None] = mapped_column(String(64))
    applied_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    last_error: Mapped[str | None] = mapped_column(Text)


class AppSettingsRecord(Base):
    __tablename__ = "app_settings"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default="default")
    default_max_iterations: Mapped[int] = mapped_column(Integer, default=12, nullable=False)
    default_knowledge_scope: Mapped[str] = mapped_column(
        String(16), default="public", nullable=False
    )
    default_system_prompt: Mapped[str | None] = mapped_column(Text)
    approval_ttl_minutes: Mapped[int] = mapped_column(Integer, default=30, nullable=False)
    context_max_tokens: Mapped[int] = mapped_column(Integer, default=12000, nullable=False)
    context_ref_retention_days: Mapped[int] = mapped_column(
        Integer, default=30, nullable=False
    )
    run_max_total_tokens: Mapped[int] = mapped_column(
        Integer, default=200000, nullable=False
    )
    run_max_active_seconds: Mapped[int] = mapped_column(
        Integer, default=900, nullable=False
    )
    run_max_tool_calls: Mapped[int] = mapped_column(
        Integer, default=30, nullable=False
    )
    run_max_cost_usd: Mapped[float] = mapped_column(
        Float, default=0.0, nullable=False
    )
    embedding_enabled: Mapped[bool] = mapped_column(
        Boolean, default=False, nullable=False
    )
    embedding_base_url: Mapped[str | None] = mapped_column(String(500))
    embedding_model: Mapped[str | None] = mapped_column(String(200))
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )
