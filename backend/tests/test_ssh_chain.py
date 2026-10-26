import socket
import threading
import time
from pathlib import Path

import paramiko
import pytest
from fakes import FakeRepo

from ops_agent.config import ServerTarget
from ops_agent.otp import totp_code
from core.secret_store import SecretBox
from ops_agent.settings_service import SettingsError, SettingsService
from ops_agent.ssh_chain import (
    SshChainError,
    _interactive_answers,
    resolve_chain,
    run_remote_chain,
)

SECRET = "JBSWY3DPEHPK3PXP"

pytestmark = pytest.mark.filterwarnings(
    "ignore::pytest.PytestUnhandledThreadExceptionWarning"
)


def node(
    alias: str,
    *,
    jump_chain: tuple[ServerTarget, ...] = (),
    otp_secret: str | None = None,
    otp_mode: str = "interactive",
):
    return ServerTarget(
        alias=alias,
        address="127.0.0.1",
        ssh_user="ops",
        auth_method="password",
        password="secret-password",
        otp_secret=otp_secret,
        otp_mode=otp_mode,
        jump_chain=jump_chain,
    )


def test_resolve_chain_orders_hops() -> None:
    entry = node("entry")
    middle = node("middle")
    target = node("target", jump_chain=(entry, middle))
    assert [item.alias for item in resolve_chain(target)] == [
        "entry",
        "middle",
        "target",
    ]


def test_resolve_chain_rejects_duplicate_hops() -> None:
    repeated = node("repeated")
    target = node("target", jump_chain=(repeated, repeated))
    with pytest.raises(SshChainError, match="环路"):
        resolve_chain(target)


def test_interactive_answers_supports_password_then_otp() -> None:
    target = node("target", otp_secret=SECRET)
    answers = _interactive_answers(
        target,
        [("Password:", False), ("Verification code:", False)],
    )
    assert answers[0] == "secret-password"
    expected, _ = totp_code(SECRET)
    assert answers[1] == expected


def test_interactive_answers_supports_appended_password_otp() -> None:
    target = node("target", otp_secret=SECRET, otp_mode="append_password")
    answers = _interactive_answers(target, [("Password + OTP:", False)])
    assert answers[0].startswith("secret-password")
    assert answers[0] != "secret-password"


class OtpTargetServer(paramiko.ServerInterface):
    def __init__(self, password: str, secret: str) -> None:
        self.password = password
        self.secret = secret
        self.step = 0
        self.command: str | None = None
        self.exec_event = threading.Event()

    def check_auth_interactive(self, _username: str, _submethods: str):
        self.step = 0
        return paramiko.InteractiveQuery("OTP", "", ("Password:", False))

    def check_auth_interactive_response(self, responses):
        if self.step == 0:
            if not responses or responses[0] != self.password:
                return paramiko.AUTH_FAILED
            self.step = 1
            return paramiko.InteractiveQuery(
                "OTP", "", ("Verification code:", False)
            )
        if self.step == 1:
            expected, _ = totp_code(SECRET)
            return (
                paramiko.AUTH_SUCCESSFUL
                if responses and responses[0] == expected
                else paramiko.AUTH_FAILED
            )
        return paramiko.AUTH_FAILED

    def get_allowed_auths(self, _username: str) -> str:
        return "keyboard-interactive"

    def check_channel_request(self, _kind: str, _chanid: int) -> int:
        return paramiko.OPEN_SUCCEEDED

    def check_channel_exec_request(self, channel, command) -> bool:
        self.command = command.decode("utf-8", "replace")
        self.exec_event.set()
        return True


class JumpServer(paramiko.ServerInterface):
    def __init__(self, password: str) -> None:
        self.password = password
        self.target_socket: socket.socket | None = None

    def check_auth_password(self, _username: str, password: str) -> int:
        return (
            paramiko.AUTH_SUCCESSFUL
            if password == self.password
            else paramiko.AUTH_FAILED
        )

    def get_allowed_auths(self, _username: str) -> str:
        return "password"

    def check_channel_direct_tcpip_request(
        self, _chanid: int, _origin, destination
    ) -> int:
        host, port = destination
        if host != "127.0.0.1":
            return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED
        self.target_socket = socket.create_connection((host, port), timeout=5)
        return paramiko.OPEN_SUCCEEDED

    def check_channel_request(self, _kind: str, _chanid: int) -> int:
        return paramiko.OPEN_SUCCEEDED


def _listen() -> tuple[socket.socket, int]:
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    return listener, listener.getsockname()[1]


def _start_target(listener: socket.socket, key: paramiko.RSAKey):
    interface = OtpTargetServer("target-password", SECRET)

    def serve() -> None:
        try:
            sock, _ = listener.accept()
            transport = paramiko.Transport(sock)
            transport.add_server_key(key)
            transport.start_server(server=interface)
            channel = transport.accept(10)
            if channel is not None:
                if interface.exec_event.wait(10):
                    channel.sendall(b"target-ok\n")
                    channel.send_exit_status(0)
                channel.close()
            transport.close()
        finally:
            listener.close()

    threading.Thread(target=serve, daemon=True).start()
    return interface


