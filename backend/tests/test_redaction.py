import logging
from types import SimpleNamespace

from fastapi.testclient import TestClient
from fakes import FakeRepo

from ops_agent.api import create_app
from core.context_store import ContextStore
from core.redaction import (
    RedactionFilter,
    redact_command,
    redact_payload,
    redact_text,
)


def test_redact_text_covers_common_secrets() -> None:
    text = (
        "Authorization: Bearer abc12345\n"
        "api_key=sk-supersecret\n"
        "password: hunter2\n"
        "url=postgresql://user:dbpass@example.com/app\n"
        "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345\n"
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEsecret\n-----END RSA PRIVATE KEY-----"
    )
    redacted = redact_text(text)
    for secret in ("abc12345", "sk-supersecret", "hunter2", "dbpass", "signature12345", "MIIEsecret"):
        assert secret not in redacted
    assert "Bearer ***" in redacted
    assert "api_key=***" in redacted
    assert "postgresql://user:***@example.com" in redacted
    assert "[PRIVATE KEY REDACTED]" in redacted


def test_redact_text_keeps_token_counts_and_safe_values() -> None:
    text = "token: 2000\ntotal_tokens=1500\nmodel=max\n"
    assert redact_text(text) == text


def test_redact_command_masks_sudo_stdin_secrets() -> None:
    samples = [
        "echo 'SuperSecret!' | sudo -S ls /root",
        'echo "SuperSecret!"|sudo -S systemctl restart nginx',
        "printf '%s\\n' 'SuperSecret!' | sudo --stdin bash",
        "sudo -S bash <<< 'SuperSecret!'",
        "sudo -S bash <<'EOF'\nSuperSecret!\nEOF",
    ]
    for command in samples:
        redacted = redact_command(command)
        assert "SuperSecret" not in redacted
        assert "[REDACTED]" in redacted
    assert redact_command("echo hello | grep hi") == "echo hello | grep hi"


def test_redact_payload_handles_nested_structures() -> None:
    payload = {
        "headers": {"Authorization": "Bearer abc12345"},
        "command": "curl --token abcdefgh https://example.com",
        "input_tokens": 100,
        "items": [{"password": "hunter2"}],
    }
    redacted = redact_payload(payload)
    assert redacted["headers"]["Authorization"] == "***"
    assert "abcdefgh" not in redacted["command"]
    assert redacted["input_tokens"] == 100
    assert redacted["items"][0]["password"] == "***"


def test_run_events_are_redacted_but_client_tool_args_are_not() -> None:
    repo = FakeRepo()
    repo.append_event("run-1", "tool_result", {"id": "c1", "content": "password=hunter2"})
    repo.append_event(
        "run-1",
        "client_tool_required",
        {"call_id": "c2", "arguments": {"password": "hunter2"}},
    )
    events = {event.kind: event for event in repo.list_events("run-1")}
    assert "hunter2" not in events["tool_result"].payload["content"]
    assert events["client_tool_required"].payload["arguments"]["password"] == "hunter2"


def test_context_ref_api_redacts_but_store_keeps_raw(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path / "data"))
    repo = FakeRepo()
    app = create_app(repo=repo)
    client = TestClient(app)
    session = repo.create_session()
    store = ContextStore(repo, threshold_bytes=1024)
    raw = "api_key=sk-supersecret\n" + "x" * 2000
    stored = store.archive(
        session_id=session.id,
        run_id=None,
        call_id="call_1",
        content=raw,
    )

    response = client.get(f"/api/context-refs/{stored.ref}")
    assert response.status_code == 200
    payload = response.json()
    assert "sk-supersecret" not in payload["content"]
    assert "api_key=***" in payload["content"]
    assert store.read(stored.ref, session_id=session.id) == raw


def test_logging_filter_redacts_message_and_args() -> None:
    record = logging.LogRecord(
        "test",
        logging.INFO,
        __file__,
        1,
        "request headers: Authorization: Bearer %s",
        ("abc12345",),
        None,
    )
    RedactionFilter().filter(record)
    message = record.getMessage()
    assert "abc12345" not in message
    assert "Bearer ***" in message


def test_logging_filter_keeps_uvicorn_access_args() -> None:
    from uvicorn.logging import AccessFormatter

    record = logging.LogRecord(
        "uvicorn.access",
        logging.INFO,
        __file__,
        1,
        '%s - "%s %s HTTP/%s" %d',
        ("127.0.0.1:1234", "GET", "/api/logs?token=secretvalue", "1.1", 200),
        None,
    )

    RedactionFilter().filter(record)

    assert len(record.args) == 5
    formatter = AccessFormatter(
        '%(client_addr)s - "%(request_line)s" %(status_code)s', use_colors=False
    )
    line = formatter.formatMessage(record)
    assert "secretvalue" not in line
    assert "token=***" in line


def test_redact_text_masks_mysql_attached_password() -> None:
    command = (
        "sudo -n docker exec mysql mysql -uroot -pSuperSecret "
        "-e 'CREATE DATABASE zabbix'"
    )
    redacted = redact_text(command)
    assert "SuperSecret" not in redacted
    assert "-p***" in redacted


def test_ensure_approval_stores_redacted_summary() -> None:
    from sqlalchemy import create_engine

    from core.db import init_db, make_session_factory
    from ops_agent.repo import SqlRepository

    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    session = repo.create_session()
    run = repo.create_run(session.id, "install zabbix")
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="call-1",
        tool_name="run_shell",
        arguments={"command": "mysql -uroot -pSuperSecret -e 'select 1'"},
        summary="Shell 命令需要确认：mysql -uroot -pSuperSecret -e 'select 1'",
    )
    assert "SuperSecret" not in approval.summary
    assert "-p***" in approval.summary
    # 执行参数仍需原文，不在展示摘要里泄露。
    assert approval.arguments["command"].endswith("select 1'")


def test_init_db_redacts_legacy_approval_summary() -> None:
    from sqlalchemy import create_engine, text

    from core.db import init_db, make_session_factory
    from ops_agent.repo import SqlRepository

    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    session = repo.create_session()
    run = repo.create_run(session.id, "legacy")
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="call-legacy",
        tool_name="run_shell",
        arguments={"command": "mysql -uroot -pSuperSecret -e 'select 1'"},
        summary="旧审批摘要：mysql -uroot -pSuperSecret -e 'select 1'",
    )
    with engine.begin() as conn:
        conn.execute(
            text("UPDATE approvals SET summary = :summary WHERE id = :id"),
            {
                "summary": "旧审批摘要：mysql -uroot -pSuperSecret -e 'select 1'",
                "id": approval.id,
            },
        )
    init_db(engine)
    with engine.connect() as conn:
        stored = conn.execute(
            text("SELECT summary FROM approvals WHERE id = :id"),
            {"id": approval.id},
        ).scalar()
    assert "SuperSecret" not in stored
    assert "-p***" in stored


def test_redact_text_masks_sql_identified_by_password() -> None:
    text = (
        "CREATE USER IF NOT EXISTS 'zabbix'@'%' IDENTIFIED BY 'ZbxMon2024!'; "
        "SET PASSWORD = 'AnotherSecret';"
    )
    redacted = redact_text(text)
    assert "ZbxMon2024" not in redacted
    assert "AnotherSecret" not in redacted
    assert "IDENTIFIED BY '***'" in redacted
