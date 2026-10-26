"""存储模式解析：本地 SQLite 默认，PostgreSQL 作为显式服务端模式。"""

from __future__ import annotations

import dataclasses
import os
from pathlib import Path

from core.config import Settings
from core.db import is_sqlite_url

LOCAL_STORAGE_MODES = {"local", "auto"}


def data_dir() -> Path:
    configured = os.environ.get("OPS_AGENT_DATA_DIR", "").strip()
    path = Path(configured).expanduser() if configured else Path.home() / ".ops-agent"
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


def default_sqlite_url() -> str:
    return f"sqlite:///{data_dir() / 'ops-agent.db'}"


def attachments_dir() -> Path:
    path = data_dir() / "attachments"
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


def context_refs_dir() -> Path:
    path = data_dir() / "context_refs"
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


def ensure_database_url(settings: Settings) -> Settings:
    mode = (settings.storage or "auto").lower()
    url = settings.database_url
    if mode == "postgres":
        if not url or not url.startswith("postgresql"):
            raise RuntimeError("OPS_AGENT_STORAGE=postgres 需要配置 PostgreSQL 连接串")
        return settings
    if mode not in LOCAL_STORAGE_MODES:
        raise RuntimeError("OPS_AGENT_STORAGE 只能是 local、postgres 或 auto")
    if mode == "local" or not url:
        return dataclasses.replace(settings, database_url=default_sqlite_url())
    if is_sqlite_url(url) or url.startswith("postgresql"):
        return settings
    raise RuntimeError("无法识别的数据库连接串，请使用 sqlite:/// 或 postgresql://")
