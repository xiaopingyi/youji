"""外部监控数据源：Prometheus 解析、服务器匹配、同步与 API。"""

from __future__ import annotations

from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from core.secret_store import SecretBox
from ops_agent.api import create_app
from ops_agent.config import Settings
from ops_agent.ops import connectors
from ops_agent.ops.connectors import (
    ConnectorError,
    normalise_host,
    prometheus_instant,
    resolve_server_id,
    sync_source,
)
from ops_agent.repo import SqlRepository


class _GetRecorder:
    def __init__(self, payload: dict[str, Any], status_code: int = 200) -> None:
        self.payload = payload
        self.status_code = status_code
        self.calls: list[dict[str, Any]] = []

    def __call__(self, url: str, **kwargs: Any) -> httpx.Response:
        self.calls.append({"url": url, **kwargs})
        return httpx.Response(
            self.status_code,
            json=self.payload,
            request=httpx.Request("GET", url),
        )


def _vector(*rows: tuple[str, str]) -> dict[str, Any]:
    return {
        "status": "success",
        "data": {
            "resultType": "vector",
            "result": [
                {"metric": {"instance": instance}, "value": [1793000000, value]}
                for instance, value in rows
            ],
        },
    }


def _settings(**overrides: Any) -> Settings:
    values = {
        "target_hosts": ("web-1",),
        "monitoring_enabled": True,
        "monitoring_notification_cooldown_minutes": 30,
    }
    values.update(overrides)
    return Settings(**values)


def _setup(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'conn.db'}")
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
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
        address="10.0.0.5",
        ssh_user="root",
        auth_method="agent",
        enabled=True,
        restartable_services=[],
    )
    secret_box = SecretBox(tmp_path / "key")
    return repo, workspace.id, secret_box


class _Notifier:
    def __init__(self) -> None:
        self.events: list[str] = []

    def notify(self, event: str, **kwargs: Any):
        self.events.append(event)
        return [{"ok": True}]


def test_prometheus_instant_parsing_and_errors(monkeypatch) -> None:
    recorder = _GetRecorder(_vector(("10.0.0.5:9100", "42.5")))
    monkeypatch.setattr(httpx, "get", recorder)
    rows = prometheus_instant("http://prom:9090/", "up", token="tk")
    assert rows == [
        {"instance": "10.0.0.5:9100", "value": 42.5, "labels": {"instance": "10.0.0.5:9100"}}
    ]
    call = recorder.calls[0]
    assert call["url"] == "http://prom:9090/api/v1/query"
    assert call["params"] == {"query": "up"}
    assert call["headers"]["Authorization"] == "Bearer tk"

    bad_status = _GetRecorder({"status": "error", "error": "bad query"})
    monkeypatch.setattr(httpx, "get", bad_status)
    with pytest.raises(ConnectorError) as excinfo:
        prometheus_instant("http://prom:9090", "up")
    assert "bad query" in str(excinfo.value)

    http_error = _GetRecorder({}, status_code=502)
    monkeypatch.setattr(httpx, "get", http_error)
    with pytest.raises(ConnectorError):
        prometheus_instant("http://prom:9090", "up")


def test_normalise_host_and_resolve_server() -> None:
    assert normalise_host("http://10.0.0.5:9100/metrics") == "10.0.0.5"
    assert normalise_host("node@10.0.0.5:9100") == "10.0.0.5"
    assert normalise_host("WEB-1") == "web-1"

    class Server:
        def __init__(self, alias: str, address: str) -> None:
            self.alias = alias
            self.address = address

    servers = [Server("web-1", "10.0.0.5"), Server("db-1", "10.0.0.6")]
    assert resolve_server_id("10.0.0.5:9100", instance_map={}, servers=servers) == "web-1"
    assert (
        resolve_server_id(
            "prom-1:9100", instance_map={"prom-1:9100": "db-1"}, servers=servers
        )
        == "db-1"
    )
    assert (
        resolve_server_id("prom-1:9100", instance_map={"prom-1": "db-1"}, servers=servers)
        == "db-1"
    )
    assert resolve_server_id("unknown:9100", instance_map={}, servers=servers) is None


