"""真实 SFTP 协议联调：进程内 SSH/SFTP 服务器，不依赖系统 sshd。"""

from __future__ import annotations

import dataclasses
import os
import socket
import threading
import time
from pathlib import Path

import paramiko
import pytest

from fakes import FakeRepo
from ops_agent import local_tools
from ops_agent.config import ServerTarget, Settings
from ops_agent.local_tools import UPLOAD_TO_SERVER_TOOL, build_local_tools


_TEST_HOST_KEY = paramiko.RSAKey.generate(1024)


class _Server(paramiko.ServerInterface):
    def check_auth_password(self, username, password):
        if username == "tester" and password == "test-secret":
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def get_allowed_auths(self, username):
        return "password"

    def check_channel_request(self, kind, chanid):
        if kind == "session":
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED


class _Handle(paramiko.SFTPHandle):
    def __init__(self, flags, handle):
        super().__init__(flags)
        self.handle = handle

    def close(self):
        self.handle.close()
        return paramiko.SFTP_OK

    def read(self, offset, length):
        self.handle.seek(offset)
        return self.handle.read(length)

    def write(self, offset, data):
        self.handle.seek(offset)
        self.handle.write(data)
        return paramiko.SFTP_OK

    def stat(self):
        return paramiko.SFTPAttributes.from_stat(
            os.fstat(self.handle.fileno())
        )


class _SFTPHandler(paramiko.SFTPServerInterface):
    ROOT = ""

    def _path(self, path: str) -> Path:
        return Path(self.ROOT + self.canonicalize(path))

    def list_folder(self, path):
        target = self._path(path)
        items = []
        for child in target.iterdir():
            attributes = paramiko.SFTPAttributes.from_stat(child.stat())
            attributes.filename = child.name
            items.append(attributes)
        return items

    def stat(self, path):
        return paramiko.SFTPAttributes.from_stat(self._path(path).stat())

    def lstat(self, path):
        return paramiko.SFTPAttributes.from_stat(self._path(path).lstat())

    def open(self, path, flags, attr):
        target = self._path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        if flags & os.O_WRONLY:
            mode = "ab" if flags & os.O_APPEND else "wb"
        elif flags & os.O_RDWR:
            mode = "r+b"
        else:
            mode = "rb"
        try:
            handle = open(target, mode)
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)
        return _Handle(flags, handle)

    def remove(self, path):
        try:
            self._path(path).unlink()
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)
        return paramiko.SFTP_OK

    def rename(self, oldpath, newpath):
        try:
            os.replace(self._path(oldpath), self._path(newpath))
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)
        return paramiko.SFTP_OK

    def mkdir(self, path, attr):
        try:
            self._path(path).mkdir()
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)
        return paramiko.SFTP_OK

    def rmdir(self, path):
        try:
            self._path(path).rmdir()
        except OSError as exc:
            return paramiko.SFTPServer.convert_errno(exc.errno)
        return paramiko.SFTP_OK

    def chattr(self, path, attr):
        return paramiko.SFTP_OK


class InProcessSFTPServer:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.root.mkdir(parents=True, exist_ok=True)
        self.host_key = _TEST_HOST_KEY
        self.socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.socket.bind(("127.0.0.1", 0))
        self.socket.listen(1)
        self.port = self.socket.getsockname()[1]
        self.transport: paramiko.Transport | None = None
        self.ready = threading.Event()
        self.thread = threading.Thread(target=self._serve, daemon=True)

    def start(self) -> "InProcessSFTPServer":
        self.thread.start()
        self.ready.wait(timeout=5)
        return self

    def _serve(self) -> None:
        handler = type("Handler", (_SFTPHandler,), {"ROOT": str(self.root)})
        try:
            client, _ = self.socket.accept()
        except OSError:
            return
        try:
            transport = paramiko.Transport(client)
            self.transport = transport
            transport.add_server_key(self.host_key)
            transport.set_subsystem_handler("sftp", paramiko.SFTPServer, handler)
            transport.start_server(server=_Server())
            self.ready.set()
            while transport.is_active():
                time.sleep(0.05)
        finally:
            self.ready.set()
            try:
                self.socket.close()
            except OSError:
                pass

    def stop(self) -> None:
        if self.transport is not None:
            self.transport.close()
        try:
            self.socket.close()
        except OSError:
            pass
        self.thread.join(timeout=3)


