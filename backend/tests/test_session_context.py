from fakes import FakeRepo
from fastapi.testclient import TestClient

from ops_agent.api import create_app
from core.secret_store import SecretBox
from core.session_context import (
    compact_session_context,
    inspect_session_context,
)


def _add_events(repo: FakeRepo, session_id: str) -> None:
    repo.append_session_event(
        session_id, kind="message", role="user", content="检查磁盘和 nginx 状态"
    )
    repo.append_session_event(
        session_id,
        kind="tool_call",
        role="assistant",
        content='[{"function": {"name": "check_disk_usage"}}]',
    )
    repo.append_session_event(
        session_id,
        kind="tool_result",
        role="tool",
        tool_name="check_disk_usage",
        content="Filesystem Size Used Avail Use% Mounted on\n/dev/sda1 193G 31G 162G 16% /",
    )
    repo.append_session_event(
        session_id, kind="message", role="assistant", content="磁盘使用率 16%，状态正常。"
    )


def test_inspect_and_compact_session_context() -> None:
    repo = FakeRepo()
    session = repo.create_session("上下文测试")
    _add_events(repo, session.id)

    before = inspect_session_context(
        repo.list_session_events(session.id),
        budget_tokens=12000,
        model_window=81920,
    )
    assert before["event_count"] == 4
    assert before["projected_tokens"] > 0
    assert before["has_compaction"] is False
    assert any(segment["kind"] == "tool_result" for segment in before["segments"])

    result = compact_session_context(
        repo,
        session.id,
        budget_tokens=12000,
        model_window=81920,
        client=None,
        settings=None,
    )
    assert result["method"] == "deterministic"
    assert result["event_count"] == 4
    assert result["context"]["has_compaction"] is True
    assert result["context"]["live_event_count"] == 0
    assert result["context"]["segments"][0]["kind"] == "compaction"
    assert result["covered_event_id"] > 0

    repo.append_session_event(
        session.id, kind="message", role="user", content="继续检查内存"
    )
    after = inspect_session_context(
        repo.list_session_events(session.id),
        budget_tokens=12000,
        model_window=81920,
    )
    assert after["live_event_count"] == 1
    assert after["segments"][0]["kind"] == "compaction"
    assert after["segments"][-1]["label"] == "用户消息"


def test_context_api_inspect_and_compact(tmp_path, monkeypatch) -> None:
    repo = FakeRepo()
    client = TestClient(
        create_app(repo=repo, secret_box=SecretBox(tmp_path / "settings.key"))
    )
    provider = client.post(
        "/api/settings/model-providers",
        json={
            "name": "测试模型",
            "base_url": "http://10.0.0.1:10001/v1",
            "api_key": "k",
            "model": "Qwen3.8-27B",
            "is_default": True,
            "enabled": True,
        },
    ).json()
    assert provider["id"]
    session = client.post("/api/sessions", json={"title": "上下文 API"}).json()
    _add_events(repo, session["id"])

    inspected = client.get(f"/api/sessions/{session['id']}/context")
    assert inspected.status_code == 200
    assert inspected.json()["event_count"] == 4
    assert inspected.json()["active_run"] is False

    monkeypatch.setattr(
        "ops_agent.api_routers.sessions.build_chat_client",
        lambda settings: None,
    )
    compacted = client.post(f"/api/sessions/{session['id']}/context/compact")
    assert compacted.status_code == 200
    payload = compacted.json()
    assert payload["method"] == "deterministic"
    assert payload["context"]["has_compaction"] is True

    missing = client.get("/api/sessions/missing/context")
    assert missing.status_code == 404


def test_context_compact_blocked_by_active_run(tmp_path, monkeypatch) -> None:
    repo = FakeRepo()
    client = TestClient(
        create_app(repo=repo, secret_box=SecretBox(tmp_path / "settings.key"))
    )
    client.post(
        "/api/settings/model-providers",
        json={
            "name": "测试模型",
            "base_url": "http://10.0.0.1:10001/v1",
            "api_key": "k",
            "model": "Qwen3.8-27B",
            "is_default": True,
            "enabled": True,
        },
    )
    session = client.post("/api/sessions", json={"title": "运行中"}).json()
    _add_events(repo, session["id"])
    run = client.post(
        f"/api/sessions/{session['id']}/runs", json={"question": "继续检查"}
    ).json()
    repo.runs[run["id"]].status = "running"

    monkeypatch.setattr(
        "ops_agent.api_routers.sessions.build_chat_client",
        lambda settings: None,
    )
    response = client.post(f"/api/sessions/{session['id']}/context/compact")
    assert response.status_code == 409
