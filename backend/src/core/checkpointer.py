"""LangGraph checkpoint 双实现：PostgreSQL 或本地 SQLite。"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager

from sqlalchemy.engine import make_url

from core.config import Settings
from core.db import is_sqlite_url, make_checkpoint_conninfo


@contextmanager
def open_checkpointer(settings: Settings) -> Iterator[object]:
    if is_sqlite_url(settings.database_url):
        from langgraph.checkpoint.sqlite import SqliteSaver

        database = make_url(settings.database_url or "").database
        connection = sqlite3.connect(database, check_same_thread=False, timeout=10)
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA busy_timeout=5000")
        try:
            saver = SqliteSaver(connection)
            saver.setup()
            yield saver
        finally:
            connection.close()
        return

    from langgraph.checkpoint.postgres import PostgresSaver

    with PostgresSaver.from_conn_string(make_checkpoint_conninfo(settings)) as saver:
        saver.setup()
        yield saver