class _BastionServer(paramiko.ServerInterface):
    def __init__(
        self,
        target_port: int,
        *,
        password: str = "test-secret",
        otp_secret: str | None = None,
        otp_mode: str | None = None,
    ) -> None:
        self.target_port = int(target_port)
        self.password = password
        self.otp_secret = otp_secret
        self.otp_mode = otp_mode
        self.destinations: dict[int, tuple[str, int]] = {}

    def _valid_code(self, code: str) -> bool:
        if not self.otp_secret:
            return False
        from datetime import datetime, timedelta, timezone

        from ops_agent.otp import OtpError, totp_code

        now = datetime.now(timezone.utc)
        for delta in (-30, 0, 30):
            try:
                expected, _ = totp_code(
                    self.otp_secret, at=now + timedelta(seconds=delta)
                )
            except OtpError:
                return False
            if code == expected:
                return True
        return False

    def check_auth_password(self, username, password):
        if username != "tester":
            return paramiko.AUTH_FAILED
        if self.otp_secret and self.otp_mode == "interactive":
            return paramiko.AUTH_FAILED
        if self.otp_secret and self.otp_mode == "append_password":
            prefix = self.password
            if password.startswith(prefix) and self._valid_code(
                password[len(prefix) :]
            ):
                return paramiko.AUTH_SUCCESSFUL
            return paramiko.AUTH_FAILED
        return (
            paramiko.AUTH_SUCCESSFUL
            if password == self.password
            else paramiko.AUTH_FAILED
        )

    def get_allowed_auths(self, username):
        if self.otp_secret and self.otp_mode == "interactive":
            return "keyboard-interactive,password"
        return "password"

    def check_auth_interactive(self, username, submethods):
        if not self.otp_secret or self.otp_mode != "interactive":
            return paramiko.AUTH_FAILED
        query = paramiko.InteractiveQuery("", "")
        query.add_prompt("Password: ", False)
        query.add_prompt("OTP: ", False)
        return query

    def check_auth_interactive_response(self, responses):
        if (
            len(responses) >= 2
            and responses[0] == self.password
            and self._valid_code(responses[1])
        ):
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def check_channel_request(self, kind, chanid):
        if kind == "session":
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_direct_tcpip_request(self, chanid, origin, destination):
        host, port = destination
        if int(port) == self.target_port and host in {"127.0.0.1", "localhost"}:
            self.destinations[int(chanid)] = (host, int(port))
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED


class InProcessBastion:
    def __init__(self, target_port: int, **auth) -> None:
        self.server = _BastionServer(target_port, **auth)
        self.socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.socket.bind(("127.0.0.1", 0))
        self.socket.listen(1)
        self.port = self.socket.getsockname()[1]
        self.transport: paramiko.Transport | None = None
        self.ready = threading.Event()
        self.thread = threading.Thread(target=self._serve, daemon=True)

    def start(self) -> "InProcessBastion":
        self.thread.start()
        self.ready.wait(timeout=5)
        return self

    def _serve(self) -> None:
        try:
            client, _ = self.socket.accept()
        except OSError:
            return
        try:
            transport = paramiko.Transport(client)
            self.transport = transport
            transport.add_server_key(_TEST_HOST_KEY)
            transport.start_server(server=self.server)
            self.ready.set()
            while transport.is_active():
                try:
                    channel = transport.accept(0.2)
                except OSError:
                    break
                if channel is None:
                    continue
                destination = self.server.destinations.get(channel.get_id())
                if destination is None:
                    channel.close()
                    continue
                threading.Thread(
                    target=self._forward,
                    args=(channel, destination),
                    daemon=True,
                ).start()
        finally:
            self.ready.set()
            try:
                self.socket.close()
            except OSError:
                pass

    @staticmethod
    def _forward(channel, destination) -> None:
        import select

        try:
            upstream = socket.create_connection(destination, timeout=5)
        except OSError:
            channel.close()
            return
        try:
            while True:
                readable, _, _ = select.select(
                    [channel, upstream], [], [], 0.5
                )
                if channel in readable:
                    data = channel.recv(65536)
                    if not data:
                        break
                    upstream.sendall(data)
                if upstream in readable:
                    data = upstream.recv(65536)
                    if not data:
                        break
                    channel.sendall(data)
        except OSError:
            pass
        finally:
            try:
                channel.close()
            except Exception:
                pass
            try:
                upstream.close()
            except OSError:
                pass

    def stop(self) -> None:
        if self.transport is not None:
            self.transport.close()
        try:
            self.socket.close()
        except OSError:
            pass
        self.thread.join(timeout=3)


