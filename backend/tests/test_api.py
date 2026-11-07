from fastapi.testclient import TestClient
from fakes import FakeEmbedder, FakeRepo, _now

from ops_agent.api import create_app
from core.context_store import ContextStore


def make_client() -> tuple[TestClient, FakeRepo]:
    repo = FakeRepo()
    app = create_app(repo=repo)
    return TestClient(app), repo


def test_health_and_session_flow() -> None:
    client, _ = make_client()
    assert client.get("/api/health").json() == {"status": "ok"}

    created = client.post("/api/sessions", json={"title": "排查磁盘"}).json()
    assert created["title"] == "排查磁盘"

    sessions = client.get("/api/sessions").json()
    assert len(sessions) == 1

    run = client.post(
        f"/api/sessions/{created['id']}/runs", json={"question": "磁盘够吗"}
    ).json()
    assert run["status"] == "queued"
    assert run["question"] == "磁盘够吗"

    detail = client.get(f"/api/runs/{run['id']}").json()
    assert detail["status"] == "queued"

    messages = client.get(f"/api/sessions/{created['id']}/messages").json()
    assert messages[-1]["content"] == "磁盘够吗"

    runs = client.get(f"/api/sessions/{created['id']}/runs").json()
    assert [r["id"] for r in runs] == [run["id"]]


def test_cancel_queued_run() -> None:
    client, _ = make_client()
    session = client.post("/api/sessions", json={}).json()
    run = client.post(
        f"/api/sessions/{session['id']}/runs", json={"question": "检查服务"}
    ).json()

    cancelled = client.post(f"/api/runs/{run['id']}/cancel").json()
    assert cancelled["status"] == "cancelled"


def test_not_found_responses() -> None:
    client, _ = make_client()
    assert client.get("/api/runs/unknown").status_code == 404
    assert client.get("/api/sessions/unknown/messages").status_code == 404
    assert (
        client.post("/api/sessions/unknown/runs", json={"question": "x"}).status_code == 404
    )
    assert client.post("/api/runs/unknown/cancel").status_code == 404
    assert client.delete("/api/sessions/unknown").status_code == 404


def test_delete_session() -> None:
    client, _ = make_client()
    session = client.post("/api/sessions", json={"title": "临时"}).json()
    assert client.delete(f"/api/sessions/{session['id']}").status_code == 200
    assert client.get("/api/sessions").json() == []


def test_context_ref_endpoint(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path / "data"))
    client, repo = make_client()
    session = repo.create_session()
    store = ContextStore(repo, threshold_bytes=1024)
    stored = store.archive(
        session_id=session.id,
        run_id=None,
        call_id="call_1",
        content="完整工具输出：" + "日志" * 3000,
        label="run_command",
    )

    response = client.get(f"/api/context-refs/{stored.ref}")
    assert response.status_code == 200
    payload = response.json()
    assert payload["id"] == stored.ref
    assert payload["content"].startswith("完整工具输出：")
    assert payload["size_bytes"] > 0
    assert client.get("/api/context-refs/ctx_missing").status_code == 404


def test_events_stream_replays_and_finishes() -> None:
    client, repo = make_client()
    session = repo.create_session()
    run = repo.create_run(session.id, "磁盘够吗")
    repo.append_event(run.id, "tool_call", {"id": "c1", "name": "check_disk_usage"})
    repo.append_event(run.id, "answer", {"content": "磁盘充足"})
    repo.finish_run(run.id, status="succeeded", answer="磁盘充足")

    with client.stream("GET", f"/api/runs/{run.id}/events") as response:
        assert response.status_code == 200
        body = "".join(response.iter_text())

    assert "event: tool_call" in body
    assert "event: answer" in body
    assert "磁盘充足" in body
    assert "event: status" in body


def test_event_history_merges_stream_fragments_and_redacts() -> None:
    client, repo = make_client()
    session = repo.create_session()
    run = repo.create_run(session.id, "检查服务")
    repo.append_event(run.id, "assistant_thinking", {"content": "thinking"})
    repo.append_event(run.id, "assistant_delta", {"content": "partial"})
    repo.append_event(run.id, "assistant_thinking", {"content": "thinking more"})
    repo.append_event(run.id, "tool_call", {"id": "c1", "name": "run_shell"})
    repo.append_event(run.id, "assistant_thinking", {"content": "second"})
    repo.append_event(run.id, "tool_result", {"content": "Authorization: Bearer secret-value"})

    response = client.get(f"/api/runs/{run.id}/events/history")
    assert response.status_code == 200
    items = response.json()
    kinds = [item["kind"] for item in items if item["kind"] != "status"]
    assert "assistant_delta" not in kinds
    # 连续思考快照合并为一段，只保留最新内容；后续思考单独成段
    thinking = [item for item in items if item["kind"] == "assistant_thinking"]
    assert [item["payload"]["content"] for item in thinking] == ["thinking more", "second"]
    assert kinds == ["assistant_thinking", "tool_call", "assistant_thinking", "tool_result"]
    assert "secret-value" not in response.text
    assert client.get("/api/runs/missing/events/history").status_code == 404


