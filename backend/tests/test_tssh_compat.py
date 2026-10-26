import os
import re
import sys
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

import ops_agent.tssh_compat as compat
from ops_agent.config import ServerTarget
from ops_agent.tssh_compat import (
    TsshError,
    build_tssh_config,
    encode_secret,
    find_tssh,
    run_tssh,
)

SECRET = "JBSWY3DPEHPK3PXP"
KEY = b"THE_UNSAFE_KEY_FOR_ENCODING_ONLY"


def decode_secret(encoded: str) -> str:
    raw = bytes.fromhex(encoded)
    return AESGCM(KEY).decrypt(raw[:12], raw[12:], None).decode()


def make_target(**overrides) -> ServerTarget:
    values = {
        "alias": "hw-253",
        "name": "hw-253",
        "address": "172.16.253.99",
        "ssh_user": "ops",
        "ssh_port": 2222,
        "auth_method": "password",
        "password": "target-password",
        "otp_secret": SECRET,
        "compat_mode": "tssh",
        "compat_menu_pattern": "OTP",
        "compat_menu_choice": "1",
        "compat_otp_pattern": "OTP",
    }
    values.update(overrides)
    return ServerTarget(**values)


def test_match_resource_index() -> None:
    menu = (
        "SSH资源(1) :\n"
        "  [1] [Empty]@192.168.228.5  (192.168.228.5-55622)\n"
        "操作命令:\n  [l] 显示SSH资源列表\n  [e] 退出\n> "
    )
    assert compat._match_resource_index(menu, "192.168.228.5") == "1"
    assert compat._match_resource_index(menu, "[Empty]") == "1"
    assert compat._match_resource_index(menu, "10.0.0.9") is None


def test_encode_secret_matches_tssh_format() -> None:
    encoded = encode_secret("dummy-secret")
    assert re.fullmatch(r"[0-9a-f]+", encoded)
    assert decode_secret(encoded) == "dummy-secret"


def _send_pieces(config: str) -> list[str]:
    line = next(
        line
        for line in config.splitlines()
        if "#!! ExpectSendText1 " in line
    )
    return line.split("ExpectSendText1 ", 1)[1].split("\\|")


def test_build_config_includes_jump_auth_and_totp() -> None:
    jump = ServerTarget(
        alias="jump-190",
        address="10.36.16.190",
        ssh_user="me",
        auth_method="password",
        password="jump-password",
    )
    target = make_target(jump_chain=(jump,))
    config, alias = build_tssh_config(target, known_hosts="/tmp/known_hosts")

    assert config.count("Host ops-") == 2
    assert "ProxyJump ops-jump-0-" in config
    assert "ExpectCount 1" in config
    assert "ExpectPattern1 OTP" in config
    assert "ExpectSleepMS 350" in config
    assert "ExpectSendEncTotp" not in config
    assert "target-password" not in config
    assert "jump-password" not in config
    assert SECRET not in config
    assert alias in config

    pieces = _send_pieces(config)
    assert pieces[0] == "1"
    assert pieces[1:4] == ["", "", ""]
    assert pieces[4] == "\\r"
    assert len(pieces[5:-1]) == 6
    assert all(piece.isdigit() for piece in pieces[5:-1])
    assert pieces[-1] == "\\r"

    passwords = {
        decode_secret(value)
        for value in re.findall(r"#!! encPassword ([0-9a-f]+)", config)
    }
    assert passwords == {"jump-password", "target-password"}


def test_build_config_supports_non_standard_totp() -> None:
    config, _ = build_tssh_config(
        make_target(otp_algorithm="SHA256", otp_digits=8, otp_period=60),
        known_hosts="/tmp/known_hosts",
    )
    pieces = _send_pieces(config)
    assert len(pieces[5:-1]) == 8
    assert all(piece.isdigit() for piece in pieces[5:-1])
    assert SECRET not in config


