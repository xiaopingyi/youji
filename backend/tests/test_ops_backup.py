"""P0 文件备份/恢复：命名、敏感文件、保留、回滚。"""

from __future__ import annotations

import hashlib
from datetime import datetime, timezone

import pytest
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from core.secret_store import SecretBox
from ops_agent.config import Settings
from ops_agent.ops.backup import BackupService
from ops_agent.ops.remote_files import BaseBackend, RemoteFileError, RemoteStat
from ops_agent.repo import SqlRepository


class FakeBackend(BaseBackend):
    supports_sftp = True
    supports_text_io = True
    text_limit_bytes = 5 * 1024 * 1024

    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}
        self.free = 10 * 1024 * 1024 * 1024
        self.copies: list[tuple[str, str]] = []

    def stat(self, path: str) -> RemoteStat:
        if path not in self.files:
            raise FileNotFoundError(path)
        data = self.files[path]
        return RemoteStat(path, len(data), 0o644, int(datetime.now().timestamp()))

    def exists(self, path: str) -> bool:
        return path in self.files

    def read_bytes(self, path: str, *, limit: int) -> bytes:
        data = self.files[path]
        if len(data) > limit:
            raise RemoteFileError("too large")
        return data

    def write_bytes_atomic(self, path: str, data: bytes, *, mode=None) -> None:
        self.files[path] = data

    def delete(self, path: str) -> None:
        del self.files[path]

    def sha256(self, path: str) -> str:
        return hashlib.sha256(self.files[path]).hexdigest()

    def copy(self, source: str, target: str) -> None:
        self.files[target] = self.files[source]
        self.copies.append((source, target))

    def move(self, source: str, target: str) -> None:
        self.copy(source, target)
        del self.files[source]

    def free_bytes(self, directory: str) -> int:
        return self.free


def _repo() -> SqlRepository:
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def _settings() -> Settings:
    return Settings(
        target_hosts=("web-1",),
        knowledge_workspace_id="ws-1",
    )


def _service(tmp_path) -> tuple[BackupService, FakeBackend, SqlRepository]:
    backend = FakeBackend()
    repo = _repo()
    service = BackupService(
        repo,
        _settings(),
        SecretBox(tmp_path / "settings.key"),
        root=tmp_path / "backups",
        backend_factory=lambda settings, server: backend,
    )
    return service, backend, repo


def test_text_write_backs_up_and_restores(tmp_path) -> None:
    service, backend, repo = _service(tmp_path)
    backend.files["/etc/app.conf"] = b"one\n"
    result = service.write_text(
        workspace_id="ws-1",
        server_id="web-1",
        path="/etc/app.conf",
        content="two\n",
    )
    assert backend.files["/etc/app.conf"] == b"two\n"
    assert result["backup_id"]
    records = repo.list_file_backups(
        workspace_id="ws-1", server_id="web-1", source_path="/etc/app.conf"
    )
    assert len(records) == 1
    assert records[0].kind == "text"
    assert records[0].destination == "local"
    assert records[0].backup_path.endswith(".enc")
    assert service.diff(
        workspace_id="ws-1", server_id="web-1", backup_id=records[0].id
    ).count("one") >= 1
    restored = service.restore(
        workspace_id="ws-1",
        server_id="web-1",
        backup_id=records[0].id,
    )
    assert backend.files["/etc/app.conf"] == b"one\n"
    assert restored["after_hash"] == records[0].sha256
    # 恢复前会再备份当前内容
    assert len(
        repo.list_file_backups(
            workspace_id="ws-1",
            server_id="web-1",
            source_path="/etc/app.conf",
        )
    ) == 2


def test_artifact_backup_name_does_not_end_with_jar(tmp_path) -> None:
    service, backend, repo = _service(tmp_path)
    backend.files["/opt/app.jar"] = b"jar-v1"
    record = service.backup_file(
        workspace_id="ws-1",
        server_id="web-1",
        path="/opt/app.jar",
    )
    assert record.kind == "artifact"
    assert record.destination == "same_dir"
    assert "/opt/app.jar_bak" in record.backup_path
    assert not record.backup_path.endswith(".jar")
    assert backend.files[record.backup_path] == b"jar-v1"
    backend.files["/opt/app.jar"] = b"jar-v2"
    service.restore(
        workspace_id="ws-1", server_id="web-1", backup_id=record.id
    )
    assert backend.files["/opt/app.jar"] == b"jar-v1"