def test_first_question_auto_titles_default_session() -> None:
    from ops_agent.api_routers.runs import _derive_session_title

    client, repo = make_client()
    session = client.post(
        "/api/sessions", json={"title": "新的运维会话"}
    ).json()
    question = (
        "帮我看看这个服务器上的 embykeeper 服务状态，"
        "并检查最近的日志和重启记录"
    )
    response = client.post(
        f"/api/sessions/{session['id']}/runs", json={"question": question}
    )
    assert response.status_code == 201
    sessions = client.get("/api/sessions").json()
    item = next(entry for entry in sessions if entry["id"] == session["id"])
    assert item["title"] == _derive_session_title(question)
    assert item["title"] != "新的运维会话"
    assert len(item["title"]) <= 33

    # 第二条消息不再改标题
    client.post(
        f"/api/sessions/{session['id']}/runs", json={"question": "继续"}
    )
    sessions = client.get("/api/sessions").json()
    item = next(entry for entry in sessions if entry["id"] == session["id"])
    assert item["title"] == _derive_session_title(question)


def test_manual_session_title_is_preserved() -> None:
    client, repo = make_client()
    session = client.post(
        "/api/sessions", json={"title": "生产环境巡检"}
    ).json()
    client.post(
        f"/api/sessions/{session['id']}/runs",
        json={"question": "帮我检查一下磁盘使用率"},
    )
    sessions = client.get("/api/sessions").json()
    item = next(entry for entry in sessions if entry["id"] == session["id"])
    assert item["title"] == "生产环境巡检"


def test_friendly_model_errors() -> None:
    from core.model_errors import friendly_model_error

    no_channel = (
        "Error code: 503 - {'error': {'code': 'model_not_found', "
        "'message': '分组 玩具 下模型 deepseek-v4.1-flash 无可用渠道（distributor）'}}"
    )
    message = friendly_model_error(Exception(no_channel))
    assert message is not None
    assert "模型" in message and "不可用" in message

    assert "限流" in (friendly_model_error("429 Too Many Requests") or "")
    assert "额度" in (friendly_model_error("insufficient quota") or "")
    assert "鉴权" in (friendly_model_error("401 invalid_api_key") or "")
    assert friendly_model_error("普通业务错误") is None


def test_cancel_run_signals_running_command() -> None:
    from core.run_context import clear_cancel, is_cancelled

    client, repo = make_client()
    session = client.post("/api/sessions", json={"title": "取消测试"}).json()
    run = client.post(
        f"/api/sessions/{session['id']}/runs", json={"question": "跑一个长命令"}
    ).json()
    repo.update_run_status(run["id"], "running")
    try:
        response = client.post(f"/api/runs/{run['id']}/cancel")
        assert response.status_code == 200
        # 同一进程内立即置位，长命令的 watcher 会立刻杀掉进程组
        assert is_cancelled(run["id"])
    finally:
        clear_cancel(run["id"])


def test_events_stream_respects_after_parameter() -> None:
    client, repo = make_client()
    session = repo.create_session()
    run = repo.create_run(session.id, "问题")
    repo.append_event(run.id, "tool_call", {"id": "c1"})
    repo.append_event(run.id, "answer", {"content": "答案"})
    repo.finish_run(run.id, status="succeeded", answer="答案")

    # 序号 1 是创建运行时的 queued 状态，2 才是 tool_call
    with client.stream("GET", f"/api/runs/{run.id}/events?after=2") as response:
        body = "".join(response.iter_text())

    assert "event: tool_call" not in body
    assert "event: answer" in body