def test_build_config_without_otp_or_menu() -> None:
    config, _ = build_tssh_config(
        make_target(otp_secret=None), known_hosts="/tmp/known_hosts"
    )
    assert "ExpectSendEncTotp" not in config
    assert "ExpectCount 1" in config
    assert "ExpectPattern1 OTP" in config
    pieces = _send_pieces(config)
    assert pieces == ["1", "", "", "", "\\r"]

    config, _ = build_tssh_config(
        make_target(compat_menu_choice=""), known_hosts="/tmp/known_hosts"
    )
    assert "ExpectCount 1" in config
    pieces = _send_pieces(config)
    assert len(pieces[:-1]) == 6
    assert all(piece.isdigit() for piece in pieces[:-1])
    assert pieces[-1] == "\\r"


def test_build_config_rejects_jump_otp() -> None:
    jump = ServerTarget(
        alias="jump",
        address="10.0.0.1",
        ssh_user="me",
        auth_method="password",
        password="jump-password",
        otp_secret=SECRET,
    )
    with pytest.raises(TsshError, match="跳板机"):
        build_tssh_config(make_target(jump_chain=(jump,)))


def test_find_tssh_prefers_explicit_executable(tmp_path: Path) -> None:
    fake = tmp_path / "tssh"
    fake.write_text("#!/bin/sh\nexit 0\n")
    fake.chmod(0o755)
    assert find_tssh(str(fake)) == str(fake)
    assert find_tssh(str(tmp_path / "missing")) is None


def _fake_tssh(tmp_path: Path) -> Path:
    script = tmp_path / "fake-tssh"
    script.write_text(
        f"""#!{sys.executable}
import re
import shlex
import sys

print("fake tssh ready", flush=True)
for line in sys.stdin:
    line = line.rstrip("\\n")
    if line.startswith("stty -echo"):
        match = re.search(r"(__OPS_READY_[0-9a-f]+__)", line)
        if match:
            print(match.group(1), flush=True)
    elif line.startswith("printf '") and "__OPS_BEGIN_" in line:
        match = re.search(r"(__OPS_BEGIN_[0-9a-f]+__)", line)
        if match:
            print(match.group(1), flush=True)
    elif line.startswith("sh -c "):
        parts = shlex.split(line)
        print("fake-output:" + (parts[2] if len(parts) > 2 else ""), flush=True)
    elif line.startswith("printf '") and "__OPS_EXIT_" in line:
        match = re.search(r"(__OPS_EXIT_[0-9a-f]+__)", line)
        if match:
            print(match.group(1) + "0", flush=True)
    elif line.strip() == "exit":
        break
"""
    )
    script.chmod(0o755)
    return script


def test_run_tssh_executes_command_through_pty(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = _fake_tssh(tmp_path)
    monkeypatch.setattr(compat, "data_dir", lambda: tmp_path)
    monkeypatch.setattr(compat, "_LOGIN_SETTLE_SECONDS", 0.3)
    monkeypatch.setattr(compat, "_QUIET_SECONDS", 0.15)
    monkeypatch.setattr(compat, "_PROBE_TIMEOUT_SECONDS", 2.0)
    trace: list[dict[str, object]] = []
    output, stderr = run_tssh(
        make_target(compat_tssh_path=str(fake), otp_secret=None),
        "echo __ops_agent_ok__",
        timeout=5,
        trace=trace,
    )
    assert "__ops_agent_ok__" in output
    assert "fake-output" in output
    assert stderr == ""
    stages = [step["stage"] for step in trace]
    assert stages[:3] == ["compat", "tssh", "login"]
    assert trace[-1]["status"] == "ok"
    assert not list((tmp_path / "tssh-compat").glob("*.conf"))


def test_run_tssh_requires_available_binary(tmp_path: Path) -> None:
    with pytest.raises(TsshError, match="未找到 tssh"):
        run_tssh(
            make_target(compat_tssh_path=str(tmp_path / "missing")), "echo ok"
        )