def test_pattern_ending_with_artifact_extension_is_rejected(tmp_path) -> None:
    service, backend, repo = _service(tmp_path)
    backend.files["/opt/app.jar"] = b"jar"
    repo.create_backup_rule(
        scope="path",
        workspace_id="ws-1",
        server_id="web-1",
        path_glob="/opt/*.jar",
        kind="artifact",
        destination="same_dir",
        name_pattern="{filename}_bak{date}{ext}",
        max_size_bytes=200 * 1024 * 1024,
        retention_versions=10,
        retention_days=30,
        priority=1,
        enabled=True,
    )
    with pytest.raises(RemoteFileError, match="不能以制品扩展名结尾"):
        service.backup_file(
            workspace_id="ws-1", server_id="web-1", path="/opt/app.jar"
        )


def test_sensitive_files_are_rejected(tmp_path) -> None:
    service, backend, _ = _service(tmp_path)
    backend.files["/opt/.env"] = b"SECRET=1"
    with pytest.raises(RemoteFileError, match="敏感文件"):
        service.read_text("web-1", "/opt/.env")
    with pytest.raises(RemoteFileError, match="敏感文件"):
        service.backup_file(
            workspace_id="ws-1", server_id="web-1", path="/opt/.env"
        )


def test_cleanup_plan_and_delete(tmp_path) -> None:
    service, backend, repo = _service(tmp_path)
    backend.files["/etc/app.conf"] = b"v0"
    for index in range(12):
        backend.files["/etc/app.conf"] = f"v{index}".encode()
        service.backup_file(
            workspace_id="ws-1",
            server_id="web-1",
            path="/etc/app.conf",
        )
    plan = service.cleanup_plan(
        workspace_id="ws-1",
        server_id="web-1",
        source_path="/etc/app.conf",
    )
    assert len(plan) == 2
    assert all(item["backup_id"] for item in plan)
    target = plan[0]
    service.delete_backup(
        workspace_id="ws-1",
        server_id="web-1",
        backup_id=target["backup_id"],
    )
    assert repo.get_file_backup(target["backup_id"]) is None


def test_cleanup_deletes_plan_items(tmp_path) -> None:
    service, backend, repo = _service(tmp_path)
    backend.files["/etc/app.conf"] = b"v0"
    for index in range(12):
        backend.files["/etc/app.conf"] = f"v{index}".encode()
        service.backup_file(
            workspace_id="ws-1",
            server_id="web-1",
            path="/etc/app.conf",
        )
    deleted = service.cleanup(
        workspace_id="ws-1",
        server_id="web-1",
        source_path="/etc/app.conf",
    )
    assert len(deleted) == 2
    remaining = repo.list_file_backups(
        workspace_id="ws-1",
        server_id="web-1",
        source_path="/etc/app.conf",
    )
    assert len(remaining) == 10
    assert not any(item["backup_id"] in {row.id for row in remaining} for item in deleted)


def test_alias_only_target_does_not_claim_sftp() -> None:
    from ops_agent.config import ServerTarget
    from ops_agent.ops.remote_files import supports_direct_sftp

    alias_only = ServerTarget(alias="xinjiapo", address=None, ssh_user="ubuntu")
    assert supports_direct_sftp(alias_only) is False
    with_address = ServerTarget(
        alias="host", address="10.0.0.1", ssh_user="root", auth_method="agent"
    )
    assert supports_direct_sftp(with_address) is True


class CommandTextFakeBackend(FakeBackend):
    supports_sftp = False
    supports_text_io = True
    text_limit_bytes = 64 * 1024


def test_text_backup_and_restore_without_sftp(tmp_path) -> None:
    backend = CommandTextFakeBackend()
    repo = _repo()
    service = BackupService(
        repo,
        _settings(),
        SecretBox(tmp_path / "settings.key"),
        root=tmp_path / "backups",
        backend_factory=lambda settings, server: backend,
    )
    backend.files["/etc/app.conf"] = b"version=1\n"
    service.write_text(
        workspace_id="ws-1",
        server_id="web-1",
        path="/etc/app.conf",
        content="version=2\n",
    )
    assert service.read_text("web-1", "/etc/app.conf") == "version=2\n"
    record = service.backup_file(
        workspace_id="ws-1", server_id="web-1", path="/etc/app.conf"
    )
    assert record.destination == "local"
    backend.files["/etc/app.conf"] = b"version=3\n"
    service.restore(
        workspace_id="ws-1", server_id="web-1", backup_id=record.id
    )
    assert backend.files["/etc/app.conf"] == b"version=2\n"


def test_command_text_write_limit() -> None:
    from ops_agent.ops.remote_files import CommandBackend, RemoteUnsupported

    backend = CommandBackend(Settings(target_hosts=("web-1",)), "web-1", None)
    with pytest.raises(RemoteUnsupported, match="上限"):
        backend.write_bytes_atomic(
            "/tmp/test.conf", b"x" * (backend.text_limit_bytes + 1)
        )
