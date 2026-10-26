"""数据库连接与 LangGraph checkpoint 连接串。"""

from __future__ import annotations

from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

from sqlalchemy import create_engine, event
from sqlalchemy.engine import Engine, make_url
from sqlalchemy.orm import Session, sessionmaker

from core.config import Settings


def is_sqlite_url(url: str | None) -> bool:
    return bool(url and url.startswith("sqlite"))


def make_engine(settings: Settings) -> Engine:
    url = settings.database_url or ""
    if not url:
        raise RuntimeError("缺少数据库配置：OPS_AGENT_DATABASE_URL")
    if url.startswith("postgresql://"):
        url = url.replace("postgresql://", "postgresql+psycopg://", 1)
    if url.startswith("sqlite"):
        parsed = make_url(url)
        database = parsed.database
        if database and database != ":memory:":
            Path(database).expanduser().parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        engine = create_engine(url, connect_args={"check_same_thread": False})

        @event.listens_for(engine, "connect")
        def _sqlite_pragmas(dbapi_connection: Any, _record: Any) -> None:
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.execute("PRAGMA busy_timeout=5000")
            cursor.close()

        return engine
    connect_args: dict[str, Any] = {}
    if settings.pg_sslrootcert:
        connect_args["sslmode"] = settings.pg_sslmode or "verify-full"
        connect_args["sslrootcert"] = settings.pg_sslrootcert
    return create_engine(url, connect_args=connect_args, pool_pre_ping=True)


def make_session_factory(engine: Engine) -> sessionmaker[Session]:
    return sessionmaker(bind=engine, expire_on_commit=False)


def make_checkpoint_conninfo(settings: Settings) -> str:
    """LangGraph PostgresSaver 的连接串（keyword-value 形式，兼容含中文的证书路径）。"""
    parsed = urlparse(settings.database_url or "")
    parts = [
        f"host={parsed.hostname or '127.0.0.1'}",
        f"port={parsed.port or 5432}",
        f"dbname={(parsed.path or '/ops_agent').lstrip('/')}",
        f"user={unquote(parsed.username or '')}",
        f"password={unquote(parsed.password or '')}",
    ]
    if settings.pg_sslrootcert:
        parts.append(f"sslmode={settings.pg_sslmode or 'verify-full'}")
        parts.append(f"sslrootcert={settings.pg_sslrootcert}")
    return " ".join(parts)
