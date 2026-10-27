"""AI 运维手册：证据、推断标记、敏感字段过滤与任务链路。"""

from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from ops_agent.config import Settings
from ops_agent.ops.collectors import CollectorResult, Fact
from ops_agent.ops.jobs import enqueue_ai_wiki, process_next_ops_job
from ops_agent.ops.observations import ingest_scan
from ops_agent.repo import SqlRepository


def _repo() -> SqlRepository:
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def _settings() -> Settings:
    return Settings(target_hosts=("web-1",))


def _seed(repo: SqlRepository) -> str:
    workspace = repo.create_workspace(
        name="演示项目",
        description=None,
        folders=["/tmp/demo"],
        instructions=None,
    )
    repo.add_project_resource(workspace.id, "web-1", role="web")
    ingest_scan(
        repo,
        workspace_id=workspace.id,
        server_id="web-1",
        results=[
            CollectorResult(
                "identity",
                "success",
                [
                    Fact("identity", "os.name", "Ubuntu 24.04"),
                    Fact("identity", "uptime", "up 3 days"),
                ],
                "identity evidence",
            ),
            CollectorResult(
                "services",
                "success",
                [
                    Fact("services", "running", ["nginx.service"]),
                    Fact("services", "failed", []),
                ],
                "services evidence",
            ),
            CollectorResult(
                "security",
                "success",
                [
                    Fact("security", "sshd", {"PermitRootLogin": "no"}),
                    Fact("security", "db.password", "hunter2"),
                ],
                "security evidence",
            ),
        ],
        mode="quick",
    )
    return workspace.id


class FakeSettingsService:
    def resolve_operational_settings(self, base):
        return base

    def resolve_runtime_settings(self, base):
        return replace(base, model="fake-model")


class FakeClient:
    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.chat = SimpleNamespace(completions=self)

    def create(self, **options):
        self.calls.append(options)
        content = (
            "## 1. 服务器画像\n\n"
            "运行 Ubuntu 24.04。[事实: os.name @ 2026-10-27T00:00:00+00:00]\n\n"
            "> 推断：可能是 Web 服务器，依据是 nginx 正在运行。\n\n"
            "## 2. 架构与依赖\n\n未知。\n\n"
            "## 3. 服务与端口\n\nnginx 正在运行。\n\n"
            "## 4. 性能与容量\n\n未采集。\n\n"
            "## 5. 安全与合规\n\nsshd 已采集。\n\n"
            "## 6. 故障排查建议\n\n只读检查 nginx 状态。\n\n"
            "## 7. 未知与待补采\n\n未知。\n"
        )
        return SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content=content))]
        )


def test_ai_wiki_job_generates_pages_with_evidence(monkeypatch) -> None:
    repo = _repo()
    workspace_id = _seed(repo)
    client = FakeClient()
    monkeypatch.setattr(
        "ops_agent.ops.ai_wiki.build_chat_client", lambda runtime: client
    )
    job = enqueue_ai_wiki(repo, workspace_id=workspace_id, server_ids=["web-1"])
    assert job.job_type == "wiki_ai"

    assert process_next_ops_job(
        repo, settings=_settings(), settings_service=FakeSettingsService()
    )
    finished = repo.get_ops_job(job.id)
    assert finished is not None
    assert finished.status == "succeeded"
    assert finished.result["model"] == "fake-model"

    server_page = repo.get_wiki_page(workspace_id, "server", "web-1", "manual")
    assert server_page is not None
    assert server_page.title == "web-1 · AI 运维手册"
    assert "AI 生成" in server_page.content_md
    assert "证据索引" in server_page.content_md
    assert "os.name" in server_page.content_md
    assert "> 推断：" in server_page.content_md
    assert "hunter2" not in server_page.content_md
    assert server_page.content_json["ai"] is True

    project_page = repo.get_wiki_page(workspace_id, "project", workspace_id, "manual")
    assert project_page is not None
    assert "演示项目" in project_page.content_md
    assert "证据索引" in project_page.content_md

    assert len(client.calls) == 2
    server_prompt = client.calls[0]["messages"][1]["content"]
    assert "事实清单" in server_prompt
    assert "os.name" in server_prompt
    assert "hunter2" not in server_prompt
    assert client.calls[0]["model"] == "fake-model"


def test_ai_wiki_rejects_server_outside_project() -> None:
    repo = _repo()
    workspace_id = _seed(repo)
    with pytest.raises(ValueError, match="服务器不在项目范围"):
        enqueue_ai_wiki(repo, workspace_id=workspace_id, server_ids=["db-1"])