"""Wiki 索引：FTS 建表、重建、回填与 embedding。"""

from __future__ import annotations

from sqlalchemy import create_engine, delete, select, text

from core.db import init_db, make_session_factory
from ops_agent.db.models import WikiChunkRecord
from ops_agent.repo import SqlRepository


class FakeEmbedder:
    cache_key = "fake|v1"

    def embed(self, texts, **kwargs):
        vectors = []
        for text in texts:
            vector = [0.0] * 1024
            for index, _ in enumerate(str(text)):
                vector[index % 64] += 1.0
            vectors.append(vector)
        return vectors


class FlakyEmbedder(FakeEmbedder):
    def __init__(self):
        self.calls = 0

    def embed(self, texts, **kwargs):
        self.calls += 1
        if self.calls == 2:
            raise RuntimeError("batch failed")
        return super().embed(texts, **kwargs)


def _repo() -> SqlRepository:
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def _workspace(repo: SqlRepository, name: str = "演示项目"):
    return repo.create_workspace(
        name=name,
        description=None,
        folders=[],
        instructions=None,
        enabled=True,
    )


def _page(repo: SqlRepository, workspace_id: str) -> object:
    page, _ = repo.upsert_wiki_page(
        workspace_id=workspace_id,
        scope_type="server",
        scope_id="web-01",
        category="handbook",
        title="web-01 磁盘巡检手册",
        content_md=(
            "## 磁盘使用率\n\n当前 /var 使用率 78%，日志目录 /var/log/nginx"
            " 占用 8.2G。\n\n## 清理\n\n先 logrotate 压缩，再删除 30 天前日志。"
        ),
    )
    return page


def _chunks(repo: SqlRepository) -> list[WikiChunkRecord]:
    with repo._sf() as session:
        return list(session.scalars(select(WikiChunkRecord)))


def test_rebuild_creates_chunks_and_fts_hits() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    page = _page(repo, workspace.id)

    count = repo.rebuild_wiki_index(page)

    assert count >= 2
    assert len(_chunks(repo)) == count
    hits = repo.search_wiki_chunks_fts(
        workspace.id, "磁盘使用率过高怎么清理"
    )
    assert hits
    assert len(hits) == len(set(hits))


def test_rebuild_is_idempotent() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    page = _page(repo, workspace.id)

    first = repo.rebuild_wiki_index(page)
    second = repo.rebuild_wiki_index(page)

    assert first == second
    assert len(_chunks(repo)) == first
    hits = repo.search_wiki_chunks_fts(workspace.id, "磁盘")
    assert len(hits) == len(set(hits))


def test_upsert_rebuilds_index_automatically() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    _page(repo, workspace.id)

    assert _chunks(repo)
    assert repo.search_wiki_chunks_fts(workspace.id, "磁盘清理")


def test_backfill_indexes_existing_pages() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    _page(repo, workspace.id)
    with repo._sf() as session:
        session.execute(delete(WikiChunkRecord))
        session.execute(text("DELETE FROM wiki_chunks_fts"))
        session.commit()
    assert _chunks(repo) == []

    rebuilt = repo.backfill_wiki_index(workspace.id)

    assert rebuilt == 1
    assert _chunks(repo)
    assert repo.search_wiki_chunks_fts(workspace.id, "日志清理")


def test_ensure_embeddings_marks_chunks_ready() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    page = _page(repo, workspace.id)
    repo.rebuild_wiki_index(page)

    embedded = repo.ensure_wiki_embeddings(
        FakeEmbedder(), workspace_id=workspace.id, limit=16
    )

    chunks = _chunks(repo)
    assert embedded == len(chunks)
    assert all(chunk.embedding_status == "ready" for chunk in chunks)
    assert all(chunk.embedding_model_key == "fake|v1" for chunk in chunks)
    assert all(chunk.embedding is not None for chunk in chunks)


def test_note_is_indexed_and_removed() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    page = _page(repo, workspace.id)

    repo.upsert_wiki_note(page.id, "人工备注：证书在 12 月到期，需要提前续期。")
    assert repo.search_wiki_chunks_fts(workspace.id, "证书续期")

    repo.upsert_wiki_note(page.id, "")
    assert not repo.search_wiki_chunks_fts(workspace.id, "证书续期")


def test_embeddings_are_retried_after_model_change() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    page = _page(repo, workspace.id)
    repo.rebuild_wiki_index(page)
    repo.ensure_wiki_embeddings(FakeEmbedder(), workspace_id=workspace.id)

    class NextEmbedder(FakeEmbedder):
        cache_key = "fake|v2"

    embedded = repo.ensure_wiki_embeddings(
        NextEmbedder(), workspace_id=workspace.id
    )

    chunks = _chunks(repo)
    assert embedded == len(chunks)
    assert all(chunk.embedding_model_key == "fake|v2" for chunk in chunks)

def test_embedding_batch_failure_only_marks_current_batch() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    page, _ = repo.upsert_wiki_page(
        workspace_id=workspace.id,
        scope_type="server",
        scope_id="web-20",
        category="handbook",
        title="超长手册",
        content_md="\n\n".join(
            f"## 段 {index}\n" + "x" * 400 for index in range(20)
        ),
    )
    assert len(_chunks(repo)) > 8

    embedded = repo.ensure_wiki_embeddings(
        FlakyEmbedder(), workspace_id=workspace.id, limit=32
    )

    chunks = _chunks(repo)
    ready = [chunk for chunk in chunks if chunk.embedding_status == "ready"]
    assert 0 < embedded < len(chunks)
    assert len(ready) == embedded
    assert any(chunk.embedding_status != "ready" for chunk in chunks)

    repaired = repo.ensure_wiki_embeddings(
        FakeEmbedder(), workspace_id=workspace.id, limit=32
    )
    assert repaired == len(chunks) - embedded
    assert all(chunk.embedding_status == "ready" for chunk in _chunks(repo))
