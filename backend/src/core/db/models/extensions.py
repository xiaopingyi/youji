"""扩展上下文：领域包在共享记录上挂载自己的元数据。

内核只知道 (owner_table, owner_id, namespace) 与一个 JSON payload；
领域列从共享表迁出后，由领域仓储在这里读写并水合回对象。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import String, func
from sqlalchemy.orm import Mapped, mapped_column

from core.db.base import JSON_TYPE, Base, UTCDateTime


class ExtensionContextRecord(Base):
    __tablename__ = "extension_contexts"

    owner_table: Mapped[str] = mapped_column(String(64), primary_key=True)
    owner_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    namespace: Mapped[str] = mapped_column(String(64), primary_key=True)
    payload: Mapped[dict[str, Any]] = mapped_column(
        JSON_TYPE, default=dict, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )
