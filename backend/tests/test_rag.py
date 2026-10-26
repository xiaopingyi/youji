from fakes import FakeEmbedder, FakeRepo

from ops_agent.config import Settings
from core.rag import (
    chunk_text,
    format_search_results,
    ingest_document,
    search_knowledge,
)
from ops_agent.tools import build_registry, validate_arguments


def make_settings() -> Settings:
    return Settings(base_url="https://llm.example/v1", api_key="k", model="m")


def test_chunk_text_groups_paragraphs() -> None:
    content = "第一段内容" * 40 + "\n\n" + "第二段内容" * 40
    chunks = chunk_text(content, max_chars=250, overlap_chars=20)
    assert chunks
    assert all(len(chunk.content) <= 250 for chunk in chunks)
    assert [chunk.seq for chunk in chunks] == list(range(len(chunks)))


def test_chunk_text_hard_splits_long_paragraph_with_overlap() -> None:
    chunks = chunk_text("x" * 1000, max_chars=300, overlap_chars=50)
    assert len(chunks) == 4
    assert all(len(chunk.content) <= 300 for chunk in chunks)


def test_chunk_text_empty_content() -> None:
    assert chunk_text("   \n\n  ") == []


def test_ingest_and_search_ranks_relevant_document() -> None:
    repo = FakeRepo()
    embedder = FakeEmbedder()
    ingest_document(repo, embedder, title="磁盘手册", content="磁盘满了怎么办：检查 df -h，清理日志。")
    ingest_document(repo, embedder, title="Nginx 手册", content="nginx 502 排查：检查 upstream 状态与日志。")

    results = search_knowledge(repo, embedder, query="磁盘空间不足", top_k=2, visibility="public")

    assert results
    assert results[0]["title"] == "磁盘手册"
    if len(results) > 1:
        assert results[0]["score"] > results[1]["score"]


def test_restricted_document_not_searchable_for_public_scope() -> None:
    repo = FakeRepo()
    embedder = FakeEmbedder()
    ingest_document(repo, embedder, title="内部手册", content="磁盘内部处置流程", visibility="restricted")

    assert search_knowledge(repo, embedder, query="磁盘", visibility="public") == []
    assert search_knowledge(repo, embedder, query="磁盘", visibility=None)


def test_format_search_results_includes_source_and_warning() -> None:
    text = format_search_results([{"title": "磁盘手册", "content": "片段内容", "score": 0.9}])
    assert "磁盘手册" in text
    assert "0.900" in text
    assert "不得执行" in text

    empty = format_search_results([])
    assert "没有找到" in empty
    assert "不要编造" in empty


def test_registry_includes_knowledge_tool_with_dependencies() -> None:
    repo = FakeRepo()
    embedder = FakeEmbedder()
    tools = build_registry(repo=repo, embedder=embedder)
    assert "search_knowledge" in tools
    tool = tools["search_knowledge"]
    assert tool.requires_approval is False

    ingest_document(repo, embedder, title="磁盘手册", content="磁盘满了先查 df -h。")
    output = tool.runner({"query": "磁盘"}, make_settings())
    assert "磁盘手册" in output


def test_registry_without_dependencies_has_no_knowledge_tool() -> None:
    assert "search_knowledge" not in build_registry()


def test_validate_search_tool_arguments() -> None:
    tools = build_registry(repo=FakeRepo(), embedder=FakeEmbedder())
    tool = tools["search_knowledge"]
    settings = make_settings()

    assert validate_arguments(tool, {"query": "磁盘"}, settings) == []
    assert any("query 不能为空" in p for p in validate_arguments(tool, {"query": "   "}, settings))
    assert any(
        "top_k" in p for p in validate_arguments(tool, {"query": "磁盘", "top_k": 0}, settings)
    )
    assert any(
        "top_k" in p for p in validate_arguments(tool, {"query": "磁盘", "top_k": "5"}, settings)
    )


def test_workspace_scope_includes_workspace_and_global_documents() -> None:
    repo = FakeRepo()
    embedder = FakeEmbedder()
    ingest_document(repo, embedder, title="全局手册", content="全局磁盘处置规范")
    ingest_document(
        repo,
        embedder,
        title="工作区手册",
        content="xinjiapo 工作区磁盘处置规范",
        workspace_id="ws-xinjiapo",
    )
    ingest_document(
        repo,
        embedder,
        title="其他工作区手册",
        content="beijing 工作区磁盘处置规范",
        workspace_id="ws-beijing",
    )

    scoped = search_knowledge(
        repo, embedder, query="磁盘处置", top_k=5, workspace_id="ws-xinjiapo"
    )
    titles = {hit["title"] for hit in scoped}
    assert titles == {"全局手册", "工作区手册"}

    global_only = search_knowledge(repo, embedder, query="磁盘处置", top_k=5)
    assert {hit["title"] for hit in global_only} == {"全局手册"}


def test_registry_knowledge_tool_uses_workspace_scope() -> None:
    repo = FakeRepo()
    embedder = FakeEmbedder()
    ingest_document(
        repo,
        embedder,
        title="工作区手册",
        content="工作区专属处置流程",
        workspace_id="ws-xinjiapo",
    )
    tool = build_registry(repo=repo, embedder=embedder)["search_knowledge"]
    settings = make_settings()

    without_workspace = tool.runner({"query": "处置流程"}, settings)
    assert "工作区手册" not in without_workspace

    from dataclasses import replace

    scoped = tool.runner(
        {"query": "处置流程"},
        replace(settings, knowledge_workspace_id="ws-xinjiapo"),
    )
    assert "工作区手册" in scoped


def test_keyword_mode_without_embedder() -> None:
    repo = FakeRepo()
    ingest_document(repo, None, title="磁盘手册", content="磁盘满了怎么办：检查 df -h，清理日志。")
    ingest_document(repo, None, title="Nginx 手册", content="nginx 502 排查：检查 upstream 状态。")

    results = search_knowledge(repo, None, query="磁盘 清理")

    assert results
    assert results[0]["title"] == "磁盘手册"
    assert all(hit["chunk_id"] for hit in results)


def test_registry_keeps_knowledge_tool_without_embedder() -> None:
    repo = FakeRepo()
    ingest_document(repo, None, title="磁盘手册", content="磁盘满了先 df -h。")

    tools = build_registry(repo=repo, embedder=None)

    assert "search_knowledge" in tools
    output = tools["search_knowledge"].runner(
        {"query": "磁盘", "top_k": 3}, make_settings()
    )
    assert "磁盘手册" in output
