"""Wiki FTS + 向量 RRF 混合检索。"""

from __future__ import annotations

from sqlalchemy import create_engine, delete, text

from core.db import init_db, make_session_factory
from ops_agent.db.models import WikiChunkRecord
from ops_agent.repo import SqlRepository
from ops_agent.wiki_index import cosine


class FakeEmbedder:
    cache_key = "fake|v1"

    def embed(self, texts, **kwargs):
        vectors = []
        for text in texts:
            vector = [0.0] * 1024
            for char in str(text):
                vector[ord(char) % 1024] += 1.0
            vectors.append(vector)
        return vectors


def _repo_workspace():
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    workspace = repo.create_workspace(
        name="演示项目",
        description=None,
        folders=[],
        instructions=None,
        enabled=True,
    )
    return repo, workspace


def _page(repo: SqlRepository, workspace_id: str, *, path: str = "web-01") -> object:
    page, _ = repo.upsert_wiki_page(
        workspace_id=workspace_id,
        scope_type="server",
        scope_id=path,
        category="handbook",
        title=f"{path} 磁盘巡检手册",
        content_md=(
            "## 磁盘使用率\n\n/var 使用率 78%，日志目录 /var/log/nginx 占用 8.2G。"
            "\n\n## 清理\n\n先 logrotate 压缩，再删除 30 天前日志。"
        ),
    )
    return page


def test_hybrid_search_works_with_fts_only() -> None:
    repo, workspace = _repo_workspace()
    page = _page(repo, workspace.id)
    repo.rebuild_wiki_index(page)

    items = repo.search_wiki_hybrid(
        workspace.id, "磁盘使用率过高怎么清理", limit=3
    )

    assert items
    assert items[0]["title"] == "web-01 磁盘巡检手册"
    assert items[0]["retrieval"] in {"fts", "hybrid"}


def test_hybrid_search_vector_only(monkeypatch) -> None:
    repo, workspace = _repo_workspace()
    page = _page(repo, workspace.id)
    repo.rebuild_wiki_index(page)
    embedder = FakeEmbedder()
    repo.ensure_wiki_embeddings(embedder, workspace_id=workspace.id)
    monkeypatch.setattr(
        "ops_agent.repositories.wiki.WIKI_VECTOR_MIN_SCORE", 0.0
    )

    items = repo.search_wiki_hybrid(
        workspace.id,
        "清",
        query_vector=embedder.embed(["清"])[0],
        limit=3,
    )

    assert items
    assert items[0]["retrieval"] == "vector"


def test_hybrid_search_uses_both_lists(monkeypatch) -> None:
    repo, workspace = _repo_workspace()
    page = _page(repo, workspace.id)
    repo.rebuild_wiki_index(page)
    embedder = FakeEmbedder()
    repo.ensure_wiki_embeddings(embedder, workspace_id=workspace.id)
    monkeypatch.setattr(
        "ops_agent.repositories.wiki.WIKI_VECTOR_MIN_SCORE", 0.0
    )

    items = repo.search_wiki_hybrid(
        workspace.id,
        "磁盘清理",
        query_vector=embedder.embed(["磁盘清理"])[0],
        limit=3,
    )

    assert items
    assert any(item["retrieval"] in {"fts", "vector", "hybrid"} for item in items)
    assert items[0]["score"] is not None
    assert items[0]["score"] > 0


def test_hybrid_search_backfills_on_first_query() -> None:
    repo, workspace = _repo_workspace()
    _page(repo, workspace.id)
    with repo._sf() as session:
        session.execute(delete(WikiChunkRecord))
        session.execute(text("DELETE FROM wiki_chunks_fts"))
        session.commit()

    items = repo.search_wiki_hybrid(
        workspace.id, "磁盘使用率过高怎么清理", limit=3
    )

    assert items
    assert items[0]["title"] == "web-01 磁盘巡检手册"


def test_hybrid_search_filters_other_workspaces() -> None:
    repo, workspace = _repo_workspace()
    other = repo.create_workspace(
        name="其他项目",
        description=None,
        folders=[],
        instructions=None,
        enabled=True,
    )
    page = _page(repo, workspace.id)
    repo.rebuild_wiki_index(page)
    other_page = _page(repo, other.id, path="web-09")
    repo.rebuild_wiki_index(other_page)

    items = repo.search_wiki_hybrid(workspace.id, "磁盘", limit=5)

    assert items
    assert all(item["workspace_id"] == workspace.id for item in items)


def test_vector_score_is_cosine() -> None:
    left = FakeEmbedder().embed(["磁盘"])[0]
    right = FakeEmbedder().embed(["磁盘"])[0]
    assert cosine(left, right) > 0.99

def test_search_wiki_tool_uses_hybrid_index() -> None:
    from ops_agent.config import Settings
    from ops_agent.tools import build_registry

    repo, workspace = _repo_workspace()
    _page(repo, workspace.id)
    registry = build_registry(repo=repo, embedder=FakeEmbedder())

    output = registry["search_wiki"].runner(
        {"query": "磁盘使用率过高怎么清理"},
        Settings(knowledge_workspace_id=workspace.id),
    )

    assert "web-01" in output
    assert "page_id" in output
    assert "检索：" in output


def test_project_recall_includes_wiki_items() -> None:
    from core.project_memory import recall_project_context

    repo, workspace = _repo_workspace()
    _page(repo, workspace.id)

    result = recall_project_context(
        repo,
        FakeEmbedder(),
        workspace_id=workspace.id,
        session_id="session-1",
        question="磁盘使用率过高怎么清理",
        token_budget=2000,
    )

    assert any(item.get("type") == "wiki" for item in result.items)
    assert "[项目 Wiki]" in result.text
    assert "web-01" in result.text
