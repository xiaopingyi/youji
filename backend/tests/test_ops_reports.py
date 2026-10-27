"""P2 报表与容量预测：确定性聚合、覆盖率、MTTR、线性预测与导出。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from ops_agent.api import create_app
from ops_agent.ops.reports import (
    build_capacity,
    build_report,
    render_csv,
    render_markdown,
)
from ops_agent.repo import SqlRepository

NOW = datetime(2026, 10, 27, 12, 0, tzinfo=timezone.utc)


def _repo() -> SqlRepository:
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def _workspace(repo: SqlRepository, *servers: str) -> str:
    workspace = repo.create_workspace(
        name="项目", description=None, folders=[], instructions=None
    )
    for server in servers or ("web-1",):
        repo.add_project_resource(workspace.id, server)
    return workspace.id


def _samples(
    repo: SqlRepository,
    workspace_id: str,
    server_id: str,
    metric: str,
    values: list[float],
    *,
    start: datetime,
    step_minutes: int = 10,
    dimensions: dict | None = None,
) -> None:
    rows = []
    for index, value in enumerate(values):
        rows.append(
            {
                "workspace_id": workspace_id,
                "server_id": server_id,
                "metric": metric,
                "dimensions": dimensions or {},
                "value": float(value),
                "unit": "percent",
                "source": "ssh",
                "observed_at": start + timedelta(minutes=index * step_minutes),
            }
        )
    repo.add_metric_samples(rows)


def _finding(
    repo: SqlRepository,
    workspace_id: str,
    *,
    title: str,
    status: str,
    first_seen_at: datetime,
    resolved_at: datetime | None = None,
    severity: str = "warning",
    category: str = "fault_sign",
) -> None:
    repo.create_finding(
        workspace_id=workspace_id,
        server_id="web-1",
        rule_id=f"builtin:{title}",
        fingerprint=title,
        title=title,
        category=category,
        severity=severity,
        status=status,
        first_seen_at=first_seen_at,
        last_seen_at=first_seen_at,
        last_checked_at=first_seen_at,
        resolved_at=resolved_at,
        details={},
        check_result_id=None,
    )


def _alert(
    repo: SqlRepository,
    workspace_id: str,
    *,
    fingerprint: str,
    severity: str,
    condition_state: str,
    workflow_state: str,
    first_fired_at: datetime,
    recovered_at: datetime | None = None,
) -> None:
    repo.create_alert_instance(
        workspace_id=workspace_id,
        server_id="web-1",
        rule_id="builtin:cpu",
        fingerprint=fingerprint,
        metric="cpu.percent",
        dimensions={},
        severity=severity,
        condition_state=condition_state,
        workflow_state=workflow_state,
        value=95.0,
        threshold=90.0,
        first_fired_at=first_fired_at,
        last_fired_at=first_fired_at,
        last_value_at=first_fired_at,
        recovered_at=recovered_at,
    )


def test_report_aggregates_metrics_alerts_findings_and_coverage() -> None:
    repo = _repo()
    workspace_id = _workspace(repo, "web-1", "db-1")
    now = datetime.now(timezone.utc)
    _samples(
        repo,
        workspace_id,
        "web-1",
        "cpu.percent",
        [20, 30, 40],
        start=now - timedelta(hours=1),
    )
    _samples(
        repo,
        workspace_id,
        "web-1",
        "memory.percent",
        [50, 60],
        start=now - timedelta(hours=1),
    )
    _samples(
        repo,
        workspace_id,
        "web-1",
        "disk.percent",
        [80, 85],
        start=now - timedelta(hours=1),
        dimensions={"mount": "/"},
    )
    _samples(
        repo,
        workspace_id,
        "web-1",
        "services.failed_count",
        [1, 2],
        start=now - timedelta(hours=1),
    )

    _alert(
        repo,
        workspace_id,
        fingerprint="recovered",
        severity="critical",
        condition_state="recovered",
        workflow_state="resolved",
        first_fired_at=now - timedelta(hours=3),
        recovered_at=now - timedelta(hours=1),
    )
    _alert(
        repo,
        workspace_id,
        fingerprint="firing",
        severity="warning",
        condition_state="firing",
        workflow_state="open",
        first_fired_at=now - timedelta(minutes=30),
    )
    _alert(
        repo,
        workspace_id,
        fingerprint="manual-close",
        severity="warning",
        condition_state="resolved",
        workflow_state="resolved",
        first_fired_at=now - timedelta(days=10),
    )

    _finding(
        repo,
        workspace_id,
        title="disk",
        status="open",
        first_seen_at=now - timedelta(hours=1),
        severity="critical",
    )
    _finding(
        repo,
        workspace_id,
        title="old",
        status="resolved",
        first_seen_at=now - timedelta(days=3),
        resolved_at=now - timedelta(hours=2),
        severity="warning",
        category="security_baseline",
    )

    report = build_report(
        repo,
        workspace_id=workspace_id,
        period="daily",
        timezone_name="Asia/Shanghai",
        sample_interval_seconds=60,
        now=now,
    )
    assert report["timezone"] == "Asia/Shanghai"
    assert report["coverage"]["servers"] == 2
    assert report["coverage"]["servers_with_samples"] == 1
    assert report["coverage"]["servers_missing"] == ["db-1"]
    assert report["coverage"]["sample_count"] == 9

    web = next(item for item in report["servers"] if item["server_id"] == "web-1")
    assert web["cpu_avg"] == 30.0
    assert web["memory_avg"] == 55.0
    assert web["disk_max"] == 85.0
    assert web["failed_services_max"] == 2.0
    assert web["disk_mounts"] == [{"mount": "/", "value": 85.0}]

    assert report["alerts"]["opened"] == 2
    assert report["alerts"]["recovered"] == 1
    assert report["alerts"]["active_now"] == 1
    assert report["alerts"]["mttr_seconds"] == 7200.0
    assert report["alerts"]["mttr_samples"] == 1
    assert report["alerts"]["by_severity"] == {"critical": 1, "warning": 1}

    assert report["findings"]["opened"] == 1
    assert report["findings"]["resolved"] == 1
    assert report["findings"]["active_now"] == 1
    assert report["findings"]["by_severity"] == {"critical": 1}

    markdown = render_markdown(report)
    assert "# 运维日报" in markdown
    assert "Asia/Shanghai" in markdown
    assert "db-1" in markdown


def test_csv_export_blocks_formula_injection() -> None:
    repo = _repo()
    workspace_id = _workspace(repo, "=cmd|' /C calc'!A0")
    report = build_report(
        repo,
        workspace_id=workspace_id,
        period="daily",
        now=datetime.now(timezone.utc),
    )
    payload = render_csv(report)
    assert "'=cmd" in payload
    assert payload.splitlines()[0].startswith("server_id,")


def test_capacity_forecast_stable_and_insufficient() -> None:
    repo = _repo()
    workspace_id = _workspace(repo, "web-1")
    start = NOW - timedelta(days=30)
    # 每天 +1%，30 天后 79%，预计约 11 天到 90%。
    _samples(
        repo,
        workspace_id,
        "web-1",
        "disk.percent",
        [50 + index for index in range(30)],
        start=start,
        step_minutes=24 * 60,
        dimensions={"mount": "/"},
    )
    _samples(
        repo,
        workspace_id,
        "web-1",
        "disk.percent",
        [40] * 30,
        start=start,
        step_minutes=24 * 60,
        dimensions={"mount": "/data"},
    )
    _samples(
        repo,
        workspace_id,
        "web-1",
        "disk.percent",
        [95],
        start=start,
        step_minutes=24 * 60,
        dimensions={"mount": "/full"},
    )
    payload = build_capacity(
        repo,
        workspace_id=workspace_id,
        metric="disk.percent",
        days=30,
        now=NOW,
        sample_interval_seconds=24 * 3600,
    )
    series = {item["dimensions"]["mount"]: item for item in payload["series"]}
    assert series["/"]["status"] == "forecast"
    assert 8 <= series["/"]["days_to_threshold"] <= 14
    assert series["/"]["r2"] > 0.99
    assert series["/data"]["status"] == "stable"
    assert series["/full"]["status"] == "insufficient_data"
    assert payload["summary"]["by_status"]["forecast"] == 1

    # 样本足够但波动过大时只给低置信度参考。
    repo2 = _repo()
    workspace2 = _workspace(repo2, "web-1")
    noisy = [50 + (index % 2) * 20 + index * 0.1 for index in range(30)]
    _samples(
        repo2,
        workspace2,
        "web-1",
        "disk.percent",
        noisy,
        start=start,
        step_minutes=24 * 60,
        dimensions={"mount": "/"},
    )
    noisy_payload = build_capacity(
        repo2,
        workspace_id=workspace2,
        metric="disk.percent",
        days=30,
        now=NOW,
        sample_interval_seconds=24 * 3600,
    )
    assert noisy_payload["series"][0]["status"] == "low_confidence"
    assert noisy_payload["series"][0]["predicted_at"] is not None


def _client(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'reports.db'}")
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    workspace = repo.create_workspace(
        name="演示项目", description=None, folders=[], instructions=None, enabled=True
    )
    repo.add_project_resource(workspace.id, "web-1")
    return TestClient(create_app(repo=repo)), repo, workspace.id


def test_report_and_capacity_api(tmp_path) -> None:
    client, repo, workspace_id = _client(tmp_path)
    now = datetime.now(timezone.utc)
    _samples(
        repo,
        workspace_id,
        "web-1",
        "disk.percent",
        [70 + index for index in range(20)],
        start=now - timedelta(days=19),
        step_minutes=24 * 60,
        dimensions={"mount": "/"},
    )

    response = client.get(
        f"/api/ops/projects/{workspace_id}/reports",
        params={"period": "weekly", "timezone": "Asia/Shanghai"},
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["period"] == "weekly"
    assert payload["coverage"]["servers_with_samples"] == 1

    bad = client.get(
        f"/api/ops/projects/{workspace_id}/reports", params={"period": "yearly"}
    )
    assert bad.status_code == 400

    markdown = client.get(
        f"/api/ops/projects/{workspace_id}/reports/export",
        params={"period": "daily", "format": "markdown"},
    )
    assert markdown.status_code == 200
    assert "# 运维日报" in markdown.text
    csv_response = client.get(
        f"/api/ops/projects/{workspace_id}/reports/export",
        params={"period": "daily", "format": "csv"},
    )
    assert csv_response.status_code == 200
    assert csv_response.text.splitlines()[0].startswith("server_id,")

    capacity = client.get(
        f"/api/ops/projects/{workspace_id}/capacity",
        params={"metric": "disk.percent", "days": 30, "threshold": 90},
    )
    assert capacity.status_code == 200
    assert capacity.json()["series"][0]["status"] in {
        "forecast",
        "low_confidence",
        "exceeded",
    }
    exported = client.get(
        f"/api/ops/projects/{workspace_id}/capacity/export",
        params={"metric": "disk.percent", "days": 30},
    )
    assert exported.status_code == 200
    assert "容量预测" in exported.text