def test_sync_source_stores_samples_and_fires_alert(monkeypatch, tmp_path) -> None:
    repo, workspace_id, secret_box = _setup(tmp_path)
    repo.create_alert_rule(
        workspace_id=workspace_id,
        name="CPU 立即告警",
        metric="cpu.percent",
        comparator=">",
        threshold=80.0,
        recovery_threshold=70.0,
        consecutive=1,
        severity="critical",
        enabled=True,
        builtin=False,
    )
    source = repo.create_monitor_source(
        name="Prometheus",
        kind="prometheus",
        base_url="http://prom:9090",
        workspace_id=workspace_id,
        token_ciphertext=secret_box.encrypt("tk"),
        queries={"cpu.percent": "100 - avg by(instance)(rate(node_cpu_seconds_total[5m]))"},
        instance_map={"10.0.0.5:9100": "web-1"},
    )
    recorder = _GetRecorder(_vector(("10.0.0.5:9100", "95")))
    monkeypatch.setattr(httpx, "get", recorder)
    notifier = _Notifier()

    result = sync_source(
        repo, _settings(), source, secret_box=secret_box, notifier=notifier
    )

    assert result["sample_count"] == 1
    assert result["servers"] == ["web-1"]
    assert result["transitions"] == 1
    assert result["notifications"] == 1
    assert notifier.events == ["alert"]

    samples = repo.list_metric_samples(
        workspace_id=workspace_id, server_id="web-1", metric="cpu.percent"
    )
    assert len(samples) == 1
    assert samples[0].value == 95.0
    assert samples[0].source == "prometheus"
    assert samples[0].dimensions["instance"] == "10.0.0.5:9100"

    updated = repo.get_monitor_source(source.id)
    assert updated.last_status == "ok"
    assert updated.last_checked_at is not None


def test_sync_source_reports_unmatched_instances(monkeypatch, tmp_path) -> None:
    repo, workspace_id, secret_box = _setup(tmp_path)
    source = repo.create_monitor_source(
        name="Prometheus",
        kind="prometheus",
        base_url="http://prom:9090",
        workspace_id=workspace_id,
        token_ciphertext=None,
        queries={"cpu.percent": "up"},
        instance_map={},
    )
    monkeypatch.setattr(httpx, "get", _GetRecorder(_vector(("10.9.9.9:9100", "12"))))
    result = sync_source(repo, _settings(), source, secret_box=secret_box)
    assert result["sample_count"] == 0
    assert result["errors"][0]["error"] == "未匹配到已配置服务器"
    assert repo.get_monitor_source(source.id).last_status == "error"


def test_monitor_source_api_crud_test_and_sync(monkeypatch, tmp_path) -> None:
    repo, workspace_id, secret_box = _setup(tmp_path)
    client = TestClient(create_app(repo=repo, secret_box=secret_box))

    created = client.post(
        "/api/ops/monitor-sources",
        json={
            "name": "Prometheus",
            "workspace_id": workspace_id,
            "base_url": "http://prom:9090/",
            "token": "tk-secret",
            "queries": {"cpu.percent": "up"},
            "instance_map": {"10.0.0.5:9100": "web-1"},
        },
    )
    assert created.status_code == 201
    payload = created.json()
    assert payload["token_set"] is True
    assert "tk-secret" not in str(payload)
    assert payload["base_url"] == "http://prom:9090"

    listed = client.get(f"/api/ops/monitor-sources?workspace_id={workspace_id}")
    assert [item["id"] for item in listed.json()] == [payload["id"]]

    bad_url = client.post(
        "/api/ops/monitor-sources",
        json={"name": "x", "workspace_id": workspace_id, "base_url": "prom:9090"},
    )
    assert bad_url.status_code == 400

    monkeypatch.setattr(httpx, "get", _GetRecorder(_vector(("10.0.0.5:9100", "55"))))
    tested = client.post(f"/api/ops/monitor-sources/{payload['id']}/test")
    assert tested.status_code == 200
    assert tested.json()["ok"] is True
    assert tested.json()["checks"][0]["series"] == 1

    synced = client.post(f"/api/ops/monitor-sources/{payload['id']}/sync")
    assert synced.status_code == 200
    assert synced.json()["sample_count"] == 1

    patched = client.patch(
        f"/api/ops/monitor-sources/{payload['id']}",
        json={"enabled": False, "token": ""},
    )
    assert patched.status_code == 200
    assert patched.json()["enabled"] is False
    assert patched.json()["token_set"] is False

    deleted = client.delete(f"/api/ops/monitor-sources/{payload['id']}")
    assert deleted.status_code == 200
    assert client.get("/api/ops/monitor-sources").json() == []


def test_sync_all_sources_aggregates(monkeypatch, tmp_path) -> None:
    repo, workspace_id, secret_box = _setup(tmp_path)
    repo.create_monitor_source(
        name="A",
        kind="prometheus",
        base_url="http://prom-a:9090",
        workspace_id=workspace_id,
        token_ciphertext=None,
        queries={"cpu.percent": "up"},
        instance_map={"10.0.0.5:9100": "web-1"},
    )
    repo.create_monitor_source(
        name="B",
        kind="prometheus",
        base_url="http://prom-b:9090",
        workspace_id=workspace_id,
        token_ciphertext=None,
        queries={"mem.percent": "up"},
        instance_map={"10.0.0.5:9100": "web-1"},
    )
    monkeypatch.setattr(httpx, "get", _GetRecorder(_vector(("10.0.0.5:9100", "11"))))
    summary = connectors.sync_all_sources(repo, _settings(), secret_box)
    assert summary["sources"] == 2
    assert summary["sample_count"] == 2
    assert summary["errors"] == []