@pytest.fixture()
def sftp_server(tmp_path: Path):
    server = InProcessSFTPServer(tmp_path / "remote").start()
    yield server
    server.stop()


def _settings(root: Path, target: ServerTarget) -> Settings:
    return dataclasses.replace(
        Settings.from_env({}),
        local_enabled=True,
        local_mode="ask",
        local_roots=(
            {"path": str(root), "read": True, "write": True, "upload": True},
        ),
        local_sensitive_paths=(),
        local_upload_max_bytes=10 * 1024 * 1024,
        target_hosts=(target.alias,),
        server_targets=(target,),
        command_allowed_roots=("/upload",),
    )


def test_upload_cleanup_removes_remote_temp_file(
    tmp_path: Path, sftp_server, monkeypatch
) -> None:
    from datetime import datetime, timedelta, timezone

    from ops_agent.ops.upload_cleanup import cleanup_stale_upload_jobs

    target = ServerTarget(
        alias="local-sftp",
        address="127.0.0.1",
        ssh_port=sftp_server.port,
        ssh_user="tester",
        auth_method="password",
        password="test-secret",
    )
    monkeypatch.setattr(
        "ops_agent.ssh_chain._known_hosts", lambda: paramiko.HostKeys()
    )
    monkeypatch.setattr(
        "ops_agent.ssh_chain._remember_host_key", lambda node, key: None
    )
    upload_dir = sftp_server.root / "upload"
    upload_dir.mkdir(parents=True)
    temporary = upload_dir / "app.tar.gz.upload-real1234"
    temporary.write_bytes(b"partial")

    repo = FakeRepo()
    repo.upsert_upload_job(
        id="job-real",
        host=target.alias,
        local_path="/tmp/app.tar.gz",
        remote_path="/upload/app.tar.gz",
        temp_path=f"/upload/{temporary.name}",
        total_bytes=100,
        mtime_ns=0,
        sha256="x" * 64,
        offset_bytes=7,
        status="failed",
        error="boom",
    )
    repo.upload_jobs["job-real"].updated_at = datetime.now(
        timezone.utc
    ) - timedelta(days=8)

    stats = cleanup_stale_upload_jobs(repo, _settings(tmp_path / "local", target))

    assert stats == {"scanned": 1, "removed": 1, "kept": 0}
    assert not temporary.exists()
    assert "job-real" not in repo.upload_jobs


def test_upload_to_real_sftp_server(tmp_path: Path, sftp_server, monkeypatch) -> None:
    root = tmp_path / "local"
    root.mkdir()
    package = root / "app.tar.gz"
    package.write_bytes(b"real-sftp-payload" * 1024)

    target = ServerTarget(
        alias="local-sftp",
        address="127.0.0.1",
        ssh_port=sftp_server.port,
        ssh_user="tester",
        auth_method="password",
        password="test-secret",
    )

    # 测试服务器的主机指纹只存在于内存，避免写入真实 known_hosts
    monkeypatch.setattr(
        "ops_agent.ssh_chain._known_hosts", lambda: paramiko.HostKeys()
    )
    monkeypatch.setattr(
        "ops_agent.ssh_chain._remember_host_key", lambda node, key: None
    )

    from core.tool_stream import tool_output_scope

    repo = FakeRepo()
    tool = build_local_tools(repo)[UPLOAD_TO_SERVER_TOOL]
    with tool_output_scope(repo, "run-sftp", "call-sftp"):
        output = tool.runner(
            {
                "host": "local-sftp",
                "local_path": str(package),
                "remote_path": "/upload/app.tar.gz",
            },
            _settings(root, target),
        )

    remote = sftp_server.root / "upload" / "app.tar.gz"
    assert remote.read_bytes() == package.read_bytes()
    assert "sha256：" in output
    assert not list((sftp_server.root / "upload").glob("*.upload-*"))
    assert any(item.category == "local_access" for item in repo.audit_logs)
    progress = [
        item for item in repo.events["run-sftp"] if item.kind == "tool_progress"
    ]
    assert progress
    assert progress[-1].payload["phase"] == "done"
    assert progress[-1].payload["percent"] == 100


