"""告警升级：未确认告警按策略逐级升级到指定渠道。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from core.secret_store import SecretBox
from ops_agent.api import create_app
from ops_agent.config import Settings
from ops_agent.ops.monitoring import escalate_alerts
from ops_agent.repo import SqlRepository

NOW = datetime(2026, 10, 26, 12, 0, tzinfo=timezone.utc)


def _repo(tmp_path) -> SqlRepository:
    engine = create_engine(f"sqlite:///{tmp_path / 'esc.db'}")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


class _Notifier:
    def __init__(self, ok: bool = True) -> None:
        self.ok = ok
        self.calls: list[dict[str, Any]] = []

    def notify(self, event: str, **kwargs: Any):
        self.calls.append({"event": event, **kwargs})
        return [{"ok": self.ok, "name": "fake"}]


def _workspace(repo: SqlRepository, name: str = "演示项目") -> str:
    workspace = repo.create_workspace(
        name=name, description=None, folders=[], instructions=None
    )
    return workspace.id


def _alert(
    repo: SqlRepository,
    workspace_id: str,
    *,
    minutes_ago: int,
    state: str = "firing",
    workflow: str = "open",
    metric: str = "memory.percent",
) -> str:
    rule = repo.create_alert_rule(
        workspace_id=workspace_id,
        name="内存",
        metric=metric,
        comparator=">",
        threshold=5.0,
        recovery_threshold=1.0,
        consecutive=1,
        severity="critical",
        enabled=True,
        builtin=False,
    )
    fired_at = NOW - timedelta(minutes=minutes_ago)
    record = repo.create_alert_instance(
        workspace_id=workspace_id,
        server_id="web-1",
        rule_id=rule.id,
        fingerprint=f"fp-{workspace_id}-{metric}",
        metric=metric,
        dimensions={},
        severity="critical",
        condition_state=state,
        workflow_state=workflow,
        value=20.0,
        threshold=5.0,
        first_fired_at=fired_at,
        last_fired_at=fired_at,
        last_value_at=fired_at,
    )
    return record.id


def test_escalation_advances_levels_and_skips_acknowledged(tmp_path) -> None:
    repo = _repo(tmp_path)
    workspace_id = _workspace(repo)
    repo.create_alert_escalation_rule(
        name="一级",
        workspace_id=None,
        after_minutes=10,
        channel_ids=["ch-duty"],
    )
    repo.create_alert_escalation_rule(
        name="二级",
        workspace_id=None,
        after_minutes=30,
        channel_ids=["ch-boss"],
    )
    alert_id = _alert(repo, workspace_id, minutes_ago=5)
    acked_id = _alert(
        repo, workspace_id, minutes_ago=60, workflow="acknowledged", metric="cpu.percent"
    )
    notifier = _Notifier()

    # 5 分钟：还没到 10 分钟触发线
    assert escalate_alerts(repo, Settings(), notifier, now=NOW)["escalated"] == 0

    # 15 分钟后到一级
    later = NOW + timedelta(minutes=15)
    assert escalate_alerts(repo, Settings(), notifier, now=later)["escalated"] == 1
    assert notifier.calls[-1]["channel_ids"] == ["ch-duty"]
    assert "第 1 级" in notifier.calls[-1]["title"]

    # 同一时刻再跑不会重复升级
    assert escalate_alerts(repo, Settings(), notifier, now=later)["escalated"] == 0

    # 到二级
    much_later = NOW + timedelta(minutes=40)
    assert escalate_alerts(repo, Settings(), notifier, now=much_later)["escalated"] == 1
    assert notifier.calls[-1]["channel_ids"] == ["ch-boss"]
    assert "第 2 级" in notifier.calls[-1]["title"]

    # 已确认的告警不升级
    assert all(call["title"].find("cpu") == -1 for call in notifier.calls)
    acked = repo.get_alert_instance(acked_id)
    assert acked.escalation_level == 0

    escalated = repo.get_alert_instance(alert_id)
    assert escalated.escalation_level == 2
    assert escalated.last_escalated_at is not None


def test_project_rules_override_global(tmp_path) -> None:
    repo = _repo(tmp_path)
    workspace_a = _workspace(repo, "A 项目")
    workspace_b = _workspace(repo, "B 项目")
    repo.create_alert_escalation_rule(
        name="全局", workspace_id=None, after_minutes=5, channel_ids=["ch-global"]
    )
    repo.create_alert_escalation_rule(
        name="A 专用", workspace_id=workspace_a, after_minutes=20, channel_ids=["ch-a"]
    )
    _alert(repo, workspace_a, minutes_ago=30)
    _alert(repo, workspace_b, minutes_ago=30)
    notifier = _Notifier()

    escalate_alerts(repo, Settings(), notifier, now=NOW)

    channels = [call["channel_ids"][0] for call in notifier.calls]
    assert "ch-a" in channels  # A 项目走项目级策略
    assert "ch-global" in channels  # B 项目仍走全局策略


def test_escalation_skips_when_no_notifier_or_no_rules(tmp_path) -> None:
    repo = _repo(tmp_path)
    workspace_id = _workspace(repo)
    _alert(repo, workspace_id, minutes_ago=60)
    assert escalate_alerts(repo, Settings(), None, now=NOW)["escalated"] == 0
    assert escalate_alerts(repo, Settings(), _Notifier(), now=NOW)["escalated"] == 0


def test_escalation_records_error_when_delivery_fails(tmp_path) -> None:
    repo = _repo(tmp_path)
    workspace_id = _workspace(repo)
    repo.create_alert_escalation_rule(
        name="一级", workspace_id=None, after_minutes=1, channel_ids=["ch-x"]
    )
    alert_id = _alert(repo, workspace_id, minutes_ago=30)
    result = escalate_alerts(repo, Settings(), _Notifier(ok=False), now=NOW)
    assert result["escalated"] == 0
    assert result["errors"]
    assert repo.get_alert_instance(alert_id).escalation_level == 0


def test_escalation_api_crud_and_manual_run(tmp_path) -> None:
    repo = _repo(tmp_path)
    workspace_id = _workspace(repo)
    box = SecretBox(tmp_path / "key")
    service_client = TestClient(create_app(repo=repo, secret_box=box))

    channel = service_client.post(
        "/api/notifications/channels",
        json={
            "name": "值班群",
            "kind": "webhook",
            "config": {"url": "https://hooks.example.com/x"},
            "events": ["alert"],
            "enabled": True,
        },
    )
    assert channel.status_code == 201
    channel_id = channel.json()["id"]

    created = service_client.post(
        "/api/ops/alert-escalations",
        json={
            "name": "15 分钟升级",
            "workspace_id": workspace_id,
            "after_minutes": 15,
            "channel_ids": [channel_id],
        },
    )
    assert created.status_code == 201
    payload = created.json()
    assert payload["scope"] == "project"

    listed = service_client.get(
        f"/api/ops/alert-escalations?workspace_id={workspace_id}"
    )
    assert [item["id"] for item in listed.json()] == [payload["id"]]

    bad_channels = service_client.post(
        "/api/ops/alert-escalations",
        json={"name": "空", "after_minutes": 15, "channel_ids": []},
    )
    assert bad_channels.status_code == 400
    unknown_channel = service_client.post(
        "/api/ops/alert-escalations",
        json={"name": "未知", "after_minutes": 15, "channel_ids": ["nope"]},
    )
    assert unknown_channel.status_code == 400
    bad_minutes = service_client.post(
        "/api/ops/alert-escalations",
        json={
            "name": "越界",
            "after_minutes": 5000,
            "channel_ids": [channel_id],
        },
    )
    assert bad_minutes.status_code == 422

    patched = service_client.patch(
        f"/api/ops/alert-escalations/{payload['id']}",
        json={"after_minutes": 30, "enabled": False},
    )
    assert patched.status_code == 200
    assert patched.json()["after_minutes"] == 30
    assert patched.json()["enabled"] is False

    # 手动触发升级（没有告警时安全返回 0）
    manual = service_client.post(
        f"/api/ops/projects/{workspace_id}/monitoring/escalate"
    )
    assert manual.status_code == 200
    assert manual.json()["escalated"] == 0

    deleted = service_client.delete(f"/api/ops/alert-escalations/{payload['id']}")
    assert deleted.status_code == 200
    assert service_client.get("/api/ops/alert-escalations").json() == []
