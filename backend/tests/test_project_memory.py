from pathlib import Path
from types import SimpleNamespace

from fakes import FakeEmbedder
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from ops_agent.api import create_app
from core.db import init_db, make_session_factory
from core.project_memory import (
    add_manual_memory,
    build_project_tools,
    extract_run_memory,
    forget_memory,
)
from ops_agent.repo import SqlRepository


def make_repo(tmp_path: Path) -> SqlRepository:
    engine = create_engine(
        f"sqlite:///{tmp_path / 'memory.db'}",
        connect_args={"check_same_thread": False},
    )
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def make_workspace(repo: SqlRepository, tmp_path: Path, name: str):
    folder = tmp_path / name
    folder.mkdir()
    return repo.create_workspace(
        name=name,
        description=None,
        folders=[str(folder)],
        instructions=None,
    )


def add_run_message(
    repo: SqlRepository,
    session_id: str,
    question: str,
    answer: str,
) -> None:
    run = repo.create_run(session_id, question)
    repo.add_message(session_id, "assistant", answer, run_id=run.id)
    repo.append_event(run.id, "answer", {"content": answer})
    repo.finish_run(run.id, status="succeeded", answer=answer)


def test_project_memory_is_shared_across_sessions_and_isolated_by_workspace(
    tmp_path,
) -> None:
    repo = make_repo(tmp_path)
    workspace = make_workspace(repo, tmp_path, "项目A")
    session_a = repo.create_session("会话A", workspace_id=workspace.id)
    session_b = repo.create_session("会话B", workspace_id=workspace.id)
    add_run_message(
        repo,
        session_a.id,
        "生产数据库是 PG15，备份在 /data/backup",
        "已记录生产数据库 PG15，备份目录 /data/backup。",
    )
    added = add_manual_memory(
        repo,
        None,
        workspace_id=workspace.id,
        content="生产数据库版本是 PG15",
        entity="生产数据库",
        predicate="版本",
    )
    assert added["outcome"] == "created"

    client = TestClient(create_app(repo=repo, embedder=FakeEmbedder()))
    response = client.post(
        f"/api/workspaces/{workspace.id}/context/search",
        json={"query": "生产数据库版本 备份目录", "limit": 6},
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["items"]
    assert any(item["type"] == "memory" for item in payload["items"])
    assert any(item["type"] == "history" for item in payload["items"])
    assert "PG15" in payload["text"]

    other = make_workspace(repo, tmp_path, "项目B")
    other_response = client.post(
        f"/api/workspaces/{other.id}/context/search",
        json={"query": "生产数据库版本 备份目录", "limit": 6},
    )
    assert other_response.status_code == 200
    assert other_response.json()["items"] == []
    assert session_b.id


def test_memory_version_update_keeps_history_and_forget_hides_it(tmp_path) -> None:
    repo = make_repo(tmp_path)
    workspace = make_workspace(repo, tmp_path, "项目A")
    add_manual_memory(
        repo,
        None,
        workspace_id=workspace.id,
        content="生产数据库版本是 PG15",
        entity="生产数据库",
        predicate="版本",
    )
    add_manual_memory(
        repo,
        None,
        workspace_id=workspace.id,
        content="生产数据库版本已升级为 PG16",
        entity="生产数据库",
        predicate="版本",
    )
    entries = repo.list_memory_entries(workspace.id)
    assert len(entries) == 1
    entry = entries[0]
    revisions = repo.list_memory_revisions(entry.id)
    assert len(revisions) == 2
    assert revisions[0].content == "生产数据库版本已升级为 PG16"
    assert revisions[1].content == "生产数据库版本是 PG15"
    assert add_manual_memory(
        repo,
        None,
        workspace_id=workspace.id,
        content="生产数据库版本已升级为 PG16",
        entity="生产数据库",
        predicate="版本",
    )["outcome"] == "source_added"

    assert forget_memory(repo, workspace_id=workspace.id, entry_id=entry.id)
    assert repo.search_memories(workspace.id, "PG16", top_k=5) == []
    assert repo.get_memory_entry(entry.id, workspace_id=workspace.id).status == "forgotten"

    again = add_manual_memory(
        repo,
        None,
        workspace_id=workspace.id,
        content="生产数据库版本已升级为 PG16",
        entity="生产数据库",
        predicate="版本",
    )
    assert again["outcome"] == "source_added"
    assert repo.get_memory_entry(entry.id, workspace_id=workspace.id).status == "active"
    assert repo.search_memories(workspace.id, "PG16", top_k=5)


def test_session_sharing_toggle_removes_history_from_project_search(tmp_path) -> None:
    repo = make_repo(tmp_path)
    workspace = make_workspace(repo, tmp_path, "项目A")
    session_a = repo.create_session("会话A", workspace_id=workspace.id)
    session_b = repo.create_session("会话B", workspace_id=workspace.id)
    add_run_message(repo, session_a.id, "生产数据库是 PG15", "已记录 PG15。")
    client = TestClient(create_app(repo=repo, embedder=FakeEmbedder()))

    def search():
        response = client.post(
            f"/api/workspaces/{workspace.id}/context/search",
            json={"query": "生产数据库 PG15", "types": ["history"]},
        )
        assert response.status_code == 200
        return response.json()["items"]

    assert search()
    toggled = client.patch(
        f"/api/sessions/{session_a.id}", json={"share_memory": False}
    )
    assert toggled.status_code == 200
    assert toggled.json()["share_memory"] is False
    assert search() == []

    restored = client.patch(
        f"/api/sessions/{session_a.id}", json={"share_memory": True}
    )
    assert restored.status_code == 200
    assert search()
    assert session_b.id


class FakeExtractionClient:
    def __init__(self, payload: str) -> None:
        self.payload = payload
        self.calls = 0
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self.create))

    def create(self, **kwargs):
        self.calls += 1
        return SimpleNamespace(
            choices=[
                SimpleNamespace(
                    message=SimpleNamespace(content=self.payload)
                )
            ]
        )


