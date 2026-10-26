"""P0 运维底座：项目范围、任务、观测、Wiki 投影与采集解析。"""

from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from ops_agent.config import Settings
from ops_agent.ops.collectors import CollectorResult, Fact, collect_server
from ops_agent.ops.jobs import enqueue_scan, process_next_ops_job
from ops_agent.ops.observations import ingest_scan
from ops_agent.ops.scope import resolve_server_scope
from ops_agent.ops.wiki import refresh_project_wiki, refresh_server_wiki
from ops_agent.repo import SqlRepository


def _repo() -> SqlRepository:
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def _settings() -> Settings:
    return Settings(target_hosts=("web-1", "db-1"))


def _collector_results() -> list[CollectorResult]:
    now = datetime.now(timezone.utc)
    return [
        CollectorResult(
            "identity",
            "success",
            [
                Fact("identity", "os.name", "Ubuntu 24.04"),
                Fact("identity", "kernel", "6.8.0"),
                Fact("identity", "arch", "x86_64"),
                Fact("identity", "uptime", "up 3 days"),
            ],
            "identity evidence",
            coverage={"observed_at": now.isoformat()},
        ),
        CollectorResult(
            "services",
            "success",
            [
                Fact("services", "running", ["nginx.service", "sshd.service"]),
                Fact("services", "failed", ["old.service"]),
                Fact("services", "failed_count", 1),
            ],
            "services evidence",
        ),
        CollectorResult(
            "ports",
            "success",
            [
                Fact(
                    "services",
                    "ports",
                    [{"proto": "tcp", "state": "LISTEN", "address": "0.0.0.0", "port": "22"}],
                )
            ],
            "ports evidence",
        ),
        CollectorResult(
            "storage",
            "success",
            [
                Fact(
                    "storage",
                    "disks",
                    [
                        {
                            "filesystem": "/dev/sda1",
                            "size": "100G",
                            "used": "90G",
                            "available": "10G",
                            "use_percent": "90%",
                            "mount": "/",
                        }
                    ],
                )
            ],
            "storage evidence",
        ),
        CollectorResult(
            "security",
            "success",
            [
                Fact("security", "sshd", {"PermitRootLogin": "yes"}),
                Fact("security", "sudo_rule_count", 1),
            ],
            "security evidence",
        ),
    ]


def test_project_scope_intersects_global_and_project() -> None:
    repo = _repo()
    repo.add_project_resource("ws-1", "web-1")
    assert resolve_server_scope(repo, _settings(), workspace_id="ws-1") == ["web-1"]
    assert resolve_server_scope(repo, _settings(), workspace_id="ws-2") == []
    repo.remove_project_resource("ws-1", "web-1")
    assert resolve_server_scope(repo, _settings(), workspace_id="ws-1") == []


def test_ingest_and_wiki_are_deterministic_facts() -> None:
    repo = _repo()
    repo.add_project_resource("ws-1", "web-1")
    batch_id = ingest_scan(
        repo,
        workspace_id="ws-1",
        server_id="web-1",
        results=_collector_results(),
        mode="quick",
    )
    assert repo.get_ops_job("missing") is None
    facts = repo.list_facts("ws-1", "web-1")
    assert {fact.fact_key for fact in facts} >= {"os.name", "failed_count", "disks"}
    pages = refresh_server_wiki(repo, "ws-1", "web-1")
    assert len(pages) == 8
    services_page = repo.get_wiki_page("ws-1", "server", "web-1", "services")
    assert services_page is not None
    assert "失败服务数：1" in services_page.content_md
    assert "old.service" in services_page.content_md
    assert "模型推断" in services_page.content_md
    overview = refresh_project_wiki(repo, "ws-1", "演示项目")
    assert "绑定服务器 1 台" in overview.content_md
    events = repo.list_pending_ops_events()
    assert any(event.event_type == "observation.batch_committed" for event in events)
    assert repo.get_evidence(facts[0].evidence_id) is not None
    assert batch_id


