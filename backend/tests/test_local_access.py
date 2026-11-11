"""本机权限闸门、读写工具与上传工具的边界测试。"""

from __future__ import annotations

import dataclasses
import hashlib
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from fakes import FakeRepo
from ops_agent.config import ServerTarget, Settings
from ops_agent.local_access import LocalAccess, LocalAccessError
from ops_agent import local_tools
from ops_agent.local_tools import (
    LOCAL_READ_TOOL,
    LOCAL_WRITE_TOOL,
    UPLOAD_TO_SERVER_TOOL,
    build_local_tools,
)


def _settings(root: Path, **overrides) -> Settings:
    base = Settings.from_env({})
    values = {
        "local_enabled": True,
        "local_mode": "ask",
        "local_roots": (
            {
                "path": str(root),
                "read": True,
                "write": True,
                "upload": True,
            },
        ),
        "local_sensitive_paths": (),
        "local_read_max_bytes": 1024 * 1024,
        "local_write_max_bytes": 1024 * 1024,
        "local_upload_max_bytes": 1024 * 1024,
        "target_hosts": ("web-1",),
        "command_allowed_roots": ("/srv", "/opt"),
        "server_targets": (
            ServerTarget(
                alias="web-1",
                address="127.0.0.1",
                ssh_user="root",
            ),
        ),
    }
    values.update(overrides)
    return dataclasses.replace(base, **values)