def _start_jump(listener: socket.socket, key: paramiko.RSAKey):
    interface = JumpServer("jump-password")

    def pump_channel_to_socket(channel, target_sock):
        try:
            while True:
                data = channel.recv(4096)
                if not data:
                    break
                target_sock.sendall(data)
        except Exception:
            pass
        finally:
            try:
                target_sock.shutdown(socket.SHUT_WR)
            except OSError:
                pass

    def pump_socket_to_channel(target_sock, channel):
        try:
            while True:
                data = target_sock.recv(4096)
                if not data:
                    break
                channel.sendall(data)
        except Exception:
            pass
        finally:
            try:
                channel.shutdown_write()
            except Exception:
                pass

    def serve() -> None:
        try:
            sock, _ = listener.accept()
            transport = paramiko.Transport(sock)
            transport.add_server_key(key)
            transport.start_server(server=interface)
            channel = transport.accept(10)
            target_sock = interface.target_socket
            if channel is not None and target_sock is not None:
                first = threading.Thread(
                    target=pump_channel_to_socket,
                    args=(channel, target_sock),
                    daemon=True,
                )
                second = threading.Thread(
                    target=pump_socket_to_channel,
                    args=(target_sock, channel),
                    daemon=True,
                )
                first.start()
                second.start()
                first.join(10)
                second.join(10)
                channel.close()
                target_sock.close()
            transport.close()
        finally:
            listener.close()

    threading.Thread(target=serve, daemon=True).start()
    return interface


def test_real_paramiko_chain_with_otp(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    key = paramiko.RSAKey.generate(2048)
    target_listener, target_port = _listen()
    jump_listener, jump_port = _listen()
    _start_target(target_listener, key)
    _start_jump(jump_listener, key)
    time.sleep(0.1)

    jump = ServerTarget(
        alias="jump",
        address="127.0.0.1",
        ssh_user="ops",
        ssh_port=jump_port,
        auth_method="password",
        password="jump-password",
    )
    target = ServerTarget(
        alias="target",
        address="127.0.0.1",
        ssh_user="ops",
        ssh_port=target_port,
        auth_method="password",
        password="target-password",
        otp_secret=SECRET,
        otp_mode="interactive",
        jump_chain=(jump,),
    )
    stdout, stderr = run_remote_chain(target, "echo hi", timeout=10)
    assert "target-ok" in stdout
    assert stderr == ""


def test_settings_validates_jump_chain_and_reports_alias(tmp_path: Path) -> None:
    repo = FakeRepo()
    service = SettingsService(repo, SecretBox(tmp_path / "chain.key"))
    jump = service.create_server(
        {
            "alias": "jump-a",
            "address": "10.0.0.1",
            "ssh_user": "ops",
            "auth_method": "agent",
        }
    )
    target = service.create_server(
        {
            "alias": "target-a",
            "address": "10.0.0.2",
            "ssh_user": "ops",
            "auth_method": "agent",
            "jump_target_id": jump["id"],
        }
    )
    assert target["jump_target_alias"] == "jump-a"

    with pytest.raises(SettingsError):
        service.update_server(jump["id"], {"jump_target_id": target["id"]})

    records = {item.alias: item for item in repo.list_server_targets()}
    attached = service._attach_jump_chains(
        [service._to_server_target(item) for item in records.values()]
    )
    target_node = next(item for item in attached if item.alias == "target-a")
    assert [item.alias for item in target_node.jump_chain] == ["jump-a"]


def test_system_chain_is_used_for_key_and_agent_jumps() -> None:
    from ops_agent.config import ServerTarget
    from ops_agent.servers import _can_use_system_chain, build_system_chain_config

    jump = ServerTarget(
        alias="jump",
        address="jump.example.com",
        ssh_user="jumper",
        ssh_port=2200,
        auth_method="agent",
        identity_file="/keys/jump",
    )
    target = ServerTarget(
        alias="web",
        address="10.0.0.5",
        ssh_user="root",
        auth_method="key",
        identity_file="/keys/web",
        jump_chain=(jump,),
    )
    assert _can_use_system_chain(target) is True
    config = build_system_chain_config(target)
    assert "Host ops-agent-target" in config
    assert "HostName 10.0.0.5" in config
    assert "ProxyJump ops-agent-jump-0" in config
    assert "Host ops-agent-jump-0" in config
    assert "HostName jump.example.com" in config
    assert "IdentityFile /keys/web" in config
    assert "IdentityFile /keys/jump" in config

    password_target = ServerTarget(
        alias="legacy",
        address="10.0.0.6",
        ssh_user="root",
        auth_method="password",
        password="secret",
        jump_chain=(jump,),
    )
    assert _can_use_system_chain(password_target) is False
