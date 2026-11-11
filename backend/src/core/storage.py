"""存储模式解析：仅支持本地 SQLite；PostgreSQL 模式已冻结（分支保留但不再启用）。"""

from __future__ import annotations

import dataclasses
import os
from pathlib import Path

from core.config import Settings
from core.db import is_sqlite_url

LOCAL_STORAGE_MODES = {"local", "auto"}


def data_dir_path() -> Path:
    """只解析路径，不创建目录（诊断信息读取时不应产生副作用）。"""
    configured = os.environ.get("OPS_AGENT_DATA_DIR", "").strip()
    return Path(configured).expanduser() if configured else Path.home() / ".ops-agent"


def data_dir() -> Path:
    path = data_dir_path()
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


POSTGRES_DISABLED_MESSAGE = (
    "当前版本仅支持 SQLite：PostgreSQL 模式已冻结。"
    "如需多人共用一个后端，请先实现服务端 + 同步服务，再评估服务端数据库选型。"
)


def ensure_database_url(settings: Settings) -> Settings:
    mode = (settings.storage or "auto").lower()
    url = settings.database_url
    if mode == "postgres" or (url or "").startswith("postgresql"):
        raise RuntimeError(POSTGRES_DISABLED_MESSAGE)
    if mode not in LOCAL_STORAGE_MODES:
        raise RuntimeError("OPS_AGENT_STORAGE 只能是 local 或 auto（PostgreSQL 已冻结）")
    if mode == "local" or not url:
        return dataclasses.replace(settings, database_url=default_sqlite_url())
    if is_sqlite_url(url):
        return settings
    raise RuntimeError("无法识别的数据库连接串，请使用 sqlite:/// 本地数据库")
