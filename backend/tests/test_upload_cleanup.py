"""上传任务清理：过期失败/中断任务与远端临时文件。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from fakes import FakeRepo

from ops_agent.ops.upload_cleanup import cleanup_stale_upload_jobs

NOW = datetime(2026, 11, 10, 12, 0, tzinfo=timezone.utc)


def _settings(days: int = 7) -> SimpleNamespace:
    return SimpleNamespace(
        server_targets=(SimpleNamespace(alias="web-1"),),
        upload_job_retention_days=days,
    )


def _job(
    repo: FakeRepo,
    *,
    job_id: str = "job-1",
    status: str = "failed",
    days_old: int = 8,
    host: str = "web-1",
    remote_path: str = "/upload/app.tar.gz",
    temp_path: str | None = None,
) -> SimpleNamespace:
    temporary = temp_path or f"{remote_path}.upload-{job_id[:8]}"
    repo.upsert_upload_job(
        id=job_id,
        host=host,
        local_path="/tmp/app.tar.gz",
        remote_path=remote_path,
        temp_path=temporary,
        total_bytes=10,
        mtime_ns=0,
        sha256="x" * 64,
        offset_bytes=4,
        status=status,
        error="boom",
    )
    record = repo.upload_jobs[job_id]
    record.updated_at = NOW - timedelta(days=days_old)
    return record


class FakeSFTP:
    def __init__(self, files: set[str]) -> None:
        self.files = set(files)
        self.removed: list[str] = []

    def remove(self, path: str) -> None:
        if path not in self.files:
            raise FileNotFoundError(path)
        self.files.remove(path)
        self.removed.append(path)


def _connector(sftp: FakeSFTP):
    def connect(target: object) -> tuple[FakeSFTP, list[object]]:
        del target
        return sftp, []

    return connect


def test_cleanup_removes_stale_job_and_remote_temp_file() -> None:
    repo = FakeRepo()
    job = _job(repo)
    sftp = FakeSFTP({job.temp_path})

    stats = cleanup_stale_upload_jobs(
        repo, _settings(), now=NOW, connector=_connector(sftp)
    )

    assert stats == {"scanned": 1, "removed": 1, "kept": 0}
    assert job.id not in repo.upload_jobs
    assert sftp.removed == [job.temp_path]


def test_cleanup_cleans_stale_interrupted_upload() -> None:
    repo = FakeRepo()
    job = _job(repo, status="uploading")
    sftp = FakeSFTP({job.temp_path})

    stats = cleanup_stale_upload_jobs(
        repo, _settings(), now=NOW, connector=_connector(sftp)
    )

    assert stats["removed"] == 1
    assert job.id not in repo.upload_jobs


def test_cleanup_keeps_jobs_inside_retention() -> None:
    repo = FakeRepo()
    _job(repo, days_old=2)

    def fail_connect(target: object) -> tuple[object, list[object]]:
        raise AssertionError("保留期内不应连接主机")

    stats = cleanup_stale_upload_jobs(
        repo, _settings(), now=NOW, connector=fail_connect
    )

    assert stats == {"scanned": 0, "removed": 0, "kept": 0}
    assert "job-1" in repo.upload_jobs


def test_cleanup_treats_missing_temp_file_as_removed() -> None:
    repo = FakeRepo()
    job = _job(repo)
    sftp = FakeSFTP(set())

    stats = cleanup_stale_upload_jobs(
        repo, _settings(), now=NOW, connector=_connector(sftp)
    )

    assert stats["removed"] == 1
    assert job.id not in repo.upload_jobs


def test_cleanup_keeps_job_when_host_missing() -> None:
    repo = FakeRepo()
    job = _job(repo, host="gone")

    def fail_connect(target: object) -> tuple[object, list[object]]:
        raise AssertionError("主机不存在时不应尝试连接")

    stats = cleanup_stale_upload_jobs(
        repo, _settings(), now=NOW, connector=fail_connect
    )

    assert stats == {"scanned": 1, "removed": 0, "kept": 1}
    assert job.id in repo.upload_jobs
    assert "服务器配置不存在" in job.error


def test_cleanup_keeps_job_when_host_unreachable() -> None:
    repo = FakeRepo()
    job = _job(repo)

    def refused(target: object) -> tuple[object, list[object]]:
        del target
        raise OSError("connection refused")

    stats = cleanup_stale_upload_jobs(
        repo, _settings(), now=NOW, connector=refused
    )

    assert stats == {"scanned": 1, "removed": 0, "kept": 1}
    assert job.id in repo.upload_jobs
    assert "清理远端临时文件失败" in job.error


def test_cleanup_skips_unsafe_temp_path() -> None:
    repo = FakeRepo()
    job = _job(repo, temp_path="/etc/passwd")

    def fail_connect(target: object) -> tuple[object, list[object]]:
        raise AssertionError("路径不合法时不应连接主机")

    stats = cleanup_stale_upload_jobs(
        repo, _settings(), now=NOW, connector=fail_connect
    )

    assert stats == {"scanned": 1, "removed": 0, "kept": 1}
    assert job.id in repo.upload_jobs
    assert "路径不合法" in job.error


def test_cleanup_uses_agent_channel_for_agent_hosts(monkeypatch) -> None:
    from ops_agent.ops import upload_cleanup

    repo = FakeRepo()
    job = _job(repo, host="agent-host")
    calls: list[tuple[str, str]] = []
    monkeypatch.setattr(upload_cleanup, "_agent_owned", lambda host: host == "agent-host")
    monkeypatch.setattr(
        upload_cleanup,
        "_remove_via_agent",
        lambda host, path: calls.append((host, path)),
    )

    def fail_connect(target: object) -> tuple[object, list[object]]:
        raise AssertionError("Agent 主机不应走 SFTP")

    stats = cleanup_stale_upload_jobs(
        repo, _settings(), now=NOW, connector=fail_connect
    )

    assert stats == {"scanned": 1, "removed": 1, "kept": 0}
    assert calls == [("agent-host", job.temp_path)]
    assert job.id not in repo.upload_jobs


def test_cleanup_keeps_agent_job_when_remove_fails(monkeypatch) -> None:
    from ops_agent.ops import upload_cleanup

    repo = FakeRepo()
    job = _job(repo, host="agent-host")
    monkeypatch.setattr(upload_cleanup, "_agent_owned", lambda host: True)

    def offline(host: str, path: str) -> None:
        raise OSError("agent offline")

    monkeypatch.setattr(upload_cleanup, "_remove_via_agent", offline)

    stats = cleanup_stale_upload_jobs(repo, _settings(), now=NOW)

    assert stats == {"scanned": 1, "removed": 0, "kept": 1}
    assert job.id in repo.upload_jobs
    assert "清理 Agent 临时文件失败" in job.error
