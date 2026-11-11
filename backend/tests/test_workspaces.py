import os
from types import SimpleNamespace

import pytest
from fakes import FakeEmbedder, FakeRepo
from fastapi.testclient import TestClient

from ops_agent.api import create_app
from ops_agent.config import Settings
from core.executor import filter_read_only_tools
from ops_agent.tools import requires_approval_for
from agent_ext_workspace.tools import (
    WORKSPACE_LIST_TOOL,
    WORKSPACE_READ_TOOL,
    WORKSPACE_SEARCH_TOOL,
    WORKSPACE_SHELL_TOOL,
    WORKSPACE_WRITE_TOOL,
    build_workspace_tools,
    workspace_prompt,
)
from agent_ext_workspace.workspaces import WorkspaceError, normalize_folders


def make_settings() -> Settings:
    return Settings(base_url="https://llm.example/v1", api_key="k", model="m")


def make_workspace(root, *, name="测试工作区", folders=None, instructions=None):
    return SimpleNamespace(
        id="ws-1",
        name=name,
        folders=folders if folders is not None else [str(root)],
        instructions=instructions,
        enabled=True,
    )


def test_normalize_folders_accepts_real_directories_and_deduplicates(tmp_path) -> None:
    first = tmp_path / "project"
    second = tmp_path / "logs"
    first.mkdir()
    second.mkdir()

    folders = normalize_folders([str(first), str(first), str(second)])

    assert folders == [str(first.resolve()), str(second.resolve())]
    with pytest.raises(WorkspaceError):
        normalize_folders([str(tmp_path / "missing")])
    with pytest.raises(WorkspaceError):
        normalize_folders(["/"])