def test_approval_decision_endpoint() -> None:
    client, repo = make_client()
    session = repo.create_session()
    run = repo.create_run(session.id, "重启服务")
    run.status = "waiting_approval"
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="c1",
        tool_name="restart_service",
        arguments={"host": "xinjiapo", "service": "ops-agent-demo.service"},
        summary="重启服务 ops-agent-demo.service（主机 xinjiapo）",
    )

    listed = client.get(f"/api/runs/{run.id}/approvals").json()
    assert len(listed) == 1
    assert listed[0]["status"] == "pending"

    first = client.post(f"/api/approvals/{approval.id}/decision", json={"decision": "approved"})
    assert first.status_code == 200
    assert first.json()["outcome"] == "ok"
    assert repo.get_run(run.id).status == "queued"

    again = client.post(f"/api/approvals/{approval.id}/decision", json={"decision": "approved"})
    assert again.status_code == 200
    assert again.json()["outcome"] == "already_same"

    conflict = client.post(f"/api/approvals/{approval.id}/decision", json={"decision": "rejected"})
    assert conflict.status_code == 409

    missing = client.post("/api/approvals/not-exist/decision", json={"decision": "approved"})
    assert missing.status_code == 404


def test_expired_approval_decision_fails_run() -> None:
    client, repo = make_client()
    session = repo.create_session()
    run = repo.create_run(session.id, "重启服务")
    repo.update_run_status(run.id, "waiting_approval")
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="c1",
        tool_name="restart_service",
        arguments={"host": "xinjiapo", "service": "ops-agent-demo.service"},
        summary="重启服务 ops-agent-demo.service（主机 xinjiapo）",
        ttl_minutes=-1,
    )

    response = client.post(
        f"/api/approvals/{approval.id}/decision", json={"decision": "approved"}
    )

    assert response.status_code == 409
    assert response.json()["detail"] == "审批已过期，需要重新发起"
    assert repo.get_approval(approval.id).status == "expired"
    assert repo.get_run(run.id).status == "failed"


def test_knowledge_endpoints() -> None:
    repo = FakeRepo()
    app = create_app(repo=repo, embedder=FakeEmbedder())
    client = TestClient(app)

    created = client.post(
        "/api/knowledge/documents",
        json={
            "title": "磁盘手册",
            "content": "磁盘空间告警处理：先 df -h 再清理日志。",
            "visibility": "public",
        },
    )
    assert created.status_code == 201
    assert created.json()["chunk_count"] >= 1

    documents = client.get("/api/knowledge/documents").json()
    assert len(documents) == 1
    assert documents[0]["title"] == "磁盘手册"

    hits = client.post("/api/knowledge/search", json={"query": "磁盘满了", "top_k": 3}).json()
    assert hits
    assert hits[0]["title"] == "磁盘手册"

    document_id = created.json()["id"]
    assert client.delete(f"/api/knowledge/documents/{document_id}").status_code == 200
    assert client.get("/api/knowledge/documents").json() == []
    assert client.delete(f"/api/knowledge/documents/{document_id}").status_code == 404
    assert client.post("/api/knowledge/search", json={"query": "x"}).json() == []


def test_library_and_agent_endpoints() -> None:
    client, repo = make_client()

    created = client.post(
        "/api/library", json={"kind": "prompt", "name": "诊断提示词", "content": "先收集证据"}
    ).json()
    assert created["kind"] == "prompt"

    published = client.post(f"/api/library/{created['id']}/publish")
    assert published.status_code == 201
    assert published.json()["version"] == 1

    listed = client.get("/api/library?kind=prompt").json()
    assert len(listed) == 1

    agent = client.post(
        "/api/agents",
        json={
            "name": "磁盘专家",
            "draft_config": {"prompt_item_id": created["id"], "tools": ["check_disk_usage"]},
        },
    ).json()
    assert agent["published_version_id"] is None

    session = client.post("/api/sessions", json={}).json()
    blocked = client.post(
        f"/api/sessions/{session['id']}/runs", json={"question": "q", "agent_id": agent["id"]}
    )
    assert blocked.status_code == 409

    version = client.post(f"/api/agents/{agent['id']}/publish")
    assert version.status_code == 201
    assert version.json()["version"] == 1
    assert "先收集证据" in version.json()["config"]["system_prompt"]

    run = client.post(
        f"/api/sessions/{session['id']}/runs",
        json={"question": "磁盘怎么样", "agent_id": agent["id"]},
    ).json()
    assert run["agent_version_id"] == version.json()["id"]

    versions = client.get(f"/api/agents/{agent['id']}/versions").json()
    assert len(versions) == 1

    missing_agent = client.post(
        f"/api/sessions/{session['id']}/runs", json={"question": "q", "agent_id": "nope"}
    )
    assert missing_agent.status_code == 404


