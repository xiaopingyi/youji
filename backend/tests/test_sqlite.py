import sqlite3
from pathlib import Path

import pytest
from fakes import FakeEmbedder

from sqlalchemy import inspect, text

from core.checkpointer import open_checkpointer
from ops_agent.config import Settings
from core.db import MessageRecord, init_db, make_engine, make_session_factory
from core.rag import ingest_document
from ops_agent.repo import SqlRepository
from core.storage import ensure_database_url


def make_sqlite_repo(tmp_path: Path) -> tuple[Settings, SqlRepository]:
    settings = Settings(
        database_url=f"sqlite:///{tmp_path / 'ops-agent.db'}",
        storage="local",
        model="test-model",
        target_hosts=("xinjiapo",),
    )
    engine = make_engine(settings)
    init_db(engine)
    return settings, SqlRepository(make_session_factory(engine))


def test_init_db_adds_mcp_trust_column_to_existing_sqlite(tmp_path: Path) -> None:
    database_path = tmp_path / "legacy.db"
    connection = sqlite3.connect(database_path)
    connection.execute(
        """
        CREATE TABLE mcp_servers (
            id VARCHAR(36) PRIMARY KEY,
            name VARCHAR(64),
            description VARCHAR(500),
            command VARCHAR(500),
            args JSON,
            env_ciphertext TEXT,
            enabled BOOLEAN NOT NULL DEFAULT 1,
            approval_mode VARCHAR(16) NOT NULL DEFAULT 'auto',
            allowed_tools JSON,
            timeout_seconds INTEGER NOT NULL DEFAULT 30,
            created_at DATETIME,
            updated_at DATETIME
        )
        """
    )
    connection.commit()
    connection.close()

    settings = Settings(
        database_url=f"sqlite:///{database_path}",
        storage="local",
        target_hosts=("xinjiapo",),
    )
    engine = make_engine(settings)
    init_db(engine)

    columns = {item["name"] for item in inspect(engine).get_columns("mcp_servers")}
    assert "trust_readonly_annotations" in columns
    assert "preset_id" in columns
    approval_columns = {
        item["name"] for item in inspect(engine).get_columns("approvals")
    }
    assert "lease_scope" in approval_columns
    run_columns = {item["name"] for item in inspect(engine).get_columns("runs")}
    assert "parent_run_id" in run_columns
    assert "capability_leases" in inspect(engine).get_table_names()


def test_delete_session_removes_capability_leases(tmp_path: Path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    session = repo.create_session("租约清理")
    run = repo.create_run(session.id, "检查")
    repo.create_lease(
        session_id=session.id,
        run_id=run.id,
        approval_id=None,
        scope={
            "tool": "restart_service",
            "source": "builtin",
            "host": "xinjiapo",
            "resource": "nginx",
            "kind": "service",
            "label": "xinjiapo · 重启服务 nginx",
        },
        created_by="tester",
        minutes=30,
    )
    assert repo.list_leases(session.id, active_only=False)
    assert repo.delete_session(session.id) is True
    assert repo.list_leases(session.id, active_only=False) == []


def test_storage_mode_resolution(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path))
    local = ensure_database_url(Settings(storage="local"))
    assert local.database_url == f"sqlite:///{tmp_path / 'ops-agent.db'}"

    # PostgreSQL 模式已冻结：显式 postgres 或 PG 连接串都直接拒绝
    postgres_url = "postgresql://user:pass@localhost:5432/db"
    with pytest.raises(RuntimeError, match="仅支持 SQLite"):
        ensure_database_url(
            Settings(storage="postgres", database_url=postgres_url)
        )
    with pytest.raises(RuntimeError):
        ensure_database_url(Settings(storage="postgres"))
    with pytest.raises(RuntimeError, match="仅支持 SQLite"):
        ensure_database_url(Settings(storage="auto", database_url=postgres_url))


