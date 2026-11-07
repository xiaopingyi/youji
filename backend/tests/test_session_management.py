from fastapi.testclient import TestClient

from fakes import FakeRepo

from ops_agent.api import create_app


def make_client() -> tuple[TestClient, FakeRepo]:
    repo = FakeRepo()
    return TestClient(create_app(repo=repo)), repo


def test_rename_pin_and_mark_read() -> None:
    client, repo = make_client()
    first = client.post("/api/sessions", json={"title": "旧标题"}).json()
    second = client.post("/api/sessions", json={"title": "另一个会话"}).json()

    renamed = client.patch(
        f"/api/sessions/{first['id']}", json={"title": "  MySQL 3306 暴露排查  "}
    ).json()
    assert renamed["title"] == "MySQL 3306 暴露排查"
    assert client.patch(
        f"/api/sessions/{first['id']}", json={"title": "   "}
    ).status_code == 400

    pinned = client.patch(
        f"/api/sessions/{first['id']}", json={"pinned": True}
    ).json()
    assert pinned["pinned"] is True
    sessions = client.get("/api/sessions").json()
    assert sessions[0]["id"] == first["id"]
    assert any(item["id"] == second["id"] for item in sessions)

    repo.sessions[first["id"]].unread = True
    listed = client.get("/api/sessions").json()
    assert next(item for item in listed if item["id"] == first["id"])["unread"] is True
    read = client.post(f"/api/sessions/{first['id']}/read").json()
    assert read["unread"] is False


def test_answer_feedback_and_per_answer_usage() -> None:
    client, repo = make_client()
    session = client.post("/api/sessions", json={}).json()
    repo.add_message(session["id"], "user", "检查磁盘")
    assistant = repo.add_message(
        session["id"], "assistant", "磁盘使用率 16%，无需清理。", run_id="run-1"
    )
    repo.record_usage(
        run_id="run-1",
        session_id=session["id"],
        model="test-model",
        prompt_tokens=3200,
        completion_tokens=800,
        total_tokens=4000,
        usage_source="provider",
        latency_ms=900,
    )
    repo.record_usage(
        run_id="run-1",
        session_id=session["id"],
        model="test-model",
        prompt_tokens=1200,
        completion_tokens=300,
        total_tokens=1500,
        usage_source="provider",
        latency_ms=400,
    )

    messages = client.get(f"/api/sessions/{session['id']}/messages").json()
    answered = next(item for item in messages if item["id"] == assistant.id)
    assert answered["run_id"] == "run-1"
    assert answered["usage"] == {
        "prompt_tokens": 4400,
        "completion_tokens": 1100,
        "total_tokens": 5500,
        "calls": 2,
    }
    assert answered["feedback"] is None

    up = client.put(
        f"/api/sessions/{session['id']}/messages/{assistant.id}/feedback",
        json={"rating": "up"},
    )
    assert up.status_code == 200
    assert up.json()["rating"] == "up"
    assert up.json()["reasons"] == []

    down = client.put(
        f"/api/sessions/{session['id']}/messages/{assistant.id}/feedback",
        json={
            "rating": "down",
            "reasons": ["不完整", "不完整", " 不准确 "],
            "comment": "  没有说明清理建议  ",
        },
    ).json()
    assert down["rating"] == "down"
    assert down["reasons"] == ["不完整", "不准确"]
    assert down["comment"] == "没有说明清理建议"

    messages = client.get(f"/api/sessions/{session['id']}/messages").json()
    answered = next(item for item in messages if item["id"] == assistant.id)
    assert answered["feedback"]["rating"] == "down"
    assert answered["feedback"]["reasons"] == ["不完整", "不准确"]

    cleared = client.delete(
        f"/api/sessions/{session['id']}/messages/{assistant.id}/feedback"
    ).json()
    assert cleared["deleted"] is True
    messages = client.get(f"/api/sessions/{session['id']}/messages").json()
    assert next(
        item for item in messages if item["id"] == assistant.id
    )["feedback"] is None

    user_message = next(item for item in messages if item["role"] == "user")
    assert client.put(
        f"/api/sessions/{session['id']}/messages/{user_message['id']}/feedback",
        json={"rating": "up"},
    ).status_code == 400
    assert client.put(
        f"/api/sessions/{session['id']}/messages/{assistant.id}/feedback",
        json={"rating": "neutral"},
    ).status_code == 422


