import json
from datetime import datetime, timedelta, timezone

import pytest
from fakes import FakeRepo
from fastapi.testclient import TestClient

from ops_agent.api import create_app
from core.executor import filter_read_only_tools
from core.notifications import (
    NotificationError,
    NotificationService,
    validate_config,
)
from core.scheduled_tasks import CronError, tick, validate_cron
from core.secret_store import SecretBox
from ops_agent.tools import build_registry


def make_service(repo: FakeRepo, tmp_path) -> tuple[NotificationService, SecretBox]:
    secret_box = SecretBox(tmp_path / "settings.key")
    return NotificationService(repo, secret_box), secret_box


def dingtalk_config() -> dict:
    return {
        "webhook": "https://oapi.dingtalk.com/robot/send?access_token=real-token",
        "secret": "SECreal",
    }


def test_cron_validation_and_next_run() -> None:
    assert validate_cron(" */10 *  * * * ") == "*/10 * * * *"
    with pytest.raises(CronError):
        validate_cron("*/10 * * *")  # 只有 4 段
    with pytest.raises(CronError):
        validate_cron("61 * * * *")

    from core.scheduled_tasks import next_run_at

    base = datetime(2026, 10, 21, 9, 3, tzinfo=timezone.utc)
    upcoming = next_run_at("*/10 * * * *", base)
    assert upcoming > base
    assert upcoming.minute % 10 == 0


def test_scheduled_tick_enqueues_read_only_run_once() -> None:
    repo = FakeRepo()
    agent = repo.create_agent(
        name="巡检专家", description=None, draft_config={"tools": ["run_diagnostic"]}
    )
    version = repo.publish_agent(agent.id, {"system_prompt": "巡检", "tools": []})
    task = repo.create_scheduled_task(
        name="每日巡检",
        prompt="检查磁盘",
        cron_expression="* * * * *",
        agent_id=agent.id,
        agent_version_id=version.id,
        project_alias="xinjiapo",
        notification_channel_ids=[],
        enabled=True,
        next_run_at=datetime.now(timezone.utc) - timedelta(seconds=1),
    )

    created = tick(repo)

    assert len(created) == 1
    run = repo.get_run(created[0])
    assert run is not None
    assert run.scheduled_task_id == task.id
    assert run.agent_version_id == version.id
    session = repo.get_session(run.session_id)
    assert session.project_alias == "xinjiapo"
    assert session.permission_mode == "auto"
    refreshed = repo.get_scheduled_task(task.id)
    assert refreshed.last_run_id == run.id
    assert refreshed.next_run_at > datetime.now(timezone.utc)
    assert tick(repo) == []


def test_scheduled_tick_skips_disabled_task() -> None:
    repo = FakeRepo()
    task = repo.create_scheduled_task(
        name="停用",
        prompt="不执行",
        cron_expression="* * * * *",
        agent_id=None,
        agent_version_id=None,
        project_alias=None,
        notification_channel_ids=[],
        enabled=False,
        next_run_at=datetime.now(timezone.utc) - timedelta(seconds=1),
    )

    assert tick(repo) == []
    assert repo.get_scheduled_task(task.id).last_run_id is None


def test_read_only_tool_filter_excludes_writes_and_approvals() -> None:
    tools = build_registry(repo=FakeRepo(), embedder=None)

    filtered = filter_read_only_tools(tools)

    assert "check_disk_usage" in filtered
    assert "list_running_services" in filtered
    assert "restart_service" not in filtered
    assert "run_command" in filtered
    assert "client__echo" not in filtered
    assert "dispatch_subagent" not in filtered


def test_dingtalk_channel_is_encrypted_and_masked(tmp_path) -> None:
    repo = FakeRepo()
    service, secret_box = make_service(repo, tmp_path)

    record = service.create_channel(
        name="运维群",
        kind="dingtalk",
        config=dingtalk_config(),
        events=["schedule"],
        enabled=True,
    )

    stored = secret_box.decrypt(record.config_ciphertext)
    assert "real-token" in stored
    payload = service.serialize(record)
    assert payload["config"]["webhook"].endswith("access_token=***")
    assert payload["config"]["secret"] == "***"
    assert "real-token" not in json.dumps(payload["config"], ensure_ascii=False)


def test_dingtalk_update_keeps_mask_placeholder(tmp_path) -> None:
    repo = FakeRepo()
    service, secret_box = make_service(repo, tmp_path)
    record = service.create_channel(
        name="运维群",
        kind="dingtalk",
        config=dingtalk_config(),
        events=["schedule"],
        enabled=True,
    )

    service.update_channel(
        record.id,
        config={
            "webhook": "https://oapi.dingtalk.com/robot/send?access_token=***",
            "secret": "***",
        },
    )

    merged = json.loads(secret_box.decrypt(repo.get_notification_channel(record.id).config_ciphertext))
    assert merged["webhook"].endswith("access_token=real-token")
    assert merged["secret"] == "SECreal"


def test_dingtalk_rejects_non_dingtalk_host() -> None:
    with pytest.raises(NotificationError):
        validate_config(
            "dingtalk",
            {"webhook": "https://evil.example/robot/send?access_token=x"},
        )