def test_access_requires_root_and_capability(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    outside = tmp_path / "outside.txt"
    outside.write_text("x")
    settings = _settings(root)
    access = LocalAccess(settings)

    decision = access.resolve(str(root / "a.txt"), "read")
    assert decision.path == (root / "a.txt")
    with pytest.raises(LocalAccessError, match="不在已授权"):
        access.resolve(str(outside), "read")

    read_only = dataclasses.replace(
        settings,
        local_roots=(
            {"path": str(root), "read": True, "write": False, "upload": False},
        ),
    )
    with pytest.raises(LocalAccessError, match="未授权"):
        LocalAccess(read_only).resolve(str(root / "a.txt"), "write")


def test_sensitive_path_and_symlink_escape_are_denied(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    secret_dir = root / "secret"
    secret_dir.mkdir()
    (secret_dir / "id_rsa").write_text("key")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "passwd").write_text("x")
    link = root / "escape"
    link.symlink_to(outside, target_is_directory=True)

    settings = _settings(root, local_sensitive_paths=(str(secret_dir),))
    access = LocalAccess(settings)
    with pytest.raises(LocalAccessError, match="敏感目录"):
        access.resolve(str(secret_dir / "id_rsa"), "read")
    with pytest.raises(LocalAccessError, match="不在已授权"):
        access.resolve(str(link / "passwd"), "read", must_exist=True)


def test_mode_and_rules(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    target = str(root / "logs" / "a.log")
    settings = _settings(
        root,
        local_mode="readonly",
        local_rules=({"path_prefix": str(root / "logs"), "effect": "deny"},),
    )
    with pytest.raises(LocalAccessError, match="只读模式"):
        LocalAccess(settings).resolve(target, "write")

    allowed = _settings(
        root,
        local_rules=({"path_prefix": str(root / "logs"), "effect": "allow"},),
    )
    assert LocalAccess(allowed).resolve(target, "read").ask is False
    asked = _settings(
        root,
        local_rules=({"path_prefix": str(root / "logs"), "effect": "ask"},),
    )
    assert LocalAccess(asked).resolve(target, "read").ask is True
    denied = _settings(
        root,
        local_rules=({"path_prefix": str(root / "logs"), "effect": "deny"},),
    )
    with pytest.raises(LocalAccessError, match="命中本地规则"):
        LocalAccess(denied).resolve(target, "read")


def test_local_read_and_write_tools(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    settings = _settings(root)
    repo = FakeRepo()
    tools = build_local_tools(repo)

    written = tools[LOCAL_WRITE_TOOL].runner(
        {"path": str(root / "a.txt"), "content": "hello\nworld"},
        settings,
    )
    assert "已写入" in written
    assert (root / "a.txt").read_text() == "hello\nworld"

    read = tools[LOCAL_READ_TOOL].runner(
        {"path": str(root / "a.txt")}, settings
    )
    assert "hello" in read

    small = dataclasses.replace(settings, local_read_max_bytes=3)
    with pytest.raises(LocalAccessError, match="超过读取上限"):
        tools[LOCAL_READ_TOOL].runner(
            {"path": str(root / "a.txt")}, small
        )

    assert tools[LOCAL_WRITE_TOOL].requires_approval is True
    assert any(item.category == "local_access" for item in repo.audit_logs)


class _FakeHandle:
    def __init__(self, owner, remote: str, mode: str = "wb") -> None:
        self.owner = owner
        self.remote = remote
        self.buffer = bytearray(owner.files.get(remote, b""))
        self.position = 0

    def seek(self, offset: int) -> None:
        self.position = max(0, int(offset))

    def write(self, data: bytes) -> None:
        end = self.position + len(data)
        if len(self.buffer) < end:
            self.buffer.extend(b"\x00" * (end - len(self.buffer)))
        self.buffer[self.position : end] = data
        self.position = end

    def flush(self) -> None:
        self.owner.files[self.remote] = bytes(self.buffer)

    def close(self) -> None:
        self.flush()


class FakeSFTP:
    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}

    def open(self, remote: str, mode: str = "wb"):
        if "w" in mode:
            self.files[remote] = b""
        return _FakeHandle(self, remote, mode)

    def stat(self, remote: str) -> SimpleNamespace:
        if remote not in self.files:
            raise OSError("not found")
        return SimpleNamespace(st_size=len(self.files[remote]))

    def posix_rename(self, old: str, new: str) -> None:
        self.files[new] = self.files.pop(old)

    def remove(self, remote: str) -> None:
        self.files.pop(remote, None)

    def chmod(self, remote: str, mode: int) -> None:
        return None


def test_upload_tool_streams_and_checks_size(tmp_path: Path, monkeypatch) -> None:
    root = tmp_path / "root"
    root.mkdir()
    package = root / "app.tar.gz"
    package.write_bytes(b"package-data")
    settings = _settings(root)
    repo = FakeRepo()
    fake = FakeSFTP()
    monkeypatch.setattr(
        local_tools,
        "open_sftp_chain",
        lambda target, timeout=15: (fake, []),
    )
    tool = build_local_tools(repo)[UPLOAD_TO_SERVER_TOOL]

    output = tool.runner(
        {
            "host": "web-1",
            "local_path": str(package),
            "remote_path": "/srv/app.tar.gz",
        },
        settings,
    )
    assert "/srv/app.tar.gz" in fake.files
    assert hashlib.sha256(b"package-data").hexdigest() in output
    assert tool.requires_approval is True

    with pytest.raises(LocalAccessError, match="允许写入"):
        tool.runner(
            {
                "host": "web-1",
                "local_path": str(package),
                "remote_path": "/etc/app.tar.gz",
            },
            settings,
        )

    small = dataclasses.replace(settings, local_upload_max_bytes=3)
    with pytest.raises(LocalAccessError, match="超过上传上限"):
        tool.runner(
            {
                "host": "web-1",
                "local_path": str(package),
                "remote_path": "/srv/app.tar.gz",
            },
            small,
        )


def test_local_tools_registered() -> None:
    from ops_agent.tools import build_registry

    registry = build_registry(repo=FakeRepo())
    assert {
        "local_list",
        "local_read",
        "local_write",
        "upload_to_server",
    } <= set(registry)


def test_session_grant_adds_extra_root(tmp_path: Path) -> None:
    from ops_agent.local_grants import clear_run, extra_roots, grant_directory

    root = tmp_path / "root"
    outside = tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    settings = _settings(root)
    run_id = "run-grant"
    clear_run(run_id)
    try:
        with pytest.raises(LocalAccessError, match="不在已授权"):
            LocalAccess(settings, extra_roots=extra_roots(run_id)).resolve(
                str(outside / "a.txt"), "write"
            )

        granted = grant_directory(run_id, outside, "write")
        assert granted == outside.resolve()
        decision = LocalAccess(
            settings, extra_roots=extra_roots(run_id)
        ).resolve(str(outside / "a.txt"), "write")
        assert decision.root == outside.resolve()
    finally:
        clear_run(run_id)


def test_approval_can_grant_directory_for_run(tmp_path: Path) -> None:
    from fastapi.testclient import TestClient

    from ops_agent.api import create_app
    from ops_agent.local_grants import clear_run, extra_roots

    repo = FakeRepo()
    client = TestClient(create_app(repo=repo))
    session = repo.create_session("上传构建包")
    run = repo.create_run(session.id, "上传构建包")
    repo.update_run_status(run.id, "waiting_approval")
    target = tmp_path / "outside" / "app.tar.gz"
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="call-local",
        tool_name="upload_to_server",
        arguments={
            "host": "web-1",
            "local_path": str(target),
            "remote_path": "/srv/app.tar.gz",
        },
        summary="上传构建包",
    )
    try:
        response = client.post(
            f"/api/approvals/{approval.id}/decision",
            json={"decision": "approved"},
        )
        assert response.status_code == 200, response.text
        granted = response.json()["granted_directories"]
        assert granted == [str((tmp_path / "outside").resolve())]
        roots = extra_roots(run.id)
        assert any(item["path"] == granted[0] and item["upload"] for item in roots)
    finally:
        clear_run(run.id)


def test_upload_emits_progress_events(tmp_path: Path, monkeypatch) -> None:
    from core.tool_stream import tool_output_scope

    root = tmp_path / "root"
    root.mkdir()
    package = root / "app.tar.gz"
    package.write_bytes(b"x" * (5 * 1024 * 1024))
    settings = dataclasses.replace(
        _settings(root), local_upload_max_bytes=10 * 1024 * 1024
    )
    repo = FakeRepo()
    fake = FakeSFTP()
    monkeypatch.setattr(
        local_tools,
        "open_sftp_chain",
        lambda target, timeout=15: (fake, []),
    )
    tool = build_local_tools(repo)[UPLOAD_TO_SERVER_TOOL]

    with tool_output_scope(repo, "run-upload", "call-upload"):
        tool.runner(
            {
                "host": "web-1",
                "local_path": str(package),
                "remote_path": "/srv/app.tar.gz",
            },
            settings,
        )

    events = [
        item
        for item in repo.events["run-upload"]
        if item.kind == "tool_progress"
    ]
    assert events
    assert all(item.payload["id"] == "call-upload" for item in events)
    assert events[0].payload["percent"] == 0
    assert events[-1].payload["phase"] == "done"
    assert events[-1].payload["percent"] == 100
    assert any(item.payload["phase"] == "verifying" for item in events)


def test_upload_tool_routes_agent_owned_hosts(tmp_path: Path, monkeypatch) -> None:
    from ops_agent.ops import agent_transport

    root = tmp_path / "root"
    root.mkdir()
    package = root / "app.tar.gz"
    package.write_bytes(b"agent-package")
    settings = _settings(root)
    repo = FakeRepo()
    calls: dict[str, object] = {}
    monkeypatch.setattr(agent_transport, "agent_owns_alias", lambda host: True)

    def fake_upload(host, local_path, remote_path, temp_path, **kwargs):
        calls.update(
            host=host,
            local_path=str(local_path),
            remote_path=remote_path,
            temp_path=temp_path,
            **kwargs,
        )
        return True

    monkeypatch.setattr(agent_transport, "try_upload_to_agent", fake_upload)
    monkeypatch.setattr(
        local_tools,
        "open_sftp_chain",
        lambda *args, **kwargs: (_ for _ in ()).throw(
            AssertionError("Agent 主机不应走 SFTP")
        ),
    )
    tool = build_local_tools(repo)[UPLOAD_TO_SERVER_TOOL]

    output = tool.runner(
        {
            "host": "web-1",
            "local_path": str(package),
            "remote_path": "/srv/app.tar.gz",
        },
        settings,
    )

    assert "Agent 通道" in output
    assert calls["host"] == "web-1"
    assert calls["remote_path"] == "/srv/app.tar.gz"
    assert calls["total_bytes"] == len(b"agent-package")
    assert calls["resume"] is False
    assert repo.upload_jobs == {}


def test_upload_tool_agent_failure_marks_job_failed(tmp_path: Path, monkeypatch) -> None:
    from ops_agent.ops import agent_transport

    root = tmp_path / "root"
    root.mkdir()
    package = root / "app.tar.gz"
    package.write_bytes(b"agent-package")
    settings = _settings(root)
    repo = FakeRepo()
    monkeypatch.setattr(agent_transport, "agent_owns_alias", lambda host: True)

    def failing(host, local_path, remote_path, temp_path, **kwargs):
        raise RuntimeError("agent offline")

    monkeypatch.setattr(agent_transport, "try_upload_to_agent", failing)
    tool = build_local_tools(repo)[UPLOAD_TO_SERVER_TOOL]

    with pytest.raises(LocalAccessError, match="上传失败"):
        tool.runner(
            {
                "host": "web-1",
                "local_path": str(package),
                "remote_path": "/srv/app.tar.gz",
            },
            settings,
        )
    assert len(repo.upload_jobs) == 1
    assert next(iter(repo.upload_jobs.values())).status == "failed"


def test_outside_root_read_requires_approval(tmp_path: Path) -> None:
    from core.policy.gate import evaluate_tool_call

    root = tmp_path / "root"
    outside = tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    target = outside / "notes.txt"
    target.write_text("hello")
    inside = root / "inside.txt"
    inside.write_text("ok")
    settings = _settings(root)
    tools = build_local_tools(FakeRepo())

    decision = evaluate_tool_call(
        tools[LOCAL_READ_TOOL],
        {"path": str(target)},
        permission_mode="full",
        settings=settings,
    )
    assert decision.effect == "ask"
    assert decision.code == "local_scope_required"

    allowed = evaluate_tool_call(
        tools[LOCAL_READ_TOOL],
        {"path": str(inside)},
        permission_mode="full",
        settings=settings,
    )
    assert allowed.effect == "allow"

    unattended = evaluate_tool_call(
        tools[LOCAL_READ_TOOL],
        {"path": str(target)},
        permission_mode="full",
        settings=settings,
        unattended=True,
    )
    assert unattended.effect == "deny"


def test_approval_auto_grants_read_directory_for_run(tmp_path: Path) -> None:
    from fastapi.testclient import TestClient

    from ops_agent.api import create_app
    from ops_agent.local_grants import clear_run, extra_roots

    repo = FakeRepo()
    client = TestClient(create_app(repo=repo))
    session = repo.create_session("读取外部日志")
    run = repo.create_run(session.id, "读取外部日志")
    repo.update_run_status(run.id, "waiting_approval")
    target = tmp_path / "outside" / "app.log"
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="call-read",
        tool_name="local_read",
        arguments={"path": str(target)},
        summary="访问未授权目录",
    )
    try:
        response = client.post(
            f"/api/approvals/{approval.id}/decision",
            json={"decision": "approved"},
        )
        assert response.status_code == 200, response.text
        granted = response.json()["granted_directories"]
        assert granted == [str((tmp_path / "outside").resolve())]
        roots = extra_roots(run.id)
        assert any(item["path"] == granted[0] and item["read"] for item in roots)
    finally:
        clear_run(run.id)


