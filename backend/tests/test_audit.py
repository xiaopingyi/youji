import json
from pathlib import Path

from fastapi.testclient import TestClient
from fakes import FakeRepo

from ops_agent.api import create_app
from ops_agent.config import Settings
from core.db import init_db, make_engine, make_session_factory
from ops_agent.repo import SqlRepository
from core.secret_store import SecretBox


def make_sqlite_repo(tmp_path: Path) -> SqlRepository:
    settings = Settings(
        database_url=f"sqlite:///{tmp_path / 'audit.db'}",
        storage="local",
        model="test-model",
        target_hosts=("xinjiapo",),
    )
    engine = make_engine(settings)
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def test_tool_and_approval_events_are_audited_and_redacted(tmp_path: Path) -> None:
    repo = make_sqlite_repo(tmp_path)
    session = repo.create_session("审计测试")
    run = repo.create_run(session.id, "检查磁盘")

    repo.append_event(
        run.id,
        "tool_call",
        {
            "id": "call-1",
            "name": "run_shell",
            "arguments": json.dumps(
                {"command": "echo 'SuperSecret!' | sudo -S ls /root"}
            ),
        },
    )
    repo.append_event(
        run.id,
        "tool_result",
        {
            "id": "call-1",
            "name": "run_shell",
            "ok": False,
            "content": "执行失败：timed out",
            "size_bytes": 18,
        },
    )
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="call-2",
        tool_name="restart_service",
        arguments={"service": "nginx"},
        summary="重启 nginx",
    )
    repo.append_event(
        run.id,
        "approval_required",
        {
            "approval_id": approval.id,
            "call_id": "call-2",
            "tool": "restart_service",
            "dangerous": True,
            "expires_at": "2026-01-01T00:00:00+00:00",
            "summary": "重启 nginx",
        },
    )
    outcome, decided = repo.decide_approval(
        approval.id, decision="approved", decided_by="tester"
    )
    assert outcome == "ok" and decided is not None

    rows, total = repo.list_audit_logs(run_id=run.id)
    actions = {row.action for row in rows}
    assert total >= 4
    assert {
        "tool.requested",
        "tool.failed",
        "approval.requested",
        "approval.approved",
    } <= actions
    requested = next(row for row in rows if row.action == "tool.requested")
    assert "SuperSecret" not in json.dumps(requested.metadata_json)
    assert "SuperSecret" not in requested.summary
    assert requested.metadata_json["command_sha256"]

    repo.delete_session(session.id)
    after_delete, _ = repo.list_audit_logs(run_id=run.id)
    assert len(after_delete) == len(rows)


def test_audit_api_filters_detail_and_exports(tmp_path: Path) -> None:
    repo = FakeRepo()
    client = TestClient(
        create_app(repo=repo, secret_box=SecretBox(tmp_path / "audit.key"))
    )
    repo.record_audit(
        category="execution",
        action="tool.failed",
        outcome="failed",
        summary="工具 run_shell 执行失败",
        severity="warning",
        resource_type="tool",
        resource_id="run_shell",
        session_id="session-1",
    )
    repo.record_audit(
        category="configuration",
        action="config.update",
        outcome="succeeded",
        summary="更新模型服务（HTTP 200）",
        resource_type="model-provider",
        resource_id="provider-1",
    )

    listed = client.get("/api/audit-logs").json()
    assert listed["total"] == 2
    assert listed["items"][0]["summary"].startswith("更新模型服务")

    filtered = client.get("/api/audit-logs?category=execution").json()
    assert filtered["total"] == 1
    assert filtered["items"][0]["action"] == "tool.failed"
    searched = client.get("/api/audit-logs?q=模型").json()
    assert searched["total"] == 1

    detail = client.get(f"/api/audit-logs/{filtered['items'][0]['id']}")
    assert detail.status_code == 200
    assert detail.json()["resource_id"] == "run_shell"

    exported = client.get("/api/audit-logs/export?format=jsonl")
    assert exported.status_code == 200
    lines = [line for line in exported.text.splitlines() if line.strip()]
    assert len(lines) == 2
    assert json.loads(lines[0])["category"] == "configuration"

    csv_export = client.get("/api/audit-logs/export?format=csv")
    assert csv_export.status_code == 200
    assert "occurred_at" in csv_export.text
    assert "更新模型服务" in csv_export.text

    all_rows = client.get("/api/audit-logs").json()
    assert all_rows["total"] == 4
    assert any(item["action"] == "audit.exported" for item in all_rows["items"])


def test_session_permission_export_and_delete_are_audited(tmp_path: Path) -> None:
    repo = FakeRepo()
    client = TestClient(
        create_app(repo=repo, secret_box=SecretBox(tmp_path / "session.key"))
    )
    session = client.post("/api/sessions", json={"title": "审计会话"}).json()
    changed = client.patch(
        f"/api/sessions/{session['id']}",
        json={"permission_mode": "always_ask"},
    )
    assert changed.status_code == 200
    assert client.get(f"/api/sessions/{session['id']}/export").status_code == 200
    assert client.delete(f"/api/sessions/{session['id']}").status_code == 200

    actions = {row.action for row in repo.audit_logs}
    assert {
        "permission.changed",
        "session.exported",
        "session.deleted",
    } <= actions
    permission = next(
        row for row in repo.audit_logs if row.action == "permission.changed"
    )
    assert permission.changes_json["after"] == "always_ask"


def test_lease_creation_and_revocation_are_audited(tmp_path: Path) -> None:
    repo = make_sqlite_repo(tmp_path)
    session = repo.create_session("租约审计")
    run = repo.create_run(session.id, "重启服务")
    scope = {
        "tool": "restart_service",
        "source": "builtin",
        "host": "xinjiapo",
        "resource": "nginx",
        "kind": "service",
        "label": "xinjiapo · 重启服务 nginx",
    }
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="call-lease",
        tool_name="restart_service",
        arguments={"host": "xinjiapo", "service": "nginx"},
        summary="重启 nginx",
        lease_scope=scope,
    )
    outcome, _ = repo.decide_approval(
        approval.id, decision="approved", decided_by="tester", lease_minutes=30
    )
    assert outcome == "ok"
    lease = repo.get_lease_by_approval(approval.id)
    assert lease is not None

    actions = {row.action for row in repo.list_audit_logs(run_id=run.id)[0]}
    assert "lease.created" in actions

    repo.revoke_lease(session.id, lease.id, revoked_by="tester")
    actions = {row.action for row in repo.list_audit_logs(run_id=run.id)[0]}
    assert "lease.revoked" in actions


def test_config_mutation_is_audited(tmp_path: Path) -> None:
    repo = FakeRepo()
    client = TestClient(
        create_app(repo=repo, secret_box=SecretBox(tmp_path / "config.key"))
    )
    response = client.put(
        "/api/settings/defaults", json={"run_max_total_tokens": 300000}
    )
    assert response.status_code == 200
    rows, total = repo.list_audit_logs(category="configuration")
    assert total == 1
    row = rows[0]
    assert row.action == "config.update"
    assert row.resource_type == "defaults"
    assert row.metadata_json["method"] == "PUT"
    assert "run_max_total_tokens" not in json.dumps(row.metadata_json)