def test_extract_run_memory_stores_fact_from_llm_json(tmp_path) -> None:
    repo = make_repo(tmp_path)
    workspace = make_workspace(repo, tmp_path, "项目A")
    session = repo.create_session("会话A", workspace_id=workspace.id)
    run = repo.create_run(session.id, "以后生产数据库都用 PG16，备份还是每天三点")
    answer = "好的，已记录生产数据库 PG16，备份时间每天三点。"
    repo.add_message(session.id, "assistant", answer, run_id=run.id)
    repo.finish_run(run.id, status="succeeded", answer=answer)
    client = FakeExtractionClient(
        """
        [
          {"kind":"fact","entity":"生产数据库","predicate":"版本",
           "content":"生产数据库使用 PG16","environment":"","assertion":"current","replaces_previous":true},
          {"kind":"fact","entity":"生产数据库","predicate":"备份时间",
           "content":"生产数据库每天三点备份","environment":"","assertion":"current","replaces_previous":false}
        ]
        """
    )
    settings = SimpleNamespace(
        model="fake-model", reasoning_effort=None, target_hosts=()
    )
    stored = extract_run_memory(
        repo,
        run=run,
        session=session,
        workspace=workspace,
        client=client,
        settings=settings,
        embedder=None,
    )
    assert stored == 2
    entries = repo.list_memory_entries(workspace.id)
    assert {entry.predicate for entry in entries} == {"版本", "备份时间"}
    version = next(entry for entry in entries if entry.predicate == "版本")
    sources = repo.list_memory_sources(version.current_revision_id)
    assert sources and sources[0].source_type == "run"
    assert sources[0].source_id == run.id