def test_usage_endpoints() -> None:
    client, repo = make_client()
    repo.record_usage(
        run_id=None,
        session_id=None,
        model="qwen3:4b",
        prompt_tokens=10,
        completion_tokens=5,
        total_tokens=15,
        usage_source="provider",
        latency_ms=120,
        cost_usd=0.0012,
    )
    repo.record_usage(
        run_id=None,
        session_id=None,
        model="qwen3:4b",
        prompt_tokens=8,
        completion_tokens=4,
        total_tokens=12,
        usage_source="estimated",
        latency_ms=80,
        cost_usd=0.0006,
    )

    summary = client.get("/api/usage/summary?days=7").json()
    assert summary["totals"]["calls"] == 2
    assert summary["totals"]["total_tokens"] == 27
    assert summary["totals"]["provider_calls"] == 1
    assert round(summary["totals"]["cost_usd"], 6) == 0.0018
    assert summary["totals"]["estimated_calls"] == 1
    assert summary["by_model"][0]["model"] == "qwen3:4b"
    assert round(summary["by_model"][0]["cost_usd"], 6) == 0.0018

    session = repo.create_session()
    failed = repo.create_run(session.id, "失败问题")
    failed.status = "failed"
    failed.error = "boom"
    failed.finished_at = _now()

    alerts = client.get("/api/usage/alerts").json()
    assert alerts["failed_runs"][0]["question"] == "失败问题"
    assert alerts["failed_runs"][0]["error"] == "boom"


def test_evaluation_endpoints() -> None:
    client, repo = make_client()
    run = repo.create_eval_run(name="A/B", variant_a="A v1", variant_b="B v1")
    repo.finish_eval_run(run.id, {"A": {"hit_rate": 1.0}, "B": {"hit_rate": 0.5}})

    listed = client.get("/api/evaluations").json()
    assert len(listed) == 1
    assert listed[0]["name"] == "A/B"

    repo.add_eval_result(
        eval_run_id=run.id,
        case_name="磁盘",
        variant="A",
        answer="df -h",
        hit=True,
        latency_ms=100,
        total_tokens=20,
    )
    detail = client.get(f"/api/evaluations/{run.id}").json()
    assert detail["results"][0]["case_name"] == "磁盘"
    assert client.get("/api/evaluations/nope").status_code == 404


def test_client_tool_result_endpoint() -> None:
    client, repo = make_client()
    session = client.post("/api/sessions", json={"title": "客户端工具"}).json()
    run = client.post(
        f"/api/sessions/{session['id']}/runs", json={"question": "执行客户端工具"}
    ).json()
    repo.ensure_client_tool_call(
        run_id=run["id"],
        call_id="call-1",
        tool_name="client__echo",
        arguments={"text": "hello"},
    )
    repo.update_run_status(run["id"], "waiting_client_tool")

    listed = client.get(f"/api/runs/{run['id']}/client-tools").json()
    assert listed[0]["status"] == "pending"

    response = client.post(
        f"/api/runs/{run['id']}/client-tools/call-1/result",
        json={"content": "hello-client", "is_error": False},
    )
    assert response.status_code == 200
    assert response.json()["status"] == "completed"
    assert client.get(f"/api/runs/{run['id']}").json()["status"] == "queued"

    duplicate = client.post(
        f"/api/runs/{run['id']}/client-tools/call-1/result",
        json={"content": "again"},
    )
    assert duplicate.status_code == 200
    assert duplicate.json()["status"] == "completed"
    assert duplicate.json()["result_content"] == "hello-client"


def test_knowledge_documents_are_workspace_scoped(tmp_path) -> None:
    repo = FakeRepo()
    workspace = repo.create_workspace(
        name="测试工作区",
        description=None,
        folders=[str(tmp_path)],
        instructions=None,
    )
    client = TestClient(create_app(repo=repo, embedder=FakeEmbedder()))

    global_doc = client.post(
        "/api/knowledge/documents",
        json={"title": "全局手册", "content": "通用磁盘处置规范", "visibility": "public"},
    ).json()
    project_doc = client.post(
        "/api/knowledge/documents",
        json={
            "title": "项目手册",
            "content": "xinjiapo 专属磁盘处置规范",
            "visibility": "public",
            "workspace_id": workspace.id,
        },
    ).json()

    assert global_doc["workspace_id"] is None
    assert project_doc["workspace_id"] == workspace.id

    scoped_hits = client.post(
        "/api/knowledge/search",
        json={"query": "磁盘处置", "workspace_id": workspace.id},
    ).json()
    assert {hit["title"] for hit in scoped_hits} == {"全局手册", "项目手册"}

    global_hits = client.post(
        "/api/knowledge/search", json={"query": "磁盘处置"}
    ).json()
    assert {hit["title"] for hit in global_hits} == {"全局手册"}

    project_documents = client.get(
        f"/api/knowledge/documents?workspace_id={workspace.id}"
    ).json()
    assert [document["title"] for document in project_documents] == ["项目手册"]
