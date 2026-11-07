"""SQLite 模式的余弦排序：numpy 批量路径与仓库集成。"""

from __future__ import annotations

from pathlib import Path

from ops_agent.config import Settings
from core.db import init_db, make_engine, make_session_factory
from ops_agent.repo import SqlRepository
from ops_agent.repositories.knowledge import _rank_chunks


def _repo(tmp_path: Path) -> SqlRepository:
    settings = Settings(
        database_url=f"sqlite:///{tmp_path / 'knowledge.db'}",
        storage="local",
        target_hosts=("xinjiapo",),
    )
    engine = make_engine(settings)
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def test_rank_chunks_orders_by_cosine_and_skips_bad_dimension() -> None:
    rows = [
        ("a", "close", 0, "doc", [1.0, 0.0], "标题", None),
        ("b", "wrong-dim", 1, "doc", [1.0, 0.0, 0.0], "标题", None),
        ("c", "far", 2, "doc", [0.0, 1.0], "标题", None),
        ("d", "opposite", 3, "doc", [-1.0, 0.0], "标题", None),
    ]
    hits = _rank_chunks(rows, [1.0, 0.0], 3)
    assert [hit["chunk_id"] for hit in hits] == ["a", "c", "d"]
    assert hits[0]["score"] == 1.0
    assert hits[2]["score"] == -1.0
    assert _rank_chunks(rows, [1.0, 0.0], 0) == []


def test_sqlite_search_chunks_uses_vector_order(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    repo.create_document(
        title="检索测试",
        content="正文",
        visibility="global",
        chunks=[
            ("close", [1.0, 0.0]),
            ("far", [0.0, 1.0]),
            ("opposite", [-1.0, 0.0]),
        ],
    )
    hits = repo.search_chunks([1.0, 0.0], visibility="global", top_k=2)
    assert [hit["content"] for hit in hits] == ["close", "far"]
    assert hits[0]["score"] == 1.0