def test_project_tools_can_read_memory_and_history_sources(tmp_path) -> None:
    repo = make_repo(tmp_path)
    workspace = make_workspace(repo, tmp_path, "项目A")
    session_a = repo.create_session("会话A", workspace_id=workspace.id)
    session_b = repo.create_session("会话B", workspace_id=workspace.id)
    add_run_message(
        repo, session_a.id, "生产数据库是 PG15", "已记录生产数据库 PG15。"
    )
    add_manual_memory(
        repo,
        None,
        workspace_id=workspace.id,
        content="生产数据库版本是 PG15",
        entity="生产数据库",
        predicate="版本",
    )
    tools = build_project_tools(
        repo,
        None,
        workspace_id=workspace.id,
        environment_alias=None,
        session_id=session_b.id,
    )
    result = tools["search_project_context"].runner(
        {"query": "生产数据库版本"}, SimpleNamespace()
    )
    assert "PG15" in result
    entry = repo.list_memory_entries(workspace.id)[0]
    read_memory = tools["read_context_source"].runner(
        {"source_type": "memory", "source_id": entry.id}, SimpleNamespace()
    )
    assert "PG15" in read_memory
    event = next(
        item
        for item in repo.list_session_events(session_a.id)
        if item.kind == "message" and item.role == "assistant"
    )
    read_history = tools["read_context_source"].runner(
        {"source_type": "history", "source_id": str(event.id)}, SimpleNamespace()
    )
    assert "已记录生产数据库 PG15" in read_history


def test_workspace_delete_archives_instead_of_globalizing(tmp_path) -> None:
    repo = make_repo(tmp_path)
    workspace = make_workspace(repo, tmp_path, "项目A")
    session = repo.create_session("会话A", workspace_id=workspace.id)
    client = TestClient(create_app(repo=repo, embedder=FakeEmbedder()))
    response = client.delete(f"/api/workspaces/{workspace.id}")
    assert response.status_code == 200
    assert response.json()["archived"] is True
    assert repo.get_session(session.id).workspace_id == workspace.id
    assert repo.get_workspace(workspace.id).archived_at is not None


def test_context_search_scopes_types_and_limits_each_type(tmp_path) -> None:
    """外层搜索按类型分通道：单类型只回该类型，且每类型条数受 per_type_limit 约束。"""
    repo = make_repo(tmp_path)
    workspace = make_workspace(repo, tmp_path, "项目A")
    session = repo.create_session("会话A", workspace_id=workspace.id)
    add_run_message(repo, session.id, "生产数据库是 PG15", "已记录生产数据库 PG15。")
    for index in range(3):
        add_manual_memory(
            repo,
            None,
            workspace_id=workspace.id,
            content=f"生产数据库 PG15 备份策略 {index}",
            entity="生产数据库",
            predicate=f"备份策略{index}",
        )
    client = TestClient(create_app(repo=repo, embedder=FakeEmbedder()))
    query = "生产数据库 PG15 备份"

    memory_only = client.post(
        f"/api/workspaces/{workspace.id}/context/search",
        json={
            "query": query,
            "types": ["memory"],
            "limit": 6,
            "per_type_limit": 2,
        },
    )
    assert memory_only.status_code == 200
    memory_items = memory_only.json()["items"]
    assert memory_items
    assert {item["type"] for item in memory_items} == {"memory"}
    assert len(memory_items) <= 2

    memory_and_history = client.post(
        f"/api/workspaces/{workspace.id}/context/search",
        json={
            "query": query,
            "types": ["memory", "history"],
            "limit": 6,
            "per_type_limit": 3,
        },
    )
    assert memory_and_history.status_code == 200
    kinds = {item["type"] for item in memory_and_history.json()["items"]}
    assert "memory" in kinds
    assert "history" in kinds
    assert "knowledge" not in kinds

    history_items = [
        item
        for item in memory_and_history.json()["items"]
        if item["type"] == "history"
    ]
    assert history_items[0]["session_id"] == session.id
