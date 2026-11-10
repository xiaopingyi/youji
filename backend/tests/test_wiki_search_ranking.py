"""Wiki 检索：词项匹配、标题加权与相关度排序。"""

from __future__ import annotations

from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from ops_agent.config import Settings
from ops_agent.repo import SqlRepository
from ops_agent.tools import build_registry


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


def _page(
    repo: SqlRepository,
    workspace_id: str,
    scope_id: str,
    title: str,
    content_md: str,
) -> None:
    repo.upsert_wiki_page(
        workspace_id=workspace_id,
        scope_type="server",
        scope_id=scope_id,
        category="handbook",
        title=title,
        content_md=content_md,
    )


def _seed_pages(repo: SqlRepository, workspace_id: str) -> None:
    _page(
        repo,
        workspace_id,
        "web-01",
        "web-01 磁盘巡检手册",
        "## 磁盘使用率\n\n当前 /var 使用率 78%，日志目录 /var/log/nginx 占用 8.2G。"
        "\n\n## 清理步骤\n\n先 logrotate 压缩归档，再删除 30 天前日志。",
    )
    _page(
        repo,
        workspace_id,
        "web-02",
        "日志归档规范",
        "使用 logrotate 压缩，保留 14 天；归档目录 /var/log/archive。",
    )
    _page(
        repo,
        workspace_id,
        "web-03",
        "Nginx 排障",
        "Nginx 502 来自上游 php-fpm 超时，查看 /var/log/nginx/error.log。",
    )


def test_natural_language_query_ranks_relevant_page_first() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    _seed_pages(repo, workspace.id)

    pages = repo.search_wiki_pages(
        workspace.id, "磁盘使用率过高怎么清理", limit=5
    )

    assert pages
    assert pages[0].title == "web-01 磁盘巡检手册"


def test_multi_keyword_query_is_split_into_terms() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    _seed_pages(repo, workspace.id)

    assert repo.search_wiki_pages(workspace.id, "web-01 磁盘")[0].title == (
        "web-01 磁盘巡检手册"
    )
    assert repo.search_wiki_pages(workspace.id, "nginx 502")[0].title == (
        "Nginx 排障"
    )


def test_title_hits_outrank_repeated_content_hits() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    _page(
        repo,
        workspace.id,
        "web-04",
        "日志清理指南",
        "归档保留 14 天，按主机分目录。",
    )
    _page(
        repo,
        workspace.id,
        "web-05",
        "杂项记录",
        "日志清理。日志清理。日志清理。日志清理。",
    )

    pages = repo.search_wiki_pages(workspace.id, "日志清理", limit=5)

    assert pages[0].title == "日志清理指南"


def test_no_match_returns_empty() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    _seed_pages(repo, workspace.id)

    assert repo.search_wiki_pages(workspace.id, "证书续期") == []


def test_wildcards_do_not_match_everything() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    _seed_pages(repo, workspace.id)

    assert repo.search_wiki_pages(workspace.id, "%") == []
    assert repo.search_wiki_pages(workspace.id, "_") == []


def test_single_character_query_still_matches() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    _seed_pages(repo, workspace.id)

    pages = repo.search_wiki_pages(workspace.id, "盘")

    assert pages
    assert pages[0].title == "web-01 磁盘巡检手册"


def test_workspace_scope_is_respected() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    other = _workspace(repo, "其他项目")
    _seed_pages(repo, workspace.id)
    _page(
        repo,
        other.id,
        "web-09",
        "其他项目磁盘手册",
        "磁盘使用率 99%，需要清理。",
    )

    titles = [page.title for page in repo.search_wiki_pages(workspace.id, "磁盘")]

    assert "其他项目磁盘手册" not in titles
    assert "web-01 磁盘巡检手册" in titles


def test_limit_is_applied_after_ranking() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    for index in range(3):
        _page(
            repo,
            workspace.id,
            f"web-1{index}",
            f"磁盘手册 {index}",
            "磁盘使用率偏高，需要清理。",
        )

    assert len(repo.search_wiki_pages(workspace.id, "磁盘", limit=2)) == 2


def test_search_wiki_tool_accepts_natural_language_query() -> None:
    repo = _repo()
    workspace = _workspace(repo)
    _seed_pages(repo, workspace.id)
    tool = build_registry(repo=repo)["search_wiki"]

    output = tool.runner(
        {"query": "磁盘使用率过高怎么清理"},
        Settings(knowledge_workspace_id=workspace.id),
    )

    assert "web-01" in output
    assert "磁盘使用率" in output