def test_upload_rejects_remote_path_outside_roots(
    tmp_path: Path, sftp_server, monkeypatch
) -> None:
    root = tmp_path / "local"
    root.mkdir()
    package = root / "app.bin"
    package.write_bytes(b"x")
    target = ServerTarget(
        alias="local-sftp",
        address="127.0.0.1",
        ssh_port=sftp_server.port,
        ssh_user="tester",
        auth_method="password",
        password="test-secret",
    )
    monkeypatch.setattr(
        "ops_agent.ssh_chain._known_hosts", lambda: paramiko.HostKeys()
    )
    tool = build_local_tools(FakeRepo())[UPLOAD_TO_SERVER_TOOL]

    with pytest.raises(local_tools.LocalAccessError, match="允许写入"):
        tool.runner(
            {
                "host": "local-sftp",
                "local_path": str(package),
                "remote_path": "/etc/app.bin",
            },
            _settings(root, target),
        )
    assert not (sftp_server.root / "etc").exists()


def test_upload_resumes_from_remote_partial(
    tmp_path: Path, sftp_server, monkeypatch
) -> None:
    import hashlib

    from core.tool_stream import tool_output_scope
    from ops_agent.local_tools import upload_job_id

    root = tmp_path / "local"
    root.mkdir()
    package = root / "app.tar.gz"
    payload = b"resume-payload-" * 300000
    package.write_bytes(payload)
    stat = package.stat()
    digest = hashlib.sha256(payload).hexdigest()

    target = ServerTarget(
        alias="local-sftp",
        address="127.0.0.1",
        ssh_port=sftp_server.port,
        ssh_user="tester",
        auth_method="password",
        password="test-secret",
    )
    monkeypatch.setattr(
        "ops_agent.ssh_chain._known_hosts", lambda: paramiko.HostKeys()
    )
    monkeypatch.setattr(
        "ops_agent.ssh_chain._remember_host_key", lambda node, key: None
    )

    remote_path = "/upload/app.tar.gz"
    job_id = upload_job_id("local-sftp", package, remote_path)
    temp_name = f"app.tar.gz.upload-{job_id[:8]}"
    upload_dir = sftp_server.root / "upload"
    upload_dir.mkdir(parents=True)
    offset = 1024 * 1024
    (upload_dir / temp_name).write_bytes(payload[:offset])

    repo = FakeRepo()
    repo.upsert_upload_job(
        id=job_id,
        host="local-sftp",
        local_path=str(package),
        remote_path=remote_path,
        temp_path=f"/upload/{temp_name}",
        total_bytes=len(payload),
        mtime_ns=int(stat.st_mtime_ns),
        sha256=digest,
        offset_bytes=offset,
        status="failed",
        error="connection reset",
    )

    tool = build_local_tools(repo)[UPLOAD_TO_SERVER_TOOL]
    with tool_output_scope(repo, "run-resume", "call-resume"):
        output = tool.runner(
            {
                "host": "local-sftp",
                "local_path": str(package),
                "remote_path": remote_path,
            },
            _settings(root, target),
        )

    assert "从" in output and "续传" in output
    assert (upload_dir / "app.tar.gz").read_bytes() == payload
    assert not (upload_dir / temp_name).exists()
    assert job_id not in repo.upload_jobs
    progress = [
        item
        for item in repo.events["run-resume"]
        if item.kind == "tool_progress"
    ]
    assert progress[0].payload["resumed_from"] == offset
    assert progress[-1].payload["phase"] == "done"
    cached = repo.app_state.get("upload_capabilities", {})
    assert "local-sftp" in cached
    assert cached["local-sftp"]["random_write"] is True