def test_session_grant_merges_with_readonly_root(tmp_path: Path) -> None:
    from ops_agent.local_grants import clear_run, extra_roots, grant_directory

    root = tmp_path / "root"
    root.mkdir()
    (root / "a.txt").write_text("x")
    settings = _settings(
        root,
        local_roots=({"path": str(root), "read": True, "write": False, "upload": False},),
    )
    run_id = "run-readonly-merge"
    clear_run(run_id)
    try:
        with pytest.raises(LocalAccessError, match="未授权 write"):
            LocalAccess(settings, extra_roots=extra_roots(run_id)).resolve(
                str(root / "a.txt"), "write"
            )
        grant_directory(run_id, root, "write")
        decision = LocalAccess(settings, extra_roots=extra_roots(run_id)).resolve(
            str(root / "a.txt"), "write"
        )
        assert decision.root == root.resolve()
        assert decision.capability == "write"
    finally:
        clear_run(run_id)


def test_readonly_root_missing_capability_asks() -> None:
    from core.policy.gate import evaluate_tool_call

    settings = _settings(
        Path("/tmp"),
        local_roots=(
            {"path": "/tmp", "read": True, "write": False, "upload": False},
        ),
    )
    tools = build_local_tools(FakeRepo())
    decision = evaluate_tool_call(
        tools[LOCAL_WRITE_TOOL],
        {"path": "/tmp/demo.txt", "content": "x"},
        permission_mode="full",
        settings=settings,
    )
    assert decision.effect == "ask"
    assert decision.code in {"local_capability_required", "local_scope_required"}


