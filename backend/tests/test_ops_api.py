"""P0 运维 API：项目资源、Wiki、任务与备份只读接口。"""

from __future__ import annotations

from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from ops_agent.api import create_app
from ops_agent.ops.collectors import CollectorResult, Fact
from ops_agent.ops.observations import ingest_scan
from ops_agent.ops.wiki import refresh_server_wiki
from ops_agent.repo import SqlRepository


def _setup(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'ops.db'}")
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
        address="127.0.0.1",
        ssh_user="root",
        auth_method="agent",
        enabled=True,
        restartable_services=[],
    )
    return TestClient(create_app(repo=repo)), repo, workspace.id


def test_project_resources_wiki_and_jobs(tmp_path) -> None:
    client, repo, workspace_id = _setup(tmp_path)
    response = client.post(
        f"/api/ops/projects/{workspace_id}/resources",
        json={"server_id": "web-1", "environment": "prod", "role": "web"},
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["resource"]["resource_id"] == "web-1"
    assert payload["job_id"]

    resources = client.get(
        f"/api/ops/projects/{workspace_id}/resources"
    ).json()
    assert len(resources) == 1
    assert resources[0]["role"] == "web"

    ingest_scan(
        repo,
        workspace_id=workspace_id,
        server_id="web-1",
        results=[
            CollectorResult(
                "identity",
                "success",
                [
                    Fact("identity", "os.name", "Ubuntu 24.04"),
                    Fact("identity", "kernel", "6.8"),
                ],
                "evidence",
            )
        ],
        mode="quick",
    )
    refresh_server_wiki(repo, workspace_id, "web-1")

    pages = client.get(
        f"/api/ops/projects/{workspace_id}/wiki/pages"
    ).json()
    assert len(pages) == 1
    page = pages[0]
    assert page["category"] == "handbook"
    detail = client.get(f"/api/ops/wiki/pages/{page['id']}").json()
    assert "Ubuntu 24.04" in detail["content_md"]
    note = client.put(
        f"/api/ops/wiki/pages/{page['id']}/note",
        json={"content_md": "人工备注：测试环境"},
    )
    assert note.status_code == 200
    exported = client.get(f"/api/ops/wiki/pages/{page['id']}/export")
    assert "人工备注：测试环境" in exported.text

    jobs = client.get(f"/api/ops/jobs?workspace_id={workspace_id}").json()
    assert jobs and jobs[0]["job_type"] == "scan"

    backups = client.get(
        "/api/ops/backups",
        params={"workspace_id": workspace_id, "server_id": "web-1", "path": "/opt/app.jar"},
    ).json()
    assert backups == []


def test_wiki_refresh_and_unknown_server_scope(tmp_path) -> None:
    client, repo, workspace_id = _setup(tmp_path)
    client.post(
        f"/api/ops/projects/{workspace_id}/resources",
        json={"server_id": "web-1"},
    )
    response = client.post(
        f"/api/ops/projects/{workspace_id}/wiki/refresh",
        json={"servers": [], "mode": "quick"},
    )
    assert response.status_code == 200
    assert response.json()["job_type"] == "wiki_refresh"
    denied = client.post(
        f"/api/ops/projects/{workspace_id}/scan",
        json={"servers": ["db-1"], "mode": "quick"},
    )
    assert denied.status_code == 400


def test_api_allows_pure_remote_workspace(tmp_path) -> None:
    client, _repo, _workspace_id = _setup(tmp_path)
    response = client.post(
        "/api/workspaces",
        json={
            "name": "纯远程项目",
            "description": None,
            "folders": [],
            "instructions": None,
            "enabled": True,
        },
    )
    assert response.status_code == 201
    assert response.json()["folders"] == []


def test_monitoring_sample_alert_and_ack(tmp_path, monkeypatch) -> None:
    client, _repo, workspace_id = _setup(tmp_path)
    client.post(
        f"/api/ops/projects/{workspace_id}/resources",
        json={"server_id": "web-1"},
    )
    monkeypatch.setenv("OPS_AGENT_MONITORING_ENABLED", "1")
    import ops_agent.ops.monitoring as monitoring

    raw = """__OPS_CPU__
 1  0  0 1000 200 300 0 0 0 0 100 200  5  3  5  0  0
__OPS_MEM__
MemTotal:       1000 kB
MemAvailable:    500 kB
__OPS_LOAD__
0.10 0.10 0.10 1/100 1
__OPS_DF__
/dev/sda1 ext4 100000 10000 90000 10% /
__OPS_FAILED__
0"""
    monkeypatch.setattr(monitoring, "run_remote", lambda *a, **k: raw)
    for _ in range(3):
        response = client.post(
            f"/api/ops/projects/{workspace_id}/monitoring/sample"
        )
        assert response.status_code == 200
    data = client.get(
        f"/api/ops/projects/{workspace_id}/monitoring"
    ).json()
    assert data["enabled"] is True
    assert data["servers"][0]["metrics"]
    assert data["alerts"]
    alert = data["alerts"][0]
    assert alert["condition_state"] == "firing"
    assert alert["rule_name"] == "CPU 使用率过高"
    ack = client.post(f"/api/ops/alerts/{alert['id']}/ack")
    assert ack.status_code == 200
    assert ack.json()["workflow_state"] == "acknowledged"


def test_alert_rule_crud_and_validation(tmp_path) -> None:
    client, _repo, workspace_id = _setup(tmp_path)
    rules = client.get("/api/ops/alert-rules").json()
    assert len(rules) == 4
    assert all(item["builtin"] for item in rules)
    cpu_rule = next(item for item in rules if item["metric"] == "cpu.percent")

    created = client.post(
        "/api/ops/alert-rules",
        json={
            "name": "低阈值 CPU",
            "metric": "cpu.percent",
            "threshold": 50,
            "recovery_threshold": 45,
            "consecutive": 2,
            "severity": "critical",
            "workspace_id": workspace_id,
        },
    )
    assert created.status_code == 201
    custom = created.json()
    assert custom["builtin"] is False
    assert custom["workspace_id"] == workspace_id

    updated = client.patch(
        f"/api/ops/alert-rules/{custom['id']}",
        json={"threshold": 60, "enabled": False},
    )
    assert updated.status_code == 200
    assert updated.json()["threshold"] == 60
    assert updated.json()["enabled"] is False

    assert client.delete(f"/api/ops/alert-rules/{custom['id']}").status_code == 200
    blocked = client.delete(f"/api/ops/alert-rules/{cpu_rule['id']}")
    assert blocked.status_code == 400

    bad_metric = client.post(
        "/api/ops/alert-rules",
        json={"name": "bad", "metric": "unknown.metric", "threshold": 1},
    )
    assert bad_metric.status_code == 400
    bad_recovery = client.post(
        "/api/ops/alert-rules",
        json={
            "name": "bad",
            "metric": "cpu.percent",
            "threshold": 80,
            "recovery_threshold": 90,
        },
    )
    assert bad_recovery.status_code == 400


def test_backup_rules_pin_and_backup_action(tmp_path) -> None:
    client, repo, workspace_id = _setup(tmp_path)
    client.post(
        f"/api/ops/projects/{workspace_id}/resources",
        json={"server_id": "web-1"},
    )
    created = client.post(
        "/api/ops/backup-rules",
        json={
            "workspace_id": workspace_id,
            "server_id": "web-1",
            "path_glob": "/tmp/*.conf",
            "kind": "text",
            "destination": "local",
            "retention_versions": 2,
            "retention_days": 7,
            "enabled": True,
        },
    )
    assert created.status_code == 201
    rule = created.json()
    assert rule["scope"] == "path"
    updated = client.patch(
        f"/api/ops/backup-rules/{rule['id']}",
        json={"retention_versions": 3},
    )
    assert updated.status_code == 200
    assert updated.json()["retention_versions"] == 3
    assert any(
        item["id"] == rule["id"]
        for item in client.get(
            "/api/ops/backup-rules", params={"workspace_id": workspace_id}
        ).json()
    )
    assert client.delete(f"/api/ops/backup-rules/{rule['id']}").status_code == 200

    invalid = client.post(
        "/api/ops/backup-rules",
        json={
            "server_id": "web-1",
            "kind": "text",
            "destination": "local",
            "retention_versions": 2,
            "retention_days": 7,
            "enabled": True,
        },
    )
    assert invalid.status_code == 400

    action = client.post(
        "/api/ops/actions",
        json={
            "workspace_id": workspace_id,
            "server_id": "web-1",
            "action": "backup",
            "path": "/tmp/demo.conf",
        },
    )
    assert action.status_code == 200
    assert action.json()["tool"] == "file_backup_create"
    assert action.json()["approval"]["status"] == "pending"

    record = repo.create_file_backup(
        workspace_id=workspace_id,
        server_id="web-1",
        source_path="/tmp/demo.conf",
        backup_path=str(tmp_path / "demo.enc"),
        kind="text",
        destination="local",
        size_bytes=10,
        sha256="a" * 64,
        rule_id=None,
        version=1,
        expires_at=None,
    )
    pinned = client.post(
        f"/api/ops/backups/{record.id}/pin", json={"pinned": True}
    )
    assert pinned.status_code == 200
    assert pinned.json()["pinned"] is True


def test_wiki_search_export_versions_and_rollback(tmp_path) -> None:
    client, repo, workspace_id = _setup(tmp_path)
    repo.add_project_resource(workspace_id, "web-1")
    ingest_scan(
        repo,
        workspace_id=workspace_id,
        server_id="web-1",
        results=[
            CollectorResult(
                "identity",
                "success",
                [Fact("identity", "os.name", "Ubuntu 24.04")],
                "evidence",
            )
        ],
        mode="quick",
    )
    refresh_server_wiki(repo, workspace_id, "web-1")
    page = next(
        item
        for item in client.get(
            f"/api/ops/projects/{workspace_id}/wiki/pages"
        ).json()
        if item["category"] == "handbook" and item["scope_id"] == "web-1"
    )
    detail = client.get(f"/api/ops/wiki/pages/{page['id']}").json()
    original = detail["content_md"]
    assert "Ubuntu 24.04" in original

    export = client.get(f"/api/ops/wiki/pages/{page['id']}/export")
    assert export.status_code == 200
    assert "Ubuntu 24.04" in export.text
    search = client.get(
        "/api/ops/wiki/search",
        params={"workspace_id": workspace_id, "q": "Ubuntu"},
    )
    assert search.status_code == 200
    assert search.json()

    repo.upsert_wiki_page(
        workspace_id=workspace_id,
        scope_type="server",
        scope_id="web-1",
        category="handbook",
        title=page["title"],
        content_md="# changed content",
        content_json={"category": "handbook"},
        freshness_at=None,
    )
    versions = client.get(f"/api/ops/wiki/pages/{page['id']}").json()["versions"]
    assert len(versions) == 2

    pinned = client.post(
        f"/api/ops/wiki/pages/{page['id']}/versions/1/pin",
        json={"pinned": True},
    )
    assert pinned.status_code == 200
    assert pinned.json()["pinned"] is True
    version = client.get(f"/api/ops/wiki/pages/{page['id']}/versions/1")
    assert version.status_code == 200
    assert "Ubuntu 24.04" in version.json()["content_md"]

    rollback = client.post(
        f"/api/ops/wiki/pages/{page['id']}/versions/1/rollback"
    )
    assert rollback.status_code == 200
    restored = client.get(f"/api/ops/wiki/pages/{page['id']}").json()
    assert restored["content_md"] == original
    assert restored["versions"][0]["change_kind"] == "rollback"


def test_backup_cleanup_plan_route_and_project_rule(tmp_path) -> None:
    client, repo, workspace_id = _setup(tmp_path)
    repo.add_project_resource(workspace_id, "web-1")
    repo.create_backup_rule(
        scope="path",
        workspace_id=workspace_id,
        server_id="web-1",
        path_glob="/tmp/demo*",
        kind="artifact",
        destination="same_dir",
        name_pattern="{filename}_bak{date}_v{version}",
        max_size_bytes=1024,
        retention_versions=1,
        retention_days=30,
        priority=1,
        enabled=True,
    )
    for version, size in ((1, 5), (2, 6)):
        repo.create_file_backup(
            workspace_id=workspace_id,
            server_id="web-1",
            source_path="/tmp/demo.jar",
            backup_path=f"/tmp/demo.jar_bak_v{version}",
            kind="artifact",
            destination="same_dir",
            size_bytes=size,
            sha256=str(version) * 64,
            rule_id=None,
            version=version,
            expires_at=None,
        )
    response = client.get(
        "/api/ops/backups/cleanup-plan",
        params={
            "workspace_id": workspace_id,
            "server_id": "web-1",
            "path": "/tmp/demo.jar",
        },
    )
    assert response.status_code == 200
    payload = response.json()
    assert len(payload["items"]) == 1
    assert payload["items"][0]["version"] == 1


def test_alert_detail_and_workflow(tmp_path) -> None:
    from ops_agent.ops.monitoring import ensure_default_alert_rules

    client, repo, workspace_id = _setup(tmp_path)
    repo.add_project_resource(workspace_id, "web-1")
    ensure_default_alert_rules(repo)
    rule = repo.list_alert_rules()[0]
    alert = repo.create_alert_instance(
        workspace_id=workspace_id,
        server_id="web-1",
        rule_id=rule.id,
        fingerprint="fp-detail",
        metric=rule.metric,
        dimensions={},
        severity="warning",
        condition_state="firing",
        workflow_state="open",
        value=95.0,
        threshold=90.0,
        first_fired_at=None,
        last_fired_at=None,
        last_value_at=None,
    )
    detail = client.get(f"/api/ops/alerts/{alert.id}")
    assert detail.status_code == 200
    assert detail.json()["rule_name"] == rule.name
    assert detail.json()["diagnostic"] is None
    updated = client.post(
        f"/api/ops/alerts/{alert.id}/workflow", json={"state": "resolved"}
    )
    assert updated.status_code == 200
    assert updated.json()["workflow_state"] == "resolved"
    assert client.get(f"/api/ops/alerts/{alert.id}").json()["workflow_state"] == "resolved"


def test_metric_trend_endpoint(tmp_path) -> None:
    from datetime import datetime, timedelta, timezone

    client, repo, workspace_id = _setup(tmp_path)
    repo.add_project_resource(workspace_id, "web-1")
    now = datetime.now(timezone.utc)
    repo.add_metric_samples(
        [
            {
                "workspace_id": workspace_id,
                "server_id": "web-1",
                "metric": "cpu.percent",
                "dimensions": {},
                "value": 40.0,
                "unit": "percent",
                "source": "ssh",
                "observed_at": now - timedelta(hours=2),
            }
        ]
    )
    repo.replace_metric_rollups(
        bucket="hour",
        start=now - timedelta(hours=3),
        end=now,
        rows=[
            {
                "workspace_id": workspace_id,
                "server_id": "web-1",
                "metric": "cpu.percent",
                "dimensions": {},
                "dimensions_key": "{}",
                "bucket": "hour",
                "bucket_start": now - timedelta(hours=2),
                "value_avg": 40.0,
                "value_min": 35.0,
                "value_max": 45.0,
                "sample_count": 10,
                "unit": "percent",
                "source": "ssh",
            }
        ],
    )
    response = client.get(
        f"/api/ops/projects/{workspace_id}/metrics",
        params={
            "server_id": "web-1",
            "metric": "cpu.percent",
            "bucket": "hour",
            "hours": 24,
        },
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["points"]
    assert payload["points"][0]["value_avg"] == 40.0
    assert payload["last_sample_at"]


def test_alert_rule_import_export_reset_and_scope(tmp_path) -> None:
    client, repo, workspace_id = _setup(tmp_path)
    repo.add_project_resource(workspace_id, "web-1")
    created = client.post(
        "/api/ops/alert-rules",
        json={
            "name": "项目规则",
            "metric": "cpu.percent",
            "threshold": 70,
            "recovery_threshold": 65,
            "consecutive": 2,
            "severity": "warning",
            "enabled": True,
            "workspace_id": workspace_id,
        },
    )
    assert created.status_code == 201
    exported = client.get(
        "/api/ops/alert-rules/export", params={"workspace_id": workspace_id}
    )
    assert exported.status_code == 200
    assert any(item["name"] == "项目规则" for item in exported.json()["rules"])

    imported = client.post(
        "/api/ops/alert-rules/import",
        json={
            "workspace_id": workspace_id,
            "replace": True,
            "rules": [
                {
                    "name": "服务器路径规则",
                    "metric": "disk.percent",
                    "threshold": 80,
                    "recovery_threshold": 75,
                    "consecutive": 2,
                    "severity": "critical",
                    "enabled": True,
                    "server_id": "web-1",
                    "path_glob": "/data*",
                }
            ],
        },
    )
    assert imported.status_code == 200
    assert imported.json()["created"] == 1
    rules = client.get(
        "/api/ops/alert-rules", params={"workspace_id": workspace_id}
    ).json()
    assert any(item["server_id"] == "web-1" and item["path_glob"] == "/data*" for item in rules)

    invalid_scope = client.post(
        "/api/ops/alert-rules",
        json={
            "name": "bad",
            "metric": "disk.percent",
            "threshold": 80,
            "path_glob": "/data*",
            "workspace_id": workspace_id,
        },
    )
    assert invalid_scope.status_code == 400

    reset = client.post(
        "/api/ops/alert-rules/reset", params={"workspace_id": workspace_id}
    )
    assert reset.status_code == 200
    remaining = client.get(
        "/api/ops/alert-rules", params={"workspace_id": workspace_id}
    ).json()
    assert all(item["builtin"] for item in remaining)


def test_run_artifacts_lists_backups_and_file_operations(tmp_path) -> None:
    client, repo, workspace_id = _setup(tmp_path)
    session = repo.create_session("排查会话", workspace_id=workspace_id)
    run = repo.create_run(session.id, "检查 nginx 配置")
    backup = repo.create_file_backup(
        workspace_id=workspace_id,
        server_id="web-1",
        source_path="/etc/nginx/nginx.conf",
        backup_path="/tmp/backups/nginx.conf.v1",
        kind="text",
        destination="local",
        size_bytes=2048,
        sha256="deadbeef",
        rule_id=None,
        version=1,
        expires_at=None,
        run_id=run.id,
    )
    repo.append_event(run.id, "approval_required", {"approval_id": "ap-1"})
    repo.create_file_operation(
        workspace_id=workspace_id,
        server_id="web-1",
        path="/etc/nginx/nginx.conf",
        operation="write",
        backup_id=backup.id,
        approval_id="ap-1",
    )
    payload = client.get(f"/api/ops/runs/{run.id}/artifacts").json()
    assert [item["id"] for item in payload["backups"]] == [backup.id]
    assert payload["backups"][0]["source_path"] == "/etc/nginx/nginx.conf"
    assert payload["files"][0]["path"] == "/etc/nginx/nginx.conf"
    assert payload["files"][0]["operation"] == "write"
    assert payload["changes"] == []
