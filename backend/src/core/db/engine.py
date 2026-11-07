"""数据库连接与 LangGraph checkpoint 连接串。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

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
    if url.startswith("postgresql"):
        from core.storage import POSTGRES_DISABLED_MESSAGE

        raise RuntimeError(POSTGRES_DISABLED_MESSAGE)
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
    raise RuntimeError("无法识别的数据库连接串，当前仅支持 sqlite:///")


def make_session_factory(engine: Engine) -> sessionmaker[Session]:
    return sessionmaker(bind=engine, expire_on_commit=False)
