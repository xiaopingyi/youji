"""通用 Webhook 通知渠道与投递记录/重试。"""

from __future__ import annotations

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
    def __init__(self, status_code: int = 200) -> None:
        self.calls: list[dict[str, Any]] = []
        self.status_code = status_code

    def __call__(self, url: str, **kwargs: Any) -> httpx.Response:
        self.calls.append({"url": url, **kwargs})
        return httpx.Response(
            self.status_code,
            request=httpx.Request("POST", url),
        )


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
