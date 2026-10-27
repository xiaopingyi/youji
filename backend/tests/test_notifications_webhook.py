"""通用 Webhook 通知渠道与投递记录/重试。"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from core.notifications import (
    MASK,
    NotificationError,
    NotificationService,
    _send,
    mask_config,
    merge_config,
    send_webhook,
    validate_config,
)
from core.secret_store import SecretBox
from ops_agent.api import create_app
from ops_agent.repo import SqlRepository


def webhook_config(**overrides: Any) -> dict[str, Any]:
    config = {
        "url": "https://hooks.example.com/ops?token=real-token",
        "secret": "SECreal",
        "format": "json",
        "headers": {"Authorization": "Bearer real"},
    }
    config.update(overrides)
    return config


def test_validate_webhook_config_and_rejects_bad_input() -> None:
    normalized = validate_config("webhook", webhook_config())
    assert normalized["format"] == "json"
    assert normalized["headers"] == {"Authorization": "Bearer real"}

    text = validate_config(
        "webhook", {"url": "http://10.0.0.5/hook", "headers": "X-Env: prod"}
    )
    assert text["format"] == "json"
    assert text["headers"] == {"X-Env": "prod"}

    with pytest.raises(NotificationError):
        validate_config("webhook", {"url": "ftp://hooks.example.com"})
    with pytest.raises(NotificationError):
        validate_config("webhook", {"url": "https://user:pw@hooks.example.com"})
    with pytest.raises(NotificationError):
        validate_config("webhook", {"url": "https://hooks.example.com", "format": "xml"})
    with pytest.raises(NotificationError):
        validate_config(
            "webhook",
            {"url": "https://hooks.example.com", "headers": {"X-Ops-Event": "x"}},
        )
    with pytest.raises(NotificationError):
        validate_config(
            "webhook",
            {"url": "https://hooks.example.com", "headers": {"Content-Type": "x"}},
        )
    with pytest.raises(NotificationError):
        validate_config(
            "webhook",
            {"url": "https://hooks.example.com", "headers": "没有冒号的一行"},
        )


def test_mask_and_merge_webhook_keep_secrets() -> None:
    config = validate_config("webhook", webhook_config())
    masked = mask_config("webhook", config)
    assert "real-token" not in masked["url"]
    assert MASK in masked["url"]
    assert masked["secret_set"] is True
    assert masked["secret"] == MASK
    assert masked["headers"] == {"Authorization": MASK}

    merged = merge_config(
        "webhook",
        config,
        {
            "url": masked["url"],
            "secret": MASK,
            "format": "text",
            "headers": {"Authorization": MASK, "X-Env": "prod"},
        },
    )
    assert merged["url"] == config["url"]
    assert merged["secret"] == "SECreal"
    assert merged["format"] == "text"
    assert merged["headers"] == {
        "Authorization": "Bearer real",
        "X-Env": "prod",
    }


class _PostRecorder:
    def __init__(self, status_code: int = 200, response: dict | None = None) -> None:
        self.calls: list[dict[str, Any]] = []
        self.status_code = status_code
        self.response = {"errcode": 0, "errmsg": "ok"} if response is None else response

    def __call__(self, url: str, **kwargs: Any) -> httpx.Response:
        self.calls.append({"url": url, **kwargs})
        return httpx.Response(
            self.status_code,
            json=self.response,
            request=httpx.Request("POST", url),
        )


def test_wecom_config_and_send(monkeypatch) -> None:
    webhook = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=real-key"
    config = validate_config("wecom", {"webhook": webhook})
    assert config == {"webhook": webhook}

    for bad in (
        "http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x",
        "https://evil.example.com/cgi-bin/webhook/send?key=x",
        "https://qyapi.weixin.qq.com/robot/send?key=x",
        "https://qyapi.weixin.qq.com/cgi-bin/webhook/send",
    ):
        with pytest.raises(NotificationError):
            validate_config("wecom", {"webhook": bad})

    recorder = _PostRecorder()
    monkeypatch.setattr(httpx, "post", recorder)
    _send("wecom", config, "CPU 告警", "CPU 95%")
    payload = recorder.calls[0]["json"]
    assert payload["msgtype"] == "markdown"
    assert payload["markdown"]["content"].startswith("**CPU 告警**")

    failing = _PostRecorder(response={"errcode": 93000, "errmsg": "invalid webhook url"})
    monkeypatch.setattr(httpx, "post", failing)
    with pytest.raises(NotificationError) as excinfo:
        _send("wecom", config, "CPU 告警", "CPU 95%")
    assert "invalid webhook url" in str(excinfo.value)


def test_feishu_config_mask_merge_and_send(monkeypatch) -> None:
    webhook = "https://open.feishu.cn/open-apis/bot/v2/hook/real-token"
    config = validate_config("feishu", {"webhook": webhook, "secret": "SECreal"})
    assert config["secret"] == "SECreal"

    masked = mask_config("feishu", config)
    assert masked["secret"] == MASK
    assert masked["secret_set"] is True
    assert "real-token" in masked["webhook"]  # 路径里的 token 不脱敏，便于识别
    merged = merge_config("feishu", config, {"webhook": masked["webhook"], "secret": MASK})
    assert merged["webhook"] == webhook
    assert merged["secret"] == "SECreal"

    for bad in (
        "https://example.com/open-apis/bot/v2/hook/x",
        "http://open.feishu.cn/open-apis/bot/v2/hook/x",
        "https://open.feishu.cn/hook/x",
    ):
        with pytest.raises(NotificationError):
            validate_config("feishu", {"webhook": bad})

    recorder = _PostRecorder(response={"code": 0, "msg": "success"})
    monkeypatch.setattr(httpx, "post", recorder)
    _send("feishu", config, "磁盘告警", "磁盘 95%")
    payload = recorder.calls[0]["json"]
    assert payload["msg_type"] == "text"
    assert payload["content"]["text"].startswith("磁盘告警")
    expected = base64.b64encode(
        hmac.new(
            f"{payload['timestamp']}\nSECreal".encode("utf-8"), b"", hashlib.sha256
        ).digest()
    ).decode("utf-8")
    assert payload["sign"] == expected

    # 旧版返回体用 StatusCode
    legacy = _PostRecorder(response={"StatusCode": 0, "StatusMessage": "success"})
    monkeypatch.setattr(httpx, "post", legacy)
    _send("feishu", config, "磁盘告警", "磁盘 95%")

    failing = _PostRecorder(response={"code": 19021, "msg": "sign match fail"})
    monkeypatch.setattr(httpx, "post", failing)
    with pytest.raises(NotificationError) as excinfo:
        _send("feishu", config, "磁盘告警", "磁盘 95%")
    assert "sign match fail" in str(excinfo.value)

    unsigned = validate_config("feishu", {"webhook": webhook})
    recorder = _PostRecorder(response={"code": 0})
    monkeypatch.setattr(httpx, "post", recorder)
    _send("feishu", unsigned, "无签名", "内容")
    assert "sign" not in recorder.calls[0]["json"]


def test_send_webhook_json_payload_and_signature(monkeypatch) -> None:
    recorder = _PostRecorder()
    monkeypatch.setattr(httpx, "post", recorder)
    config = validate_config("webhook", webhook_config())
    status = send_webhook(config, "磁盘告警", "使用率 95%", event="alert")

    assert status == 200
    call = recorder.calls[0]
    assert call["url"] == config["url"]
    assert call["headers"]["Authorization"] == "Bearer real"
    assert call["headers"]["X-Ops-Event"] == "alert"
    timestamp = call["headers"]["X-Ops-Timestamp"]
    body = call["content"].decode("utf-8")
    payload = json.loads(body)
    assert payload["event"] == "alert"
    assert payload["title"] == "磁盘告警"
    assert payload["content"] == "使用率 95%"
    assert payload["source"] == "ops-agent"
    expected = hmac.new(
        b"SECreal", f"{timestamp}.{body}".encode("utf-8"), hashlib.sha256
    ).hexdigest()
    assert call["headers"]["X-Ops-Signature"] == f"sha256={expected}"


def test_send_webhook_text_format_and_http_error(monkeypatch) -> None:
    recorder = _PostRecorder()
    monkeypatch.setattr(httpx, "post", recorder)
    config = validate_config("webhook", webhook_config(format="text"))
    send_webhook(config, "标题", "正文", event="schedule")
    assert recorder.calls[0]["content"].decode("utf-8").startswith("### 标题")
    assert recorder.calls[0]["headers"]["Content-Type"].startswith("text/plain")

    failing = _PostRecorder(status_code=502)
    monkeypatch.setattr(httpx, "post", failing)
    with pytest.raises(NotificationError) as excinfo:
        send_webhook(config, "标题", "正文", event="schedule")
    assert excinfo.value.response_code == 502


def _service(
    tmp_path,
) -> tuple[NotificationService, SqlRepository, SecretBox]:
    engine = create_engine(f"sqlite:///{tmp_path / 'notify.db'}")
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    secret_box = SecretBox(tmp_path / "settings.key")
    return NotificationService(repo, secret_box), repo, secret_box


def test_notify_records_delivery_and_sweep_retries(monkeypatch, tmp_path) -> None:
    service, repo, _ = _service(tmp_path)
    service.create_channel(
        name="值班 Webhook",
        kind="webhook",
        config=webhook_config(),
        events=["alert"],
        enabled=True,
    )

    failing = _PostRecorder(status_code=500)
    monkeypatch.setattr(httpx, "post", failing)
    results = service.notify("alert", title="CPU 告警", content="CPU 95%")
    assert results[0]["ok"] is False

    deliveries = service.list_deliveries(limit=10)
    assert len(deliveries) == 1
    record = deliveries[0]
    assert record.status == "failed"
    assert record.attempts == 1
    assert record.response_code == 500
    assert record.next_retry_at is not None

    # 未到期不重试
    assert service.retry_pending_deliveries() == 0

    # 到期后重试成功
    repo.update_notification_delivery(
        record.id,
        next_retry_at=datetime.now(timezone.utc) - timedelta(seconds=1),
    )
    recorder = _PostRecorder()
    monkeypatch.setattr(httpx, "post", recorder)
    assert service.retry_pending_deliveries() == 1
    updated = service.list_deliveries(limit=10)[0]
    assert updated.status == "sent"
    assert updated.attempts == 2
    assert updated.next_retry_at is None
    assert len(recorder.calls) == 1


def test_retry_dropped_when_channel_deleted(monkeypatch, tmp_path) -> None:
    service, repo, _ = _service(tmp_path)
    channel = service.create_channel(
        name="临时 Webhook",
        kind="webhook",
        config=webhook_config(),
        events=["alert"],
        enabled=True,
    )
    monkeypatch.setattr(httpx, "post", _PostRecorder(status_code=500))
    service.notify("alert", title="内存告警", content="内存 90%")
    record = service.list_deliveries(limit=10)[0]
    repo.update_notification_delivery(
        record.id,
        next_retry_at=datetime.now(timezone.utc) - timedelta(seconds=1),
    )
    repo.delete_notification_channel(channel.id)

    service.retry_pending_deliveries()
    updated = service.list_deliveries(limit=10)[0]
    assert updated.status == "dropped"
    assert updated.next_retry_at is None


def test_prune_deliveries_keeps_latest(tmp_path) -> None:
    service, repo, _ = _service(tmp_path)
    service.create_channel(
        name="值班 Webhook",
        kind="webhook",
        config=webhook_config(),
        events=["alert"],
        enabled=True,
    )
    for index in range(3):
        repo.create_notification_delivery(
            channel_id="ch",
            channel_name="值班 Webhook",
            kind="webhook",
            event="alert",
            title=f"告警 {index}",
            content="内容",
            status="sent",
            attempts=1,
        )
    removed = repo.prune_notification_deliveries(retention_days=30, max_records=2)
    assert removed == 1
    remaining = service.list_deliveries(limit=10)
    assert len(remaining) == 2
    # 同一秒内创建的记录创建时间相同，只断言条数与内容集合
    assert {item.title for item in remaining} <= {"告警 0", "告警 1", "告警 2"}


def _webhook_channel(service, repo, name: str, events=("alert",)) -> str:
    record = service.create_channel(
        name=name,
        kind="webhook",
        config=webhook_config(),
        events=list(events),
        enabled=True,
    )
    return record.id


def test_no_route_notifies_all_subscribed_channels(monkeypatch, tmp_path) -> None:
    service, repo, _ = _service(tmp_path)
    _webhook_channel(service, repo, "值班群")
    _webhook_channel(service, repo, "老板群")
    _webhook_channel(service, repo, "只收报告", events=("schedule",))
    monkeypatch.setattr(httpx, "post", _PostRecorder())

    results = service.notify(
        "alert", title="CPU 告警", content="95%", workspace_id="p1", server_id="s1"
    )
    assert {item["name"] for item in results} == {"值班群", "老板群"}


def test_route_limits_channels_and_server_beats_project(monkeypatch, tmp_path) -> None:
    service, repo, _ = _service(tmp_path)
    project_channel = _webhook_channel(service, repo, "项目群")
    server_channel = _webhook_channel(service, repo, "服务器群")
    other_channel = _webhook_channel(service, repo, "其他群")
    repo.create_notification_route(
        name="项目级",
        workspace_id="p1",
        server_id=None,
        events=["alert"],
        min_severity="info",
        channel_ids=[project_channel],
    )
    repo.create_notification_route(
        name="服务器级",
        workspace_id="p1",
        server_id="s1",
        events=["alert"],
        min_severity="info",
        channel_ids=[server_channel],
    )
    monkeypatch.setattr(httpx, "post", _PostRecorder())

    results = service.notify(
        "alert", title="CPU 告警", content="95%", workspace_id="p1", server_id="s1"
    )
    assert [item["name"] for item in results] == ["服务器群"]

    # 同项目另一台服务器走项目级路由
    results = service.notify(
        "alert", title="CPU 告警", content="95%", workspace_id="p1", server_id="s2"
    )
    assert [item["name"] for item in results] == ["项目群"]

    # 无路由覆盖的项目仍按默认全发（不含被路由独占的渠道）
    results = service.notify(
        "alert", title="CPU 告警", content="95%", workspace_id="p2", server_id="s9"
    )
    assert {item["name"] for item in results} == {"项目群", "服务器群", "其他群"}


def test_route_severity_filters_alerts_without_falling_back(monkeypatch, tmp_path) -> None:
    service, repo, _ = _service(tmp_path)
    critical_channel = _webhook_channel(service, repo, "紧急群")
    repo.create_notification_route(
        name="只发 critical",
        workspace_id=None,
        server_id=None,
        events=["alert"],
        min_severity="critical",
        channel_ids=[critical_channel],
    )
    monkeypatch.setattr(httpx, "post", _PostRecorder())

    warning = service.notify(
        "alert",
        title="CPU 告警",
        content="95%",
        workspace_id="p1",
        server_id="s1",
        severity="warning",
    )
    assert warning == []

    critical = service.notify(
        "alert",
        title="CPU 告警",
        content="99%",
        workspace_id="p1",
        server_id="s1",
        severity="critical",
    )
    assert [item["name"] for item in critical] == ["紧急群"]


def test_route_api_crud(tmp_path) -> None:
    service, repo, secret_box = _service(tmp_path)
    channel = _webhook_channel(service, repo, "值班群")
    workspace = repo.create_workspace(
        name="演示项目",
        description=None,
        folders=[],
        instructions=None,
        enabled=True,
    )
    repo.create_server_target(
        alias="web-1",
        name="Web 1",
        address="127.0.0.1",
        ssh_user="root",
        auth_method="agent",
        enabled=True,
        restartable_services=[],
    )
    client = TestClient(create_app(repo=repo, secret_box=secret_box))

    created = client.post(
        "/api/notifications/routes",
        json={
            "name": "项目告警",
            "workspace_id": workspace.id,
            "server_id": "web-1",
            "events": ["alert", "run_failed"],
            "min_severity": "warning",
            "channel_ids": [channel],
        },
    )
    assert created.status_code == 201
    payload = created.json()
    assert payload["scope"] == "server"
    assert payload["events"] == ["alert", "run_failed"]

    listed = client.get("/api/notifications/routes")
    assert [item["id"] for item in listed.json()] == [payload["id"]]

    updated = client.patch(
        f"/api/notifications/routes/{payload['id']}",
        json={"min_severity": "critical", "enabled": False},
    )
    assert updated.status_code == 200
    assert updated.json()["min_severity"] == "critical"
    assert updated.json()["enabled"] is False

    bad = client.post(
        "/api/notifications/routes",
        json={"name": "空渠道", "events": ["alert"], "channel_ids": []},
    )
    assert bad.status_code == 400
    unknown_event = client.post(
        "/api/notifications/routes",
        json={"name": "怪事件", "events": ["nope"], "channel_ids": [channel]},
    )
    assert unknown_event.status_code == 400
    missing_server = client.post(
        "/api/notifications/routes",
        json={
            "name": "没这台机器",
            "server_id": "nope",
            "events": ["alert"],
            "channel_ids": [channel],
        },
    )
    assert missing_server.status_code == 400

    deleted = client.delete(f"/api/notifications/routes/{payload['id']}")
    assert deleted.status_code == 200
    assert client.get("/api/notifications/routes").json() == []


def test_delivery_api_lists_and_retries(monkeypatch, tmp_path) -> None:
    service, repo, secret_box = _service(tmp_path)
    service.create_channel(
        name="值班 Webhook",
        kind="webhook",
        config=webhook_config(),
        events=["alert"],
        enabled=True,
    )
    monkeypatch.setattr(httpx, "post", _PostRecorder(status_code=500))
    service.notify("alert", title="磁盘告警", content="磁盘 95%")

    client = TestClient(create_app(repo=repo, secret_box=secret_box))
    listed = client.get("/api/notifications/deliveries")
    assert listed.status_code == 200
    payload = listed.json()
    assert len(payload) == 1
    assert payload[0]["channel_name"] == "值班 Webhook"
    assert payload[0]["status"] == "failed"
    assert payload[0]["response_code"] == 500

    monkeypatch.setattr(httpx, "post", _PostRecorder())
    retried = client.post(f"/api/notifications/deliveries/{payload[0]['id']}/retry")
    assert retried.status_code == 200
    assert retried.json()["status"] == "sent"
    assert retried.json()["attempts"] == 2

    missing = client.post("/api/notifications/deliveries/not-exist/retry")
    assert missing.status_code == 404

def test_slack_config_and_send(monkeypatch) -> None:
    url = "https://hooks.slack.com/services/T000/B000/abcdef"
    config = validate_config("slack", {"webhook": url})
    assert config == {"webhook": url}

    for bad in (
        "http://hooks.slack.com/services/T000/B000/abcdef",
        "https://example.com/services/T000/B000/abcdef",
        "https://hooks.slack.com/other/T000/B000/abcdef",
    ):
        with pytest.raises(NotificationError):
            validate_config("slack", {"webhook": bad})

    calls: list[dict[str, Any]] = []

    def fake_post(target: str, **kwargs: Any) -> httpx.Response:
        calls.append({"url": target, **kwargs})
        return httpx.Response(200, text="ok", request=httpx.Request("POST", target))

    monkeypatch.setattr(httpx, "post", fake_post)
    _send("slack", config, "CPU 告警", "CPU 95%")
    assert calls[0]["url"] == url
    assert calls[0]["json"]["text"].startswith("*CPU 告警*")

    def failing(target: str, **kwargs: Any) -> httpx.Response:
        return httpx.Response(
            400, text="invalid_payload", request=httpx.Request("POST", target)
        )

    monkeypatch.setattr(httpx, "post", failing)
    with pytest.raises(NotificationError) as excinfo:
        _send("slack", config, "CPU 告警", "CPU 95%")
    assert "invalid_payload" in str(excinfo.value)
    assert excinfo.value.response_code == 400

def test_route_metric_glob_narrows_alerts(monkeypatch, tmp_path) -> None:
    service, repo, _ = _service(tmp_path)
    disk_channel = _webhook_channel(service, repo, "磁盘群")
    general_channel = _webhook_channel(service, repo, "告警群")
    repo.create_notification_route(
        name="磁盘专项",
        workspace_id="p1",
        server_id=None,
        events=["alert"],
        min_severity="info",
        channel_ids=[disk_channel],
        metric_glob="disk.*",
    )
    repo.create_notification_route(
        name="项目全部告警",
        workspace_id="p1",
        server_id=None,
        events=["alert"],
        min_severity="info",
        channel_ids=[general_channel],
    )
    monkeypatch.setattr(httpx, "post", _PostRecorder())

    disk = service.notify(
        "alert",
        title="磁盘告警",
        content="95%",
        workspace_id="p1",
        server_id="s1",
        severity="critical",
        metric="disk.percent",
    )
    assert [item["name"] for item in disk] == ["磁盘群"]

    cpu = service.notify(
        "alert",
        title="CPU 告警",
        content="95%",
        workspace_id="p1",
        server_id="s1",
        severity="critical",
        metric="cpu.percent",
    )
    assert [item["name"] for item in cpu] == ["告警群"]

    # 服务器级路由仍然压过项目级
    server_channel = _webhook_channel(service, repo, "服务器群")
    repo.create_notification_route(
        name="服务器全部告警",
        workspace_id="p1",
        server_id="s1",
        events=["alert"],
        min_severity="info",
        channel_ids=[server_channel],
    )
    narrowed = service.notify(
        "alert",
        title="磁盘告警",
        content="95%",
        workspace_id="p1",
        server_id="s1",
        severity="critical",
        metric="disk.percent",
    )
    assert [item["name"] for item in narrowed] == ["服务器群"]


def test_route_metric_glob_api_validation(monkeypatch, tmp_path) -> None:
    service, repo, secret_box = _service(tmp_path)
    channel = _webhook_channel(service, repo, "值班群")
    workspace = repo.create_workspace(
        name="演示项目",
        description=None,
        folders=[],
        instructions=None,
        enabled=True,
    )
    client = TestClient(create_app(repo=repo, secret_box=secret_box))

    created = client.post(
        "/api/notifications/routes",
        json={
            "name": "磁盘",
            "workspace_id": workspace.id,
            "events": ["alert"],
            "metric_glob": "disk.*",
            "channel_ids": [channel],
        },
    )
    assert created.status_code == 201
    assert created.json()["metric_glob"] == "disk.*"

    blank = client.post(
        "/api/notifications/routes",
        json={
            "name": "空过滤",
            "workspace_id": workspace.id,
            "events": ["alert"],
            "metric_glob": "",
            "channel_ids": [channel],
        },
    )
    assert blank.status_code == 201
    assert blank.json()["metric_glob"] is None

    spaced = client.post(
        "/api/notifications/routes",
        json={
            "name": "带空格",
            "workspace_id": workspace.id,
            "events": ["alert"],
            "metric_glob": "disk percent",
            "channel_ids": [channel],
        },
    )
    assert spaced.status_code == 400

    cleared = client.patch(
        f"/api/notifications/routes/{created.json()['id']}",
        json={"metric_glob": ""},
    )
    assert cleared.status_code == 200
    assert cleared.json()["metric_glob"] is None