def test_changed_local_file_restarts_upload(
    tmp_path: Path, sftp_server, monkeypatch
) -> None:
    from ops_agent.local_tools import upload_job_id

    root = tmp_path / "local"
    root.mkdir()
    package = root / "app.bin"
    package.write_bytes(b"new-content")
    stat = package.stat()
    target = ServerTarget(
        alias="local-sftp",
        address="127.0.0.1",
        ssh_port=sftp_server.port,
        ssh_user="tester",
        auth_method="password",
        password="test-secret",
    )
    monkeypatch.setattr(
        "ops_agent.ssh_chain._known_hosts", lambda: paramiko.HostKeys()
    )
    monkeypatch.setattr(
        "ops_agent.ssh_chain._remember_host_key", lambda node, key: None
    )
    remote_path = "/upload/app.bin"
    job_id = upload_job_id("local-sftp", package, remote_path)
    upload_dir = sftp_server.root / "upload"
    upload_dir.mkdir(parents=True)
    temp_name = f"app.bin.upload-{job_id[:8]}"
    (upload_dir / temp_name).write_bytes(b"old-partial")
    repo = FakeRepo()
    repo.upsert_upload_job(
        id=job_id,
        host="local-sftp",
        local_path=str(package),
        remote_path=remote_path,
        temp_path=f"/upload/{temp_name}",
        total_bytes=len(b"old-content"),
        mtime_ns=int(stat.st_mtime_ns) - 1,
        sha256="old-sha",
        offset_bytes=5,
        status="failed",
        error="stale",
    )

    tool = build_local_tools(repo)[UPLOAD_TO_SERVER_TOOL]
    output = tool.runner(
        {
            "host": "local-sftp",
            "local_path": str(package),
            "remote_path": remote_path,
        },
        _settings(root, target),
    )
    assert "全新上传" in output
    assert (upload_dir / "app.bin").read_bytes() == b"new-content"
    assert not (upload_dir / temp_name).exists()


def test_upload_resumes_through_bastion(
    tmp_path: Path, sftp_server, monkeypatch
) -> None:
    import hashlib

    from core.tool_stream import tool_output_scope
    from ops_agent.local_tools import upload_job_id

    bastion = InProcessBastion(sftp_server.port).start()
    try:
        root = tmp_path / "local"
        root.mkdir()
        package = root / "pkg.tar.gz"
        payload = b"bastion-resume-" * 250000
        package.write_bytes(payload)
        stat = package.stat()
        digest = hashlib.sha256(payload).hexdigest()

        jump = ServerTarget(
            alias="bastion",
            address="127.0.0.1",
            ssh_port=bastion.port,
            ssh_user="tester",
            auth_method="password",
            password="test-secret",
        )
        target = ServerTarget(
            alias="jump-target",
            address="127.0.0.1",
            ssh_port=sftp_server.port,
            ssh_user="tester",
            auth_method="password",
            password="test-secret",
            jump_chain=(jump,),
        )
        monkeypatch.setattr(
            "ops_agent.ssh_chain._known_hosts", lambda: paramiko.HostKeys()
        )
        monkeypatch.setattr(
            "ops_agent.ssh_chain._remember_host_key", lambda node, key: None
        )

        remote_path = "/upload/pkg.tar.gz"
        job_id = upload_job_id("jump-target", package, remote_path)
        temp_name = f"pkg.tar.gz.upload-{job_id[:8]}"
        upload_dir = sftp_server.root / "upload"
        upload_dir.mkdir(parents=True)
        offset = 1024 * 1024
        (upload_dir / temp_name).write_bytes(payload[:offset])

        repo = FakeRepo()
        repo.upsert_upload_job(
            id=job_id,
            host="jump-target",
            local_path=str(package),
            remote_path=remote_path,
            temp_path=f"/upload/{temp_name}",
            total_bytes=len(payload),
            mtime_ns=int(stat.st_mtime_ns),
            sha256=digest,
            offset_bytes=offset,
            status="failed",
            error="bastion reset",
        )
        tool = build_local_tools(repo)[UPLOAD_TO_SERVER_TOOL]
        with tool_output_scope(repo, "run-bastion", "call-bastion"):
            output = tool.runner(
                {
                    "host": "jump-target",
                    "local_path": str(package),
                    "remote_path": remote_path,
                },
                _settings(root, target),
            )
        assert "续传" in output
        assert (upload_dir / "pkg.tar.gz").read_bytes() == payload
        assert job_id not in repo.upload_jobs
        progress = [
            item
            for item in repo.events["run-bastion"]
            if item.kind == "tool_progress"
        ]
        assert progress[0].payload["resumed_from"] == offset
        assert progress[-1].payload["phase"] == "done"
    finally:
        bastion.stop()