def test_notify_respects_events_and_channel_ids(tmp_path, monkeypatch) -> None:
    repo = FakeRepo()
    service, _ = make_service(repo, tmp_path)
    record = service.create_channel(
        name="运维群",
        kind="dingtalk",
        config=dingtalk_config(),
        events=["schedule"],
        enabled=True,
    )

    calls = []

    def fake_post(url, json=None, timeout=None):
        calls.append((url, json))

        class Response:
            def raise_for_status(self):
                return None

            def json(self):
                return {"errcode": 0, "errmsg": "ok"}

        return Response()

    monkeypatch.setattr("core.notifications.httpx.post", fake_post)

    assert service.notify("run_failed", title="失败", content="x") == []
    results = service.notify(
        "schedule", title="巡检完成", content="一切正常", channel_ids=[record.id]
    )

    assert results == [{"channel_id": record.id, "name": "运维群", "ok": True}]
    assert len(calls) == 1
    assert "巡检完成" in calls[0][1]["markdown"]["text"]


def test_automation_api_creates_channel_and_task(tmp_path, monkeypatch) -> None:
    repo = FakeRepo()
    repo.create_server_target(
        alias="xinjiapo", name="新加坡", description=None, enabled=True
    )
    agent = repo.create_agent(
        name="巡检专家", description=None, draft_config={"tools": ["run_diagnostic"]}
    )
    version = repo.publish_agent(agent.id, {"system_prompt": "巡检", "tools": []})
    secret_box = SecretBox(tmp_path / "settings.key")
    client = TestClient(create_app(repo=repo, embedder=None, secret_box=secret_box))

    channel_response = client.post(
        "/api/notifications/channels",
        json={
            "name": "运维群",
            "kind": "dingtalk",
            "config": dingtalk_config(),
            "events": ["schedule", "run_failed"],
        },
    )
    assert channel_response.status_code == 201
    channel = channel_response.json()
    assert "real-token" not in json.dumps(channel, ensure_ascii=False)

    task_response = client.post(
        "/api/scheduled-tasks",
        json={
            "name": "每日巡检",
            "prompt": "检查 xinjiapo 的磁盘",
            "cron_expression": "0 9 * * *",
            "agent_id": agent.id,
            "project_alias": "xinjiapo",
            "notification_channel_ids": [channel["id"]],
        },
    )
    assert task_response.status_code == 201
    task = task_response.json()
    assert task["agent_version_id"] == version.id
    assert task["agent_name"] == "巡检专家"
    assert task["notification_channel_names"] == ["运维群"]
    assert task["next_run_at"] is not None

    run_response = client.post(f"/api/scheduled-tasks/{task['id']}/run")
    assert run_response.status_code == 201
    run_payload = run_response.json()
    assert repo.get_run(run_payload["run_id"]).scheduled_task_id == task["id"]

    listed = client.get("/api/scheduled-tasks").json()
    assert listed[0]["last_run_id"] == run_payload["run_id"]
    assert listed[0]["last_status"] == "queued"

    renamed = client.put(
        f"/api/scheduled-tasks/{task['id']}", json={"name": "每日巡检（重命名）"}
    )
    assert renamed.status_code == 200
    assert renamed.json()["next_run_at"] == task["next_run_at"]

    paused = client.put(
        f"/api/scheduled-tasks/{task['id']}", json={"enabled": False}
    )
    assert paused.status_code == 200
    assert paused.json()["next_run_at"] is None

    assert client.delete(f"/api/notifications/channels/{channel['id']}").status_code == 200
    assert repo.get_scheduled_task(task["id"]).notification_channel_ids == []


def test_automation_api_rejects_invalid_cron(tmp_path) -> None:
    repo = FakeRepo()
    client = TestClient(
        create_app(repo=repo, embedder=None, secret_box=SecretBox(tmp_path / "k"))
    )

    response = client.post(
        "/api/scheduled-tasks",
        json={
            "name": "错误表达式",
            "prompt": "巡检",
            "cron_expression": "0 9 * *",
        },
    )
    assert response.status_code == 400


def test_email_channel_validation_masks_password(tmp_path) -> None:
    repo = FakeRepo()
    service, _ = make_service(repo, tmp_path)
    record = service.create_channel(
        name="值班邮件",
        kind="email",
        config={
            "smtp_host": "smtp.example.com",
            "smtp_port": 465,
            "smtp_user": "ops@example.com",
            "smtp_password": "mail-secret",
            "mail_from": "ops@example.com",
            "mail_to": "a@example.com, b@example.com",
            "security": "ssl",
        },
        events=["run_failed"],
        enabled=True,
    )

    payload = service.serialize(record)
    assert payload["config"]["password_set"] is True
    assert "smtp_password" not in payload["config"]
    assert payload["config"]["mail_to"] == ["a@example.com", "b@example.com"]
    assert "mail-secret" not in json.dumps(payload["config"])


def test_email_send_uses_smtp_ssl(tmp_path, monkeypatch) -> None:
    from core import notifications

    sent = {}

    class FakeSMTP:
        def __init__(self, host, port, timeout=None, context=None):
            sent["host"] = host
            sent["port"] = port

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def ehlo(self):
            return None

        def login(self, user, password):
            sent["login"] = (user, password)

        def send_message(self, message):
            sent["subject"] = message["Subject"]
            sent["to"] = message["To"]

    monkeypatch.setattr(notifications.smtplib, "SMTP_SSL", FakeSMTP)
    notifications.send_email(
        {
            "smtp_host": "smtp.example.com",
            "smtp_port": 465,
            "smtp_user": "ops@example.com",
            "smtp_password": "mail-secret",
            "mail_from": "ops@example.com",
            "mail_to": ["a@example.com"],
            "security": "ssl",
        },
        "巡检报告",
        "一切正常",
    )

    assert sent["host"] == "smtp.example.com"
    assert sent["port"] == 465
    assert sent["login"] == ("ops@example.com", "mail-secret")
    assert sent["subject"] == "巡检报告"
    assert sent["to"] == "a@example.com"
