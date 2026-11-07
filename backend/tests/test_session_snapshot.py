"""会话快照接口：消息、运行与运行历史一次返回。"""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient
from sqlalchemy import text

from ops_agent.api import create_app
from ops_agent.config import Settings
from core.db import init_db, make_engine, make_session_factory
from ops_agent.repo import SqlRepository


def _repo(tmp_path: Path) -> SqlRepository:
    settings = Settings(
        database_url=f"sqlite:///{tmp_path / 'snapshot.db'}",
        storage="local",
        target_hosts=("xinjiapo",),
    )
    engine = make_engine(settings)
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def test_tool_output_previews_collapse_and_clear_on_result(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    session = repo.create_session(title="预览")
    run = repo.create_run(session.id, "hi")
    repo.append_event(run.id, "tool_call", {"id": "call-1", "name": "run_shell"})
    repo.append_event(run.id, "tool_output_delta", {"id": "call-1", "content": "a"})
    repo.append_event(run.id, "tool_output_delta", {"id": "call-1", "content": "ab"})

    previews = [
        event
        for event in repo.list_events(run.id)
        if event.kind == "tool_output_delta"
    ]
    assert [event.payload["content"] for event in previews] == ["ab"]

    client = TestClient(create_app(repo=repo))
    history = client.get(f"/api/runs/{run.id}/events/history").json()
    assert "tool_output_delta" not in [item["kind"] for item in history]

    repo.append_event(
        run.id,
        "tool_result",
        {"id": "call-1", "name": "run_shell", "ok": True, "content": "ab"},
    )
    assert all(
        event.kind != "tool_output_delta" for event in repo.list_events(run.id)
    )


def test_session_snapshot_returns_messages_runs_and_history(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    session = repo.create_session(title="快照")
    run = repo.create_run(session.id, "hello")
    repo.append_event(
        run.id,
        "tool_call",
        {"id": "call-1", "name": "probe", "arguments": {}},
    )
    repo.append_event(run.id, "assistant_delta", {"content": "流式片段"})

    client = TestClient(create_app(repo=repo))
    response = client.get(f"/api/sessions/{session.id}/snapshot")
    assert response.status_code == 200
    payload = response.json()
    assert set(payload) >= {"messages", "runs", "run_events"}
    assert len(payload["runs"]) == 1
    assert len(payload["messages"]) >= 1
    kinds = [item["kind"] for item in payload["run_events"][run.id]]
    assert "tool_call" in kinds
    # 流式片段不回放
    assert "assistant_delta" not in kinds


def test_session_snapshot_missing_session_is_404(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    client = TestClient(create_app(repo=repo))
    assert client.get("/api/sessions/not-found/snapshot").status_code == 404


def test_cumulative_snapshots_keep_only_latest_per_block(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    session = repo.create_session(title="紧凑")
    run = repo.create_run(session.id, "hello")
    repo.append_event(run.id, "assistant_thinking", {"content": "一"})
    repo.append_event(run.id, "assistant_thinking", {"content": "一二"})
    repo.append_event(run.id, "assistant_delta", {"content": "答"})
    repo.append_event(run.id, "assistant_delta", {"content": "答案"})
    # 状态心跳不切段：仍属于同一段思考
    repo.append_event(run.id, "status", {"status": "running"})
    repo.append_event(run.id, "assistant_thinking", {"content": "一二三"})
    repo.append_event(run.id, "tool_call", {"id": "call-1", "name": "probe"})
    repo.append_event(run.id, "assistant_thinking", {"content": "第二段"})

    events = repo.list_events(run.id)
    thinking = [e.payload["content"] for e in events if e.kind == "assistant_thinking"]
    deltas = [e.payload["content"] for e in events if e.kind == "assistant_delta"]
    assert thinking == ["一二三", "第二段"]
    assert deltas == ["答案"]

    last_seq = events[-1].seq
    repo.append_event(run.id, "tool_result", {"content": "ok"})
    assert repo.list_events(run.id)[-1].seq > last_seq

    history = TestClient(create_app(repo=repo)).get(
        f"/api/runs/{run.id}/events/history"
    ).json()
    assert [
        item["payload"]["content"]
        for item in history
        if item["kind"] == "assistant_thinking"
    ] == ["一二三", "第二段"]


def test_backfill_compacts_legacy_cumulative_snapshots(tmp_path: Path) -> None:
    """升级前的旧库没有写入侧紧凑，启动回填按同一口径清掉前缀行。"""
    settings = Settings(
        database_url=f"sqlite:///{tmp_path / 'legacy.db'}",
        storage="local",
        target_hosts=("xinjiapo",),
    )
    engine = make_engine(settings)
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    session = repo.create_session(title="旧库")
    run = repo.create_run(session.id, "hello")

    with engine.begin() as conn:
        base = int(
            conn.execute(
                text(
                    "SELECT COALESCE(MAX(seq), 0) FROM run_events WHERE run_id = :run_id"
                ),
                {"run_id": run.id},
            ).scalar()
            or 0
        )
        for offset, (kind, content) in enumerate(
            [
                ("assistant_thinking", "一"),
                ("assistant_thinking", "一二"),
                ("assistant_delta", "答"),
                ("assistant_delta", "答案"),
                ("tool_call", "{}"),
                ("assistant_thinking", "新段"),
            ],
            start=1,
        ):
            conn.execute(
                text(
                    "INSERT INTO run_events (run_id, seq, kind, payload) "
                    "VALUES (:run_id, :seq, :kind, :payload)"
                ),
                {
                    "run_id": run.id,
                    "seq": base + offset,
                    "kind": kind,
                    "payload": json.dumps({"content": content}, ensure_ascii=False),
                },
            )

    from core.db.migrations import _compact_cumulative_run_events

    deleted = _compact_cumulative_run_events(engine, force=True)
    assert deleted == 2
    rows = [
        (event.kind, event.payload["content"])
        for event in repo.list_events(run.id)
        if event.kind.startswith("assistant_")
    ]
    assert rows == [
        ("assistant_thinking", "一二"),
        ("assistant_delta", "答案"),
        ("assistant_thinking", "新段"),
    ]
    # 跑过之后有记账，重复启动不再全表扫描
    assert _compact_cumulative_run_events(engine) == 0