def test_sqlite_run_claim_serializes_same_session(tmp_path: Path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    first_session = repo.create_session("one")
    second_session = repo.create_session("two")
    first_run = repo.create_run(first_session.id, "first")
    second_run = repo.create_run(second_session.id, "second")
    blocked_run = repo.create_run(first_session.id, "blocked")

    claimed = repo.claim_next_run()
    assert claimed is not None
    assert claimed.id in {first_run.id, second_run.id, blocked_run.id}
    assert claimed.status == "running"
    claimed_session = claimed.session_id

    next_claimed = repo.claim_next_run()
    assert next_claimed is not None
    assert next_claimed.session_id != claimed_session

    # 同会话的 queued run 必须等当前运行结束
    repo.finish_run(claimed.id, status="succeeded", answer="ok")
    repo.finish_run(next_claimed.id, status="succeeded", answer="ok")
    third = repo.claim_next_run()
    assert third is not None
    # first_session 有两个运行，前两个认领各取一个会话后，第三个一定属于 first_session
    assert third.session_id == first_session.id
    assert {claimed.id, next_claimed.id, third.id} == {
        first_run.id,
        second_run.id,
        blocked_run.id,
    }


def test_sqlite_knowledge_search_uses_python_cosine(tmp_path: Path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    document = ingest_document(
        repo,
        FakeEmbedder(),
        title="磁盘手册",
        content="磁盘空间不足时先检查大文件和日志。",
        visibility="public",
    )
    assert document.chunk_count >= 1

    hits = repo.search_chunks(
        [1.0, 0.0, 0.0] + [0.0] * 1021,
        visibility="public",
        top_k=3,
    )
    assert hits
    assert hits[0]["document_id"] == document.id
    assert hits[0]["title"] == "磁盘手册"
    assert hits[0]["score"] > 0.9


def test_sqlite_checkpointer_opens(tmp_path: Path) -> None:
    settings, _ = make_sqlite_repo(tmp_path)
    with open_checkpointer(settings) as checkpointer:
        assert checkpointer is not None


def test_sqlite_datetimes_are_timezone_aware(tmp_path: Path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    session = repo.create_session("approval")
    run = repo.create_run(session.id, "restart")
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="call-1",
        tool_name="restart_service",
        arguments={"host": "xinjiapo", "service": "ops-agent-demo.service"},
        summary="restart",
    )
    assert approval.expires_at.tzinfo is not None
    assert not repo.is_approval_expired(approval.id)

    outcome, record = repo.decide_approval(
        approval.id, decision="approved", decided_by="test"
    )
    assert outcome in {"ok", "approved"}
    assert record is not None
    assert record.status == "approved"
    assert record.decided_at is not None
    assert record.decided_at.tzinfo is not None


def test_sqlite_init_adds_context_budget_column(tmp_path: Path) -> None:
    settings = Settings(database_url=f"sqlite:///{tmp_path / 'legacy.db'}", storage="local")
    engine = make_engine(settings)
    with engine.begin() as connection:
        connection.execute(
            text(
                "CREATE TABLE app_settings ("
                "id VARCHAR(36) PRIMARY KEY, "
                "default_max_iterations INTEGER NOT NULL DEFAULT 8, "
                "default_knowledge_scope VARCHAR(16) NOT NULL DEFAULT 'public', "
                "default_system_prompt TEXT, "
                "approval_ttl_minutes INTEGER NOT NULL DEFAULT 30)"
            )
        )
    init_db(engine)
    columns = {item["name"] for item in inspect(engine).get_columns("app_settings")}
    assert "context_max_tokens" in columns
    assert "context_ref_retention_days" in columns
    assert {
        "run_max_total_tokens",
        "run_max_active_seconds",
        "run_max_tool_calls",
        "run_max_cost_usd",
    } <= columns
    provider_columns = {
        item["name"] for item in inspect(engine).get_columns("model_providers")
    }
    assert {
        "context_window",
        "max_output_tokens",
        "input_price_per_million",
        "output_price_per_million",
    } <= provider_columns
    tables = set(inspect(engine).get_table_names())
    assert {"session_events", "context_refs"} <= tables
    assert "cost_usd" in {
        item["name"] for item in inspect(engine).get_columns("usage_records")
    }


def test_backfill_session_events_from_legacy_messages(tmp_path: Path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    session = repo.create_session("旧会话")
    factory = make_session_factory(make_engine(Settings(
        database_url=f"sqlite:///{tmp_path / 'ops-agent.db'}", storage="local"
    )))
    with factory() as db:
        db.add(MessageRecord(session_id=session.id, role="user", content="旧问题", attachment_ids=[]))
        db.add(MessageRecord(session_id=session.id, role="assistant", content="旧回答", attachment_ids=[]))
        db.commit()

    assert repo.backfill_session_events() == 2
    events = repo.list_session_events(session.id)
    assert [(event.role, event.content) for event in events] == [
        ("user", "旧问题"),
        ("assistant", "旧回答"),
    ]
    assert repo.backfill_session_events() == 0


def test_message_feedback_and_per_run_usage(tmp_path: Path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    session = repo.create_session("反馈测试")
    assistant = repo.add_message(
        session.id, "assistant", "磁盘正常", run_id="run-feedback"
    )
    repo.record_usage(
        run_id="run-feedback",
        session_id=session.id,
        model="qwen",
        prompt_tokens=3000,
        completion_tokens=600,
        total_tokens=3600,
        usage_source="provider",
        latency_ms=500,
    )
    repo.record_usage(
        run_id="run-feedback",
        session_id=session.id,
        model="qwen",
        prompt_tokens=1000,
        completion_tokens=200,
        total_tokens=1200,
        usage_source="provider",
        latency_ms=300,
    )

    assert repo.assistant_message_run_ids(session.id) == {
        assistant.id: "run-feedback"
    }
    assert repo.run_usage_totals(["run-feedback"])["run-feedback"] == {
        "prompt_tokens": 4000,
        "completion_tokens": 800,
        "total_tokens": 4800,
        "calls": 2,
    }

    feedback = repo.upsert_message_feedback(
        session_id=session.id,
        message_id=assistant.id,
        run_id="run-feedback",
        rating="down",
        reasons=["不完整"],
        comment="缺少建议",
    )
    assert feedback.rating == "down"
    assert repo.list_message_feedback(session.id)[0].reasons == ["不完整"]

    updated = repo.upsert_message_feedback(
        session_id=session.id,
        message_id=assistant.id,
        run_id="run-feedback",
        rating="up",
        reasons=[],
        comment=None,
    )
    assert updated.id == feedback.id
    assert updated.rating == "up"
    assert repo.delete_message_feedback(session.id, assistant.id) is True
    assert repo.list_message_feedback(session.id) == []


def test_sqlite_usage_summary_includes_cost(tmp_path: Path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    repo.record_usage(
        run_id=None,
        session_id=None,
        model="qwen",
        prompt_tokens=10,
        completion_tokens=5,
        total_tokens=15,
        usage_source="provider",
        latency_ms=10,
        cost_usd=0.0012,
    )
    session = repo.create_session("用量测试")
    failed = repo.create_run(session.id, "会失败的运行")
    repo.finish_run(failed.id, status="failed", error="boom")
    succeeded = repo.create_run(session.id, "会成功的运行")
    repo.finish_run(succeeded.id, status="succeeded", answer="ok")

    summary = repo.usage_summary()
    assert summary["totals"]["cost_usd"] == 0.0012
    assert summary["totals"]["p50_latency_ms"] == 10.0
    assert summary["totals"]["p95_latency_ms"] == 10.0
    assert summary["run_stats"] == {
        "total": 2,
        "succeeded": 1,
        "failed": 1,
        "cancelled": 0,
        "active": 0,
    }
    assert summary["top_errors"] == [{"error": "boom", "count": 1}]
    assert summary["by_model"][0]["cost_usd"] == 0.0012
    assert summary["by_day"][0]["cost_usd"] == 0.0012
    assert summary["by_day"][0]["runs"] == 2
    assert summary["by_day"][0]["failed_runs"] == 1


def test_sqlite_usage_summary_groups_by_session(tmp_path: Path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    cheap = repo.create_session("便宜的会话")
    pricey = repo.create_session("昂贵的会话")
    repo.record_usage(
        run_id=None,
        session_id=cheap.id,
        model="qwen",
        prompt_tokens=10,
        completion_tokens=5,
        total_tokens=15,
        usage_source="provider",
        latency_ms=10,
        cost_usd=0.001,
    )
    repo.record_usage(
        run_id=None,
        session_id=pricey.id,
        model="qwen",
        prompt_tokens=100,
        completion_tokens=50,
        total_tokens=150,
        usage_source="provider",
        latency_ms=20,
        cost_usd=0.02,
    )

    sessions = repo.usage_summary()["by_session"]
    assert [item["title"] for item in sessions] == ["昂贵的会话", "便宜的会话"]
    assert sessions[0]["session_id"] == pricey.id
    assert sessions[0]["total_tokens"] == 150
    assert sessions[0]["cost_usd"] == 0.02
    assert sessions[0]["last_used_at"]


def test_session_search_skips_search_echo_and_normalizes_long_output(
    tmp_path: Path,
) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    session = repo.create_session("历史检索")
    repo.append_session_event(
        session.id,
        kind="message",
        role="user",
        content="中危问题：SSH 暴力破解建议加 fail2ban",
    )
    repo.append_session_event(
        session.id,
        kind="tool_result",
        role="tool",
        tool_name="run_shell",
        content="中危 " * 5000,
    )
    repo.append_session_event(
        session.id,
        kind="tool_result",
        role="tool",
        tool_name="search_session_history",
        content="本会话历史检索结果：" + "中危 " * 20,
    )

    results = repo.search_session_events(session.id, "中危", limit=10)

    assert results
    assert all(item["tool_name"] != "search_session_history" for item in results)
    assert results[0]["kind"] == "message"
    assert "中危" in results[0]["snippet"]
    assert len(results[0]["snippet"]) <= 402


def test_fail_orphaned_runs_marks_running_failed_but_keeps_queued(
    tmp_path: Path,
) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    session = repo.create_session("中断测试")
    orphan = repo.create_run(session.id, "会中断的运行")
    queued = repo.create_run(session.id, "排队中的运行")
    repo.update_run_status(orphan.id, "running")

    assert repo.fail_orphaned_runs() == 1

    orphan_after = repo.get_run(orphan.id)
    assert orphan_after is not None
    assert orphan_after.status == "failed"
    assert orphan_after.finished_at is not None
    assert "服务重启" in (orphan_after.error or "")
    assert repo.get_run(queued.id).status == "queued"
    assert repo.get_session(session.id).last_run_status == "failed"
    assert any(
        event.kind == "error" for event in repo.list_events(orphan.id)
    )


def test_make_engine_rejects_postgres_urls() -> None:
    from core.db import make_engine
    from ops_agent.config import Settings

    with pytest.raises(RuntimeError, match="仅支持 SQLite"):
        make_engine(Settings(database_url="postgresql://u:p@localhost:5432/db"))