def test_upload_resumes_through_two_bastions_with_otp(
    tmp_path: Path, sftp_server, monkeypatch
) -> None:
    import hashlib

    from core.tool_stream import tool_output_scope
    from ops_agent.local_tools import upload_job_id

    otp_secret = "JBSWY3DPEHPK3PXP"
    bastion2 = InProcessBastion(
        sftp_server.port,
        otp_secret=otp_secret,
        otp_mode="append_password",
    ).start()
    bastion1 = InProcessBastion(
        bastion2.port,
        otp_secret=otp_secret,
        otp_mode="interactive",
    ).start()
    try:
        root = tmp_path / "local"
        root.mkdir()
        package = root / "multi.tar.gz"
        payload = b"multi-hop-otp-" * 240000
        package.write_bytes(payload)
        stat = package.stat()
        digest = hashlib.sha256(payload).hexdigest()

        jump1 = ServerTarget(
            alias="jump1",
            address="127.0.0.1",
            ssh_port=bastion1.port,
            ssh_user="tester",
            auth_method="password",
            password="test-secret",
            otp_secret=otp_secret,
            otp_mode="interactive",
        )
        jump2 = ServerTarget(
            alias="jump2",
            address="127.0.0.1",
            ssh_port=bastion2.port,
            ssh_user="tester",
            auth_method="password",
            password="test-secret",
            otp_secret=otp_secret,
            otp_mode="append_password",
        )
        target = ServerTarget(
            alias="multi-hop",
            address="127.0.0.1",
            ssh_port=sftp_server.port,
            ssh_user="tester",
            auth_method="password",
            password="test-secret",
            jump_chain=(jump1, jump2),
        )
        monkeypatch.setattr(
            "ops_agent.ssh_chain._known_hosts", lambda: paramiko.HostKeys()
        )
        monkeypatch.setattr(
            "ops_agent.ssh_chain._remember_host_key", lambda node, key: None
        )

        remote_path = "/upload/multi.tar.gz"
        job_id = upload_job_id("multi-hop", package, remote_path)
        temp_name = f"multi.tar.gz.upload-{job_id[:8]}"
        upload_dir = sftp_server.root / "upload"
        upload_dir.mkdir(parents=True)
        offset = 1024 * 1024
        (upload_dir / temp_name).write_bytes(payload[:offset])
        repo = FakeRepo()
        repo.upsert_upload_job(
            id=job_id,
            host="multi-hop",
            local_path=str(package),
            remote_path=remote_path,
            temp_path=f"/upload/{temp_name}",
            total_bytes=len(payload),
            mtime_ns=int(stat.st_mtime_ns),
            sha256=digest,
            offset_bytes=offset,
            status="failed",
            error="two-hop reset",
        )
        tool = build_local_tools(repo)[UPLOAD_TO_SERVER_TOOL]
        with tool_output_scope(repo, "run-multi", "call-multi"):
            output = tool.runner(
                {
                    "host": "multi-hop",
                    "local_path": str(package),
                    "remote_path": remote_path,
                },
                _settings(root, target),
            )
        assert "续传" in output
        assert (upload_dir / "multi.tar.gz").read_bytes() == payload
        assert job_id not in repo.upload_jobs
        progress = [
            item
            for item in repo.events["run-multi"]
            if item.kind == "tool_progress"
        ]
        assert progress[0].payload["resumed_from"] == offset
        assert progress[-1].payload["phase"] == "done"
    finally:
        bastion1.stop()
        bastion2.stop()
