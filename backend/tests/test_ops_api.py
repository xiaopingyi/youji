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
    assert len(pages) == 8
    page = next(item for item in pages if item["category"] == "identity")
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
