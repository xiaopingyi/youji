"""备份定时清理：开关、幂等入队、保留策略与并发保护。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from ops_agent.config import Settings
from ops_agent.ops.jobs import maybe_enqueue_backup_cleanup, process_next_ops_job
from ops_agent.repo import SqlRepository


def _repo() -> SqlRepository:
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def _settings(**overrides) -> Settings:
    values = {
        "target_hosts": ("web-1",),
        "backup_auto_cleanup": True,
        "backup_auto_cleanup_interval_hours": 24,
    }
    values.update(overrides)
    return Settings(**values)


def _workspace(repo: SqlRepository) -> str:
    workspace = repo.create_workspace(
        name="project",
        description=None,
        folders=[],
        instructions=None,
    )
    repo.add_project_resource(workspace.id, "web-1")
    return workspace.id


def _seed(
    repo: SqlRepository,
    tmp_path,
    workspace_id: str,
    *,
    server_id: str = "web-1",
    path: str = "/etc/app.conf",
    versions: int = 12,
    expired_versions: set[int] | None = None,
) -> list:
    now = datetime.now(timezone.utc)
    expired = expired_versions or set()
    records = []
    for version in range(1, versions + 1):
        backup_path = tmp_path / f"{server_id}-{version}.enc"
        backup_path.write_text("x", encoding="ascii")
        records.append(
            repo.create_file_backup(
                workspace_id=workspace_id,
                server_id=server_id,
                source_path=path,
                backup_path=str(backup_path),
                kind="text",
                destination="local",
                size_bytes=10,
                sha256="a" * 64,
                rule_id=None,
                version=version,
                expires_at=(
                    now - timedelta(days=1)
                    if version in expired
                    else now + timedelta(days=30)
                ),
            )
        )
    return records


class _SettingsService:
    def resolve_operational_settings(self, base: Settings) -> Settings:
        return base


def test_scheduler_is_off_by_default(tmp_path) -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    _seed(repo, tmp_path, workspace_id)

    settings = _settings(backup_auto_cleanup=False)
    assert maybe_enqueue_backup_cleanup(repo, settings=settings) == []
    assert repo.list_ops_jobs(workspace_id) == []


def test_scheduler_enqueues_once_per_interval(tmp_path) -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    _seed(repo, tmp_path, workspace_id)
    settings = _settings()
    now = datetime(2026, 10, 26, 12, 0, tzinfo=timezone.utc)

    created = maybe_enqueue_backup_cleanup(repo, settings=settings, now=now)
    assert len(created) == 1
    job = repo.get_ops_job(created[0])
    assert job is not None
    assert job.job_type == "backup_cleanup"
    assert job.status == "queued"
    assert job.payload == {"trigger": "schedule"}

    assert maybe_enqueue_backup_cleanup(
        repo, settings=settings, now=now + timedelta(minutes=10)
    ) == []
    assert len(
        maybe_enqueue_backup_cleanup(
            repo, settings=settings, now=now + timedelta(hours=25)
        )
    ) == 1


def test_scheduler_skips_empty_and_archived_projects(tmp_path) -> None:
    repo = _repo()
    empty = repo.create_workspace(
        name="empty", description=None, folders=[], instructions=None
    )
    archived = repo.create_workspace(
        name="archived", description=None, folders=[], instructions=None
    )
    repo.add_project_resource(archived.id, "web-1")
    _seed(repo, tmp_path, archived.id)
    repo.archive_workspace(archived.id)
    settings = _settings()

    assert maybe_enqueue_backup_cleanup(repo, settings=settings) == []
    assert repo.list_ops_jobs(empty.id) == []
    assert repo.list_ops_jobs(archived.id) == []


def test_cleanup_job_deletes_retention_versions(tmp_path) -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    records = _seed(repo, tmp_path, workspace_id)
    settings = _settings()
    job = repo.create_ops_job(
        job_type="backup_cleanup",
        workspace_id=workspace_id,
        scope_type="project",
        scope_id=workspace_id,
        payload={"trigger": "schedule"},
        created_by="scheduler",
    )

    assert process_next_ops_job(
        repo, settings=settings, settings_service=_SettingsService()
    )

    job = repo.get_ops_job(job.id)
    assert job is not None
    assert job.status == "succeeded"
    assert job.result["deleted"] == 2
    assert job.result["freed_bytes"] == 20
    remaining = repo.list_file_backups(
        workspace_id=workspace_id,
        server_id="web-1",
        source_path="/etc/app.conf",
    )
    assert [item.version for item in remaining] == list(range(12, 2, -1))
    for record in records[:2]:
        assert not (tmp_path / f"web-1-{record.version}.enc").exists()
    audits, total = repo.list_audit_logs(action="backup.cleanup")
    assert total == 1
    assert audits[0].outcome == "succeeded"
    assert audits[0].actor_id == "scheduler"


def test_cleanup_keeps_pinned_and_newest_but_removes_expired(tmp_path) -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    records = _seed(
        repo,
        tmp_path,
        workspace_id,
        versions=4,
        expired_versions={3},
    )
    repo.set_backup_pinned(records[1].id, True)
    settings = _settings()
    job = repo.create_ops_job(
        job_type="backup_cleanup",
        workspace_id=workspace_id,
        scope_type="project",
        scope_id=workspace_id,
        payload={"trigger": "schedule"},
        created_by="scheduler",
    )

    assert process_next_ops_job(
        repo, settings=settings, settings_service=_SettingsService()
    )

    remaining = {
        item.version
        for item in repo.list_file_backups(
            workspace_id=workspace_id,
            server_id="web-1",
            source_path="/etc/app.conf",
        )
    }
    assert remaining == {1, 2, 4}
    assert repo.get_file_backup(records[2].id) is None


def test_cleanup_skips_busy_and_unauthorized_sources(tmp_path) -> None:
    repo = _repo()
    workspace_id = _workspace(repo)
    _seed(repo, tmp_path, workspace_id, server_id="web-1")
    _seed(repo, tmp_path, workspace_id, server_id="db-1", path="/srv/db.conf")
    repo.add_project_resource(workspace_id, "db-1")
    settings = _settings(target_hosts=("web-1",))
    owner = "other-operation"
    assert repo.acquire_resource_lock("web-1:/etc/app.conf", owner)
    job = repo.create_ops_job(
        job_type="backup_cleanup",
        workspace_id=workspace_id,
        scope_type="project",
        scope_id=workspace_id,
        payload={"trigger": "schedule"},
        created_by="scheduler",
    )

    try:
        assert process_next_ops_job(
            repo, settings=settings, settings_service=_SettingsService()
        )
    finally:
        repo.release_resource_lock("web-1:/etc/app.conf", owner)

    job = repo.get_ops_job(job.id)
    assert job is not None
    assert job.status == "partial"
    assert job.result["skipped"] == 2
    assert job.result["deleted"] == 0
    reasons = {item["reason"] for item in job.result["sources"]}
    assert reasons == {"busy", "server_not_authorized"}


def test_env_switches_parse() -> None:
    settings = Settings.from_env(
        {
            "OPS_AGENT_BACKUP_AUTO_CLEANUP": "yes",
            "OPS_AGENT_BACKUP_AUTO_CLEANUP_INTERVAL_HOURS": "6",
        }
    )
    assert settings.backup_auto_cleanup is True
    assert settings.backup_auto_cleanup_interval_hours == 6
    assert Settings.from_env({}).backup_auto_cleanup is False
