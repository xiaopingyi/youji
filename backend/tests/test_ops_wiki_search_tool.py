"""Agent 应能用 search_wiki 直接检索运维 Wiki。"""

from __future__ import annotations

import json
import re

from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from ops_agent.config import Settings
from ops_agent.repo import SqlRepository
from ops_agent.tools import build_registry


def _repo() -> SqlRepository:
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def test_registry_exposes_wiki_search_tool() -> None:
    repo = _repo()
    workspace = repo.create_workspace(
        name="演示项目",
        description=None,
        folders=[],
        instructions=None,
        enabled=True,
    )
    repo.upsert_wiki_page(
        workspace_id=workspace.id,
        scope_type="server",
        scope_id="web-1",
        category="handbook",
        title="web-1 · 运维手册",
        content_md="# web-1 · 运维手册\n\n## 中间件\n\nembykeeper 7.6.1 运行在容器 embykeeper",
        content_json={"category": "handbook"},
    )
    registry = build_registry(repo=repo)
    assert "search_wiki" in registry
    assert "wiki_search" not in registry
    tool = registry["search_wiki"]
    output = tool.runner(
        {"query": "embykeeper"},
        Settings(knowledge_workspace_id=workspace.id),
    )
    assert "embykeeper" in output
    assert "web-1" in output
    assert "page_id" in output


def test_wiki_search_requires_workspace() -> None:
    repo = _repo()
    registry = build_registry(repo=repo)
    output = registry["search_wiki"].runner({"query": "nginx"}, Settings())
    assert "未绑定工作区" in output


def test_search_wiki_result_can_be_read_with_wiki_read() -> None:
    repo = _repo()
    workspace = repo.create_workspace(
        name="演示项目",
        description=None,
        folders=[],
        instructions=None,
        enabled=True,
    )
    repo.upsert_wiki_page(
        workspace_id=workspace.id,
        scope_type="server",
        scope_id="web-2",
        category="handbook",
        title="web-2 · Nginx 手册",
        content_md="Nginx 502 时先看 /var/log/nginx/error.log 与 php-fpm。",
    )
    registry = build_registry(repo=repo)
    settings = Settings(knowledge_workspace_id=workspace.id)

    output = registry["search_wiki"].runner({"query": "502"}, settings)
    match = re.search(r"page_id：([0-9a-f-]{36})", output)
    assert match is not None

    payload = json.loads(
        registry["wiki_read"].runner({"page_id": match.group(1)}, settings)
    )
    assert "php-fpm" in payload["content_md"]