def test_workspace_file_tools_are_limited_to_roots(tmp_path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    (root / "notes.md").write_text("line one\nneedle here\n", encoding="utf-8")
    (root / "sub").mkdir()
    (root / "sub" / "app.log").write_text("needle in sub\n", encoding="utf-8")
    outside = tmp_path / "secret.txt"
    outside.write_text("outside", encoding="utf-8")

    tools = build_workspace_tools(make_workspace(root))
    settings = make_settings()

    listed = tools[WORKSPACE_LIST_TOOL].runner({"depth": 2}, settings)
    assert "notes.md" in listed
    assert "sub" in listed

    read = tools[WORKSPACE_READ_TOOL].runner({"path": "notes.md"}, settings)
    assert "needle here" in read
    assert "2\tneedle here" in read

    searched = tools[WORKSPACE_SEARCH_TOOL].runner({"query": "needle"}, settings)
    assert "notes.md:2" in searched
    assert "sub/app.log:1" in searched

    with pytest.raises(WorkspaceError):
        tools[WORKSPACE_READ_TOOL].runner({"path": str(outside)}, settings)
    with pytest.raises(WorkspaceError):
        tools[WORKSPACE_READ_TOOL].runner({"path": "../secret.txt"}, settings)


def test_workspace_write_is_bounded_and_requires_approval(tmp_path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    tools = build_workspace_tools(make_workspace(root))
    settings = make_settings()

    result = tools[WORKSPACE_WRITE_TOOL].runner(
        {"path": "reports/today.md", "content": "hello\nworld\n"}, settings
    )
    assert (root / "reports" / "today.md").read_text() == "hello\nworld\n"

    tools[WORKSPACE_WRITE_TOOL].runner(
        {"path": "reports/today.md", "content": "tail\n", "mode": "append"},
        settings,
    )
    assert (root / "reports" / "today.md").read_text().endswith("tail\n")

    with pytest.raises(WorkspaceError):
        tools[WORKSPACE_WRITE_TOOL].runner(
            {"path": "../escape.txt", "content": "no"}, settings
        )
    assert requires_approval_for(tools[WORKSPACE_WRITE_TOOL], "auto") is True
    assert requires_approval_for(tools[WORKSPACE_WRITE_TOOL], "full") is False
    assert requires_approval_for(tools[WORKSPACE_SHELL_TOOL], "full") is True


def test_workspace_symlink_escape_is_rejected(tmp_path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("secret", encoding="utf-8")
    os.symlink(outside, root / "linked")

    tools = build_workspace_tools(make_workspace(root))
    with pytest.raises(WorkspaceError):
        tools[WORKSPACE_READ_TOOL].runner(
            {"path": "linked/secret.txt"}, make_settings()
        )


def test_workspace_shell_runs_in_workspace(tmp_path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    tools = build_workspace_tools(make_workspace(root))

    output = tools[WORKSPACE_SHELL_TOOL].runner(
        {"command": "pwd && echo workspace-ok"}, make_settings()
    )

    assert str(root.resolve()) in output
    assert "workspace-ok" in output


def test_workspace_read_only_filter_keeps_file_reads_only(tmp_path) -> None:
    root = tmp_path / "project"
    root.mkdir()
    tools = build_workspace_tools(make_workspace(root))

    filtered = filter_read_only_tools(tools)

    assert WORKSPACE_LIST_TOOL in filtered
    assert WORKSPACE_READ_TOOL in filtered
    assert WORKSPACE_SEARCH_TOOL in filtered
    assert WORKSPACE_WRITE_TOOL not in filtered
    assert WORKSPACE_SHELL_TOOL not in filtered


def test_workspace_prompt_includes_roots_and_instructions(tmp_path) -> None:
    prompt = workspace_prompt(
        make_workspace(
            tmp_path,
            instructions="先读 README，再修改配置。",
        )
    )

    assert str(tmp_path.resolve()) in prompt
    assert "workspace_read" in prompt
    assert "先读 README" in prompt


def test_workspace_api_crud_and_session_binding(tmp_path) -> None:
    repo = FakeRepo()
    client = TestClient(create_app(repo=repo, embedder=FakeEmbedder()))
    folder = tmp_path / "project"
    folder.mkdir()

    created = client.post(
        "/api/workspaces",
        json={
            "name": "巡检项目",
            "description": "本地运维资料",
            "folders": [str(folder)],
            "instructions": "优先检查 README",
            "icon": "server",
            "color": "#2f6bff",
            "index_enabled": False,
        },
    )
    assert created.status_code == 201
    workspace = created.json()
    assert workspace["folders"] == [str(folder.resolve())]
    assert workspace["session_count"] == 0
    assert workspace["icon"] == "server"
    assert workspace["color"] == "#2f6bff"
    assert workspace["index_enabled"] is False

    session_response = client.post(
        "/api/sessions",
        json={"title": "工作区会话", "workspace_id": workspace["id"]},
    )
    assert session_response.status_code == 201
    session = session_response.json()
    assert session["workspace_id"] == workspace["id"]
    filtered = client.get(
        f"/api/sessions?workspace_id={workspace['id']}"
    ).json()
    assert [item["id"] for item in filtered] == [session["id"]]

    invalid = client.post(
        "/api/sessions", json={"title": "bad", "workspace_id": "missing"}
    )
    assert invalid.status_code == 400

    updated = client.put(
        f"/api/workspaces/{workspace['id']}",
        json={
            "name": "巡检项目（更新）",
            "folders": [str(folder)],
            "index_enabled": True,
        },
    )
    assert updated.status_code == 200
    assert updated.json()["name"] == "巡检项目（更新）"
    assert updated.json()["index_enabled"] is True
    assert updated.json()["session_count"] == 1

    archived = client.delete(f"/api/workspaces/{workspace['id']}")
    assert archived.status_code == 200
    assert archived.json()["archived"] is True
    assert repo.get_session(session["id"]).workspace_id == workspace["id"]
    assert repo.get_workspace(workspace["id"]).archived_at is not None


def test_workspace_api_reorders_workspaces(tmp_path) -> None:
    repo = FakeRepo()
    client = TestClient(create_app(repo=repo, embedder=FakeEmbedder()))
    ids = []
    for name in ("甲", "乙", "丙"):
        folder = tmp_path / name
        folder.mkdir()
        ids.append(
            client.post(
                "/api/workspaces", json={"name": name, "folders": [str(folder)]}
            ).json()["id"]
        )

    assert [item["id"] for item in client.get("/api/workspaces").json()] == ids

    reordered = client.post(
        "/api/workspaces/reorder", json={"ids": [ids[2], ids[0], ids[1]]}
    )
    assert reordered.status_code == 200
    assert [item["id"] for item in reordered.json()] == [ids[2], ids[0], ids[1]]
    assert [item["id"] for item in client.get("/api/workspaces").json()] == [
        ids[2],
        ids[0],
        ids[1],
    ]


def test_workspace_api_rejects_invalid_folder(tmp_path) -> None:
    client = TestClient(create_app(repo=FakeRepo(), embedder=FakeEmbedder()))
    response = client.post(
        "/api/workspaces",
        json={"name": "坏路径", "folders": [str(tmp_path / "missing")]},
    )
    assert response.status_code == 400


def test_scheduled_task_binds_workspace(tmp_path) -> None:
    repo = FakeRepo()
    client = TestClient(create_app(repo=repo, embedder=FakeEmbedder()))
    folder = tmp_path / "project"
    folder.mkdir()
    workspace = client.post(
        "/api/workspaces", json={"name": "巡检工作区", "folders": [str(folder)]}
    ).json()

    response = client.post(
        "/api/scheduled-tasks",
        json={
            "name": "每日巡检",
            "prompt": "检查工作区里的部署日志",
            "cron_expression": "0 9 * * *",
            "workspace_id": workspace["id"],
            "notification_channel_ids": [],
        },
    )
    assert response.status_code == 201
    task = response.json()
    assert task["workspace_id"] == workspace["id"]
    assert task["workspace_name"] == "巡检工作区"

    started = client.post(f"/api/scheduled-tasks/{task['id']}/run")
    assert started.status_code == 201
    session = repo.get_session(started.json()["session_id"])
    assert session.workspace_id == workspace["id"]


def test_workspace_folder_browser_lists_directories(tmp_path) -> None:
    from ops_agent.api import create_app
    from fastapi.testclient import TestClient

    (tmp_path / "alpha").mkdir()
    (tmp_path / ".cache").mkdir()
    (tmp_path / "notes.txt").write_text("not a folder", encoding="utf-8")
    client = TestClient(create_app(repo=FakeRepo()))

    response = client.get("/api/workspaces/browse", params={"path": str(tmp_path)})
    assert response.status_code == 200
    payload = response.json()
    assert payload["path"] == str(tmp_path.resolve())
    names = [entry["name"] for entry in payload["entries"]]
    assert "alpha" in names
    assert ".cache" in names
    assert "notes.txt" not in names
    assert payload["parent"] == str(tmp_path.resolve().parent)
    assert payload["shortcuts"]

    invalid = client.get(
        "/api/workspaces/browse", params={"path": str(tmp_path / "notes.txt")}
    )
    assert invalid.status_code == 400


def test_workspace_native_folder_picker_is_local_only(tmp_path, monkeypatch) -> None:
    from fastapi.testclient import TestClient
    from ops_agent.api import create_app
    from ops_agent.api_routers import workspaces as workspaces_router

    folder = tmp_path / "project"
    folder.mkdir()
    client = TestClient(create_app(repo=FakeRepo()))

    monkeypatch.setattr(workspaces_router, "_local_request", lambda request: True)
    monkeypatch.setattr(
        workspaces_router,
        "select_workspace_folders",
        lambda: [str(folder.resolve())],
    )
    response = client.post("/api/workspaces/browse-native")
    assert response.status_code == 200
    assert response.json()["paths"] == [str(folder.resolve())]

    monkeypatch.setattr(workspaces_router, "_local_request", lambda request: False)
    blocked = client.post("/api/workspaces/browse-native")
    assert blocked.status_code == 403

def test_local_settings_folder_picker_is_local_and_single(tmp_path, monkeypatch) -> None:
    from fastapi.testclient import TestClient
    from ops_agent.api import create_app
    from ops_agent.api_routers import settings as settings_router

    folder = tmp_path / "downloads"
    folder.mkdir()
    client = TestClient(create_app(repo=FakeRepo()))
    calls: list[tuple[str, bool]] = []

    def fake_picker(prompt: str, *, multiple: bool = True) -> list[str]:
        calls.append((prompt, multiple))
        return [str(folder.resolve())]

    monkeypatch.setattr(settings_router, "_local_request", lambda request: True)
    monkeypatch.setattr(settings_router, "select_workspace_folders", fake_picker)
    response = client.post("/api/settings/local/pick-folder")
    assert response.status_code == 200
    assert response.json()["paths"] == [str(folder.resolve())]
    assert calls == [("选择授权目录", False)]

    monkeypatch.setattr(settings_router, "_local_request", lambda request: False)
    blocked = client.post("/api/settings/local/pick-folder")
    assert blocked.status_code == 403


def test_native_folder_picker_prompt_and_single_selection(monkeypatch) -> None:
    import sys
    from pathlib import Path

    import pytest

    if sys.platform != "darwin":
        pytest.skip("osascript 选择器脚本仅在 macOS 上生成")

    from agent_ext_workspace import workspaces

    captured: dict[str, list[str]] = {}

    def fake_run(argv: list[str]) -> str:
        captured["argv"] = argv
        return "/tmp\n"

    monkeypatch.setattr(workspaces, "_run_folder_picker", fake_run)
    paths = workspaces.select_workspace_folders("选择授权目录", multiple=False)
    script = captured["argv"][-1]
    assert "选择授权目录" in script
    assert "multiple selections allowed" not in script
    assert paths == [str(Path("/tmp").resolve())]

def test_folder_picker_treats_localized_cancel_as_noop(monkeypatch) -> None:
    import subprocess

    from agent_ext_workspace import workspaces

    def fake_run(argv, **kwargs):
        return subprocess.CompletedProcess(
            argv,
            returncode=1,
            stdout="",
            stderr="14:48: execution error: 用户已取消。 (-128)",
        )

    monkeypatch.setattr(workspaces.subprocess, "run", fake_run)
    assert workspaces.select_workspace_folders("选择授权目录", multiple=False) == []
