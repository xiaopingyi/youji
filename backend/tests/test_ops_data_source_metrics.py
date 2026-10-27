"""P3 数据源性能观测：确定性聚合、窗口、分位数与 API。"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from ops_agent.api import create_app
from ops_agent.db.models import QueryExecutionRecord
from ops_agent.ops.data_source_metrics import (
    build_source_metrics,
    build_workspace_metrics,
)
from ops_agent.repo import SqlRepository


def _setup(tmp_path, monkeypatch):
    monkeypatch.setenv("OPS_AGENT_SECRET_KEY_FILE", str(tmp_path / "metrics.key"))
    engine = create_engine(f"sqlite:///{tmp_path / 'metrics.db'}")
    init_db(engine)
    session_factory = make_session_factory(engine)
    repo = SqlRepository(session_factory)
    workspace = repo.create_workspace(
        name="演示项目", description=None, folders=[], instructions=None, enabled=True
    )
    other = repo.create_workspace(
        name="其他项目", description=None, folders=[], instructions=None, enabled=True
    )
    return repo, session_factory, workspace, other


def _source(repo, workspace_id: str, name: str = "业务库"):
    return repo.create_data_source(
        name=name,
        kind="sqlite",
        endpoint=f"/tmp/{uuid.uuid4().hex}.db",
        workspace_id=workspace_id,
    )


def _execution(
    session_factory,
    *,
    source_id: str,
    workspace_id: str,
    created_at: datetime,
    status: str = "succeeded",
    elapsed_ms: int = 100,
    statement: str = "select 1",
    row_count: int = 1,
    truncated: bool = False,
    error: str | None = None,
):
    with session_factory() as session:
        session.add(
            QueryExecutionRecord(
                id=str(uuid.uuid4()),
                data_source_id=source_id,
                workspace_id=workspace_id,
                kind="sqlite",
                statement=statement,
                status=status,
                row_count=row_count,
                elapsed_ms=elapsed_ms,
                truncated=truncated,
                error=error,
                actor_id="tester",
                created_at=created_at,
            )
        )
        session.commit()


def test_source_metrics_percentiles_buckets_and_window(tmp_path, monkeypatch) -> None:
    repo, session_factory, workspace, _other = _setup(tmp_path, monkeypatch)
    source = _source(repo, workspace.id)
    now = datetime(2026, 10, 27, 12, 0, tzinfo=timezone.utc)
    _execution(
        session_factory,
        source_id=source.id,
        workspace_id=workspace.id,
        created_at=now - timedelta(minutes=90),
        elapsed_ms=100,
        statement="select * from users",
    )
    _execution(
        session_factory,
        source_id=source.id,
        workspace_id=workspace.id,
        created_at=now - timedelta(minutes=70),
        elapsed_ms=200,
        statement="select * from users",
    )
    _execution(
        session_factory,
        source_id=source.id,
        workspace_id=workspace.id,
        created_at=now - timedelta(minutes=10),
        elapsed_ms=1000,
        statement="select * from orders",
        truncated=True,
    )
    _execution(
        session_factory,
        source_id=source.id,
        workspace_id=workspace.id,
        created_at=now - timedelta(minutes=5),
        status="failed",
        elapsed_ms=5000,
        statement="select * from orders",
        error="timeout",
    )
    # 窗口外的记录不计入 24h。
    _execution(
        session_factory,
        source_id=source.id,
        workspace_id=workspace.id,
        created_at=now - timedelta(hours=30),
        elapsed_ms=9999,
        statement="select * from old",
    )

    metrics = build_source_metrics(repo, source.id, hours=24, now=now)
    summary = metrics["summary"]
    assert summary["total"] == 4
    assert summary["succeeded"] == 3
    assert summary["failed"] == 1
    assert summary["success_rate"] == 0.75
    assert summary["avg_elapsed_ms"] == 1575
    assert summary["p50_elapsed_ms"] == 600
    assert summary["p95_elapsed_ms"] == 4400
    assert summary["max_elapsed_ms"] == 5000
    assert summary["slow_count"] == 2
    assert summary["truncated_count"] == 1
    assert summary["rows_returned"] == 4

    # 24h 内按小时分桶：10 点 2 条、11 点 2 条。
    assert len(metrics["trend"]) == 2
    assert [item["total"] for item in metrics["trend"]] == [2, 2]
    assert metrics["bucket_seconds"] == 3600
    assert metrics["last_error"] == "timeout"
    assert metrics["last_error_at"] is not None

    top = metrics["top_statements"]
    assert top[0]["statement"] == "select * from orders"
    assert top[0]["count"] == 2
    assert top[0]["failed"] == 1

    narrow = build_source_metrics(repo, source.id, hours=1, now=now)
    assert narrow["summary"]["total"] == 2
    old_only = build_source_metrics(
        repo, source.id, hours=1, now=now - timedelta(hours=5)
    )
    assert old_only["summary"]["total"] == 0
    assert old_only["summary"]["success_rate"] is None
    assert old_only["trend"] == []


def test_workspace_metrics_isolate_projects(tmp_path, monkeypatch) -> None:
    repo, session_factory, workspace, other = _setup(tmp_path, monkeypatch)
    first = _source(repo, workspace.id, "订单库")
    second = _source(repo, workspace.id, "缓存")
    foreign = _source(repo, other.id, "其他库")
    now = datetime(2026, 10, 27, 12, 0, tzinfo=timezone.utc)
    for source in (first, second, foreign):
        _execution(
            session_factory,
            source_id=source.id,
            workspace_id=source.workspace_id,
            created_at=now - timedelta(minutes=5),
            elapsed_ms=100,
        )

    metrics = build_workspace_metrics(repo, workspace.id, hours=24, now=now)
    assert metrics["summary"]["total"] == 2
    assert {item["data_source_id"] for item in metrics["sources"]} == {
        first.id,
        second.id,
    }
    assert all(item["total"] == 1 for item in metrics["sources"])
    assert foreign.id not in {item["data_source_id"] for item in metrics["sources"]}


def test_metrics_api_and_scope(tmp_path, monkeypatch) -> None:
    repo, session_factory, workspace, other = _setup(tmp_path, monkeypatch)
    source = _source(repo, workspace.id)
    now = datetime.now(timezone.utc)
    _execution(
        session_factory,
        source_id=source.id,
        workspace_id=workspace.id,
        created_at=now - timedelta(minutes=1),
        elapsed_ms=120,
    )
    client = TestClient(create_app(repo=repo))

    detail = client.get(
        f"/api/ops/data-sources/{source.id}/metrics", params={"hours": 24}
    )
    assert detail.status_code == 200, detail.text
    assert detail.json()["summary"]["total"] == 1
    assert detail.json()["summary"]["p95_elapsed_ms"] == 120

    project = client.get(
        f"/api/ops/projects/{workspace.id}/data-source-metrics",
        params={"hours": 24},
    )
    assert project.status_code == 200
    assert project.json()["summary"]["total"] == 1
    assert project.json()["sources"][0]["name"] == "业务库"

    assert (
        client.get(f"/api/ops/data-sources/{source.id}/metrics", params={"hours": 0}).status_code
        == 422
    )
    assert (
        client.get("/api/ops/projects/missing/data-source-metrics").status_code == 404
    )
    assert (
        client.get(f"/api/ops/data-sources/missing/metrics").status_code == 404
    )