def test_job_claim_and_scan_processing(monkeypatch) -> None:
    repo = _repo()
    repo.add_project_resource("ws-1", "web-1")
    job = enqueue_scan(repo, workspace_id="ws-1", server_ids=["web-1"], mode="quick")
    assert job.status == "queued"
    claimed = repo.claim_next_ops_job()
    assert claimed is not None and claimed.id == job.id

    class FakeSettingsService:
        def resolve_operational_settings(self, base):
            return base

    monkeypatch.setattr(
        "ops_agent.ops.jobs.collect_server",
        lambda settings, server_id, mode="quick": _collector_results(),
    )
    # 已经 claim 的任务不由 process_next 再次认领；先放回 queued 验证完整链路。
    repo.update_ops_job(job.id, status="queued")
    assert process_next_ops_job(
        repo,
        settings=_settings(),
        settings_service=FakeSettingsService(),
    )
    finished = repo.get_ops_job(job.id)
    assert finished.status == "succeeded"
    assert finished.result["planned"] == 1
    assert repo.get_wiki_page("ws-1", "project", "ws-1", "overview") is not None


def test_collector_parsing_with_mock_remote(monkeypatch) -> None:
    output = {
        "identity": (
            "__OPS_OS__\nPRETTY_NAME=\"Ubuntu 24.04\"\nVERSION_ID=\"24.04\"\n"
            "__OPS_UNAME__\nLinux 6.8.0 x86_64\n__OPS_UPTIME__\nup 2 days\n"
        ),
        "services": (
            "__OPS_RUNNING__\nnginx.service loaded active running nginx\n"
            "__OPS_FAILED__\nbroken.service loaded failed failed broken\n"
        ),
        "ports": "__OPS_PORTS__\ntcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n",
        "network": (
            "__OPS_ADDR__\neth0 UP 10.0.0.2/24\n__OPS_ROUTE__\ndefault via 10.0.0.1\n"
            "__OPS_DNS__\nnameserver 1.1.1.1\n"
        ),
        "storage": (
            "__OPS_DF__\nFilesystem Size Used Avail Use% Mounted on\n"
            "/dev/sda1 100G 20G 80G 20% /\n"
            "__OPS_INODE__\nFilesystem Inodes IUsed IFree IUse% Mounted on\n"
            "/dev/sda1 1000 100 900 10% /\n"
            "__OPS_MOUNT__\n/ ext4 /dev/sda1\n"
        ),
        "security": (
            "__OPS_USER__\nuid=0(root)\n__OPS_USERS__\nubuntu:1000:/bin/bash\n"
            "__OPS_SSHD__\nPermitRootLogin no\nPasswordAuthentication no\n"
            "__OPS_SUDO__\nroot ALL=(ALL:ALL) ALL\n"
        ),
    }
    calls: list[str] = []

    def fake_run_remote(target, alias, command, **kwargs):
        calls.append(alias)
        markers = (
            ("__OPS_OS__", "identity"),
            ("__OPS_RUNNING__", "services"),
            ("__OPS_PORTS__", "ports"),
            ("__OPS_ADDR__", "network"),
            ("__OPS_DF__", "storage"),
            ("__OPS_USER__", "security"),
        )
        for marker, key in markers:
            if marker in command:
                return output[key]
        return ""

    monkeypatch.setattr("ops_agent.ops.collectors.run_remote", fake_run_remote)
    results = collect_server(_settings(), "web-1", mode="quick")
    assert len(results) == 6
    by_id = {item.collector_id: item for item in results}
    assert by_id["identity"].status == "success"
    assert by_id["services"].status == "success"
    assert by_id["ports"].status == "success"
    assert by_id["storage"].status == "success"
    assert by_id["security"].status == "success"
    assert calls == ["web-1"] * 6
    assert by_id["services"].facts[2].value == 1
    assert by_id["security"].facts[2].value["PermitRootLogin"] == "no"