def test_run_status_is_visible_on_session_and_cleared_by_read() -> None:
    client, repo = make_client()
    session = client.post("/api/sessions", json={}).json()
    run = client.post(
        f"/api/sessions/{session['id']}/runs", json={"question": "检查磁盘"}
    ).json()

    item = next(
        item
        for item in client.get("/api/sessions").json()
        if item["id"] == session["id"]
    )
    assert item["last_run_status"] == "queued"
    assert item["unread"] is False

    claimed = repo.claim_next_run()
    assert claimed is not None and claimed.id == run["id"]
    item = next(
        item
        for item in client.get("/api/sessions").json()
        if item["id"] == session["id"]
    )
    assert item["last_run_status"] == "running"

    repo.finish_run(run["id"], status="succeeded", answer="磁盘正常")
    item = next(
        item
        for item in client.get("/api/sessions").json()
        if item["id"] == session["id"]
    )
    assert item["last_run_status"] == "succeeded"
    assert item["unread"] is True
    assert item["last_run_at"] is not None

    client.post(f"/api/sessions/{session['id']}/read")
    item = next(
        item
        for item in client.get("/api/sessions").json()
        if item["id"] == session["id"]
    )
    assert item["unread"] is False
    assert item["last_run_status"] == "succeeded"


def test_export_session_markdown_redacts_secrets() -> None:
    client, repo = make_client()
    session = client.post("/api/sessions", json={"title": "磁盘排查"}).json()
    repo.add_message(session["id"], "user", "帮我检查 Bearer sk-live-123456")
    repo.append_session_event(
        session["id"],
        kind="tool_call",
        role="assistant",
        payload={
            "tool_calls": [
                {
                    "id": "call-1",
                    "function": {
                        "name": "run_shell",
                        "arguments": (
                            '{"command": "cat /etc/app.conf", "token": "tok-secret"}'
                        ),
                    },
                }
            ]
        },
    )
    repo.append_session_event(
        session["id"],
        kind="tool_result",
        role="tool",
        tool_name="run_shell",
        content="password=supersecret\nservice ok",
        call_id="call-1",
    )
    run = repo.create_run(session["id"], "检查磁盘")
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="call-1",
        tool_name="run_shell",
        arguments={"command": "cat /etc/app.conf", "api_key": "sk-approval-secret"},
        summary="读取应用配置",
    )
    repo.decide_approval(approval.id, decision="approved", decided_by="tester")

    response = client.get(f"/api/sessions/{session['id']}/export")
    assert response.status_code == 200
    assert "text/markdown" in response.headers["content-type"]
    assert ".md" in response.headers["content-disposition"]
    body = response.text
    assert "# 磁盘排查" in body
    assert "## 对话与操作" in body
    assert "工具调用" in body
    assert "工具结果" in body
    assert "## 审批记录" in body
    assert "run_shell" in body
    assert "supersecret" not in body
    assert "sk-live-123456" not in body
    assert "tok-secret" not in body
    assert "sk-approval-secret" not in body


def test_session_supports_multiple_project_aliases() -> None:
    client, repo = make_client()
    created = client.post(
        "/api/sessions",
        json={"title": "多服务器", "project_aliases": ["xinjiapo", "hw-253"]},
    ).json()
    assert created["project_aliases"] == ["xinjiapo", "hw-253"]

    updated = client.patch(
        f"/api/sessions/{created['id']}",
        json={"project_aliases": ["hw-253", "nas"]},
    ).json()
    assert updated["project_aliases"] == ["hw-253", "nas"]
    assert updated["project_alias"] == "hw-253"