def test_approval_always_allow_persists_directory(tmp_path: Path) -> None:
    from fastapi.testclient import TestClient

    from ops_agent.api import create_app
    from ops_agent.local_grants import clear_run

    repo = FakeRepo()
    client = TestClient(create_app(repo=repo))
    outside = tmp_path / "outside"
    outside.mkdir()
    session = repo.create_session("读取外部日志")
    run = repo.create_run(session.id, "读取外部日志")
    repo.update_run_status(run.id, "waiting_approval")
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="call-always",
        tool_name="local_write",
        arguments={"path": str(outside / "app.log"), "content": "x"},
        summary="写入未授权目录",
    )
    try:
        response = client.post(
            f"/api/approvals/{approval.id}/decision",
            json={"decision": "approved", "always_allow": True},
        )
        assert response.status_code == 200, response.text
        payload = response.json()
        assert payload["always_allowed"] == str(outside.resolve())
        assert payload["always_allow_error"] is None
        settings = client.get("/api/settings/local").json()
        root = next(
            item for item in settings["roots"] if item["path"] == str(outside.resolve())
        )
        assert root["read"] is True
        assert root["write"] is True
    finally:
        clear_run(run.id)


def test_workspace_folder_is_implicitly_rw(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "a.txt").write_text("x")
    settings = dataclasses.replace(
        _settings(tmp_path / "root"),
        local_roots=(),
        local_workspace_roots=(
            {"path": str(workspace), "read": True, "write": True, "upload": False},
        ),
    )
    decision = LocalAccess(settings).resolve(str(workspace / "a.txt"), "write")
    assert decision.root == workspace.resolve()


def test_explicit_readonly_root_wins_over_workspace_implicit(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "a.txt").write_text("x")
    settings = dataclasses.replace(
        _settings(
            tmp_path / "root",
            local_roots=(
                {"path": str(workspace), "read": True, "write": False, "upload": False},
            ),
        ),
        local_workspace_roots=(
            {"path": str(workspace), "read": True, "write": True, "upload": False},
        ),
    )
    with pytest.raises(LocalAccessError, match="未授权 write"):
        LocalAccess(settings).resolve(str(workspace / "a.txt"), "write")


def test_workspace_implicit_does_not_override_nested_explicit_root(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    nested = workspace / "secret"
    nested.mkdir(parents=True)
    settings = dataclasses.replace(
        _settings(
            tmp_path / "root",
            local_roots=(
                {"path": str(nested), "read": True, "write": False, "upload": False},
            ),
        ),
        local_workspace_roots=(
            {"path": str(workspace), "read": True, "write": True, "upload": False},
        ),
    )
    with pytest.raises(LocalAccessError, match="未授权 write"):
        LocalAccess(settings).resolve(str(nested / "a.txt"), "write")
