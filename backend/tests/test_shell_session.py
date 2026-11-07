"""持久 shell：命令之间保留 cwd / 环境变量，远端命令记住工作目录。"""

from __future__ import annotations

import time
from pathlib import Path

import pytest


def test_session_keeps_cwd_and_env_between_commands(tmp_path: Path) -> None:
    from core.shell_session import get_session, release_run

    sub = tmp_path / "sub"
    sub.mkdir()
    session = get_session(str(tmp_path), run_id="run-persist")
    try:
        out, code, timed_out = session.run(
            "export OPS_TEST_FLAG=42; cd sub; pwd", timeout=5, run_id="run-persist"
        )
        assert code == 0 and not timed_out
        assert str(sub) in out
        assert session.cwd == str(sub)

        out, code, _ = session.run("pwd; echo $OPS_TEST_FLAG", timeout=5, run_id="run-persist")
        assert code == 0
        assert str(sub) in out
        assert "42" in out
    finally:
        release_run("run-persist")


def test_session_switches_cwd_only_when_asked(tmp_path: Path) -> None:
    from core.shell_session import get_session, release_run

    other = tmp_path / "other"
    other.mkdir()
    session = get_session(str(tmp_path), run_id="run-switch")
    try:
        session.run("cd /tmp", timeout=5, run_id="run-switch")
        out, _, _ = session.run("pwd", cwd=str(other), timeout=5, run_id="run-switch")
        assert str(other) in out
        assert session.cwd == str(other)
        out, _, _ = session.run("pwd", timeout=5, run_id="run-switch")
        assert str(other) in out
    finally:
        release_run("run-switch")


def test_session_timeout_discards_broken_shell(tmp_path: Path) -> None:
    from core.shell_session import get_session, release_run

    session = get_session(str(tmp_path), run_id="run-timeout")
    try:
        started = time.monotonic()
        out, _code, timed_out = session.run("echo before; sleep 30", timeout=1, run_id="run-timeout")
        assert timed_out is True
        assert "before" in out
        assert time.monotonic() - started < 10
        assert not session.alive
        # 下一次调用会拿到新会话
        fresh = get_session(str(tmp_path), run_id="run-timeout")
        assert fresh.alive
        assert fresh is not session
    finally:
        release_run("run-timeout")


def test_release_run_closes_sessions(tmp_path: Path) -> None:
    from core.shell_session import get_session, release_run

    first = get_session(str(tmp_path), run_id="run-release")
    assert first.alive
    release_run("run-release")
    assert not first.alive


def test_remote_cwd_wrap_and_split() -> None:
    from core.shell_session import split_remote_cwd, wrap_remote_cwd

    token = "__OPS_CWD_test__"
    body = wrap_remote_cwd("echo hi", "/opt/app", token)
    assert "cd /opt/app" in body
    assert "echo hi" in body
    # 命令输出 + 标记行
    output = "hi\n" + token + "0|/opt/app/releases\n"
    clean, cwd, code = split_remote_cwd(output, token)
    assert clean == "hi\n"
    assert cwd == "/opt/app/releases"
    assert code == 0

    # 没有标记时原样返回，避免误删输出
    assert split_remote_cwd("hi\n", token) == ("hi\n", None, None)


def test_remote_cwd_memory_is_per_run() -> None:
    from core.shell_session import release_run, remember_remote_cwd, remote_cwd

    remember_remote_cwd("run-a", "xinjiapo", "/opt/app")
    assert remote_cwd("run-a", "xinjiapo") == "/opt/app"
    assert remote_cwd("run-b", "xinjiapo") is None
    release_run("run-a")
    assert remote_cwd("run-a", "xinjiapo") is None
    assert remote_cwd(None, "xinjiapo") is None


def test_supports_persistent_shell_rules(monkeypatch) -> None:
    from types import SimpleNamespace

    import ops_agent.ops.agent_transport as transport
    from ops_agent.servers import (
        mark_persistent_shell_failed,
        mark_persistent_shell_ok,
        supports_persistent_shell,
    )

    monkeypatch.setattr(transport, "agent_owns_alias", lambda alias: False)
    mark_persistent_shell_ok("web-1")
    plain = SimpleNamespace(
        compat_mode="native",
        jump_chain=(),
        otp_secret=None,
        auth_method="key",
        password=None,
    )
    assert supports_persistent_shell(plain, "web-1") is True
    assert supports_persistent_shell(None, "web-1") is True
    # tssh 兼容模式只是文件传输用途：仍然先尝试普通 ssh
    assert supports_persistent_shell(
        SimpleNamespace(
            compat_mode="tssh",
            jump_chain=(),
            otp_secret=None,
            auth_method="key",
            password=None,
        ),
        "web-1",
    ) is True
    # 密码认证走 paramiko 常驻通道
    assert supports_persistent_shell(
        SimpleNamespace(
            compat_mode="native",
            jump_chain=(),
            otp_secret=None,
            auth_method="password",
            password="x",
        ),
        "web-1",
    ) is True

    # 系统 ssh 能直连的跳板链（全 key/agent、无 OTP）支持常驻会话
    keyed_jump = SimpleNamespace(
        alias="jump-1",
        address="10.0.0.9",
        ssh_user="ops",
        ssh_port=22,
        identity_file=None,
        auth_method="key",
        password=None,
        otp_secret=None,
        jump_chain=(),
    )
    assert supports_persistent_shell(
        SimpleNamespace(
            compat_mode="native",
            jump_chain=(keyed_jump,),
            otp_secret=None,
            auth_method="key",
            password=None,
        ),
        "web-1",
    ) is True
    password_jump = SimpleNamespace(
        alias="jump-1",
        address="10.0.0.9",
        ssh_user="ops",
        ssh_port=22,
        identity_file=None,
        auth_method="password",
        password="x",
        otp_secret=None,
        jump_chain=(),
    )
    assert supports_persistent_shell(
        SimpleNamespace(
            compat_mode="native",
            jump_chain=(password_jump,),
            otp_secret=None,
            auth_method="key",
            password=None,
        ),
        "web-1",
    ) is False

    # ssh 通道失败后短期回落到一次性执行，成功后恢复
    mark_persistent_shell_failed("web-1")
    assert supports_persistent_shell(plain, "web-1") is False
    mark_persistent_shell_ok("web-1")
    assert supports_persistent_shell(plain, "web-1") is True

    monkeypatch.setattr(transport, "agent_owns_alias", lambda alias: True)
    assert supports_persistent_shell(plain, "web-1") is False


def test_remote_session_lifecycle(tmp_path: Path) -> None:
    """远端会话与本地共用同一套协议：自定义 spawn 也能保持状态。"""
    import subprocess

    from core.shell_session import (
        PopenTransport,
        forget_remote_session,
        get_remote_session,
    )

    def spawn() -> PopenTransport:
        return PopenTransport(
            subprocess.Popen(
                ["/bin/bash", "--noprofile", "--norc"],
                cwd=str(tmp_path),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        )

    session = get_remote_session(run_id="run-remote", host="h1", transport_factory=spawn)
    out, code, _ = session.run("export F=1; cd /tmp", timeout=5, run_id="run-remote")
    assert code == 0
    out, code, _ = session.run("echo f=$F; pwd", timeout=5, run_id="run-remote")
    assert code == 0 and "f=1" in out and "/tmp" in out
    assert get_remote_session(run_id="run-remote", host="h1", transport_factory=spawn) is session
    forget_remote_session("run-remote", "h1")
    assert not session.alive


def test_persistent_shell_argv_relaxes_legacy_algorithms() -> None:
    from types import SimpleNamespace

    from ops_agent.servers import persistent_shell_argv

    legacy = SimpleNamespace(
        compat_mode="tssh",
        jump_chain=(),
        identity_file=None,
        address=None,
        ssh_user=None,
        ssh_port=None,
    )
    argv = persistent_shell_argv(legacy, "kaizhou", "bash")
    joined = " ".join(argv)
    assert "HostKeyAlgorithms=+ssh-rsa" in joined
    assert "PubkeyAcceptedAlgorithms=+ssh-rsa" in joined
    assert argv[-2:] == ["kaizhou", "/bin/bash --noprofile --norc"]

    plain = persistent_shell_argv(None, "xinjiapo", "bash")
    assert not any("HostKeyAlgorithms" in item for item in plain)


def _fake_tssh_target(tmp_path: Path, monkeypatch) -> object:
    from types import SimpleNamespace

    from ops_agent import tssh_session as ts

    monkeypatch.setattr(ts, "_LOGIN_SETTLE_SECONDS", 0.3)
    monkeypatch.setattr(ts, "_QUIET_SECONDS", 0.2)
    monkeypatch.setattr(ts, "_PROBE_TIMEOUT_SECONDS", 3)
    fake = tmp_path / "fake-tssh"
    fake.write_text("#!/bin/bash\nsleep 0.1\nexec /bin/bash --noprofile --norc\n")
    fake.chmod(0o755)
    return SimpleNamespace(
        alias="fake",
        compat_mode="tssh",
        compat_tssh_path=str(fake),
        address="127.0.0.1",
        ssh_user="tester",
        ssh_port=22,
        identity_file=None,
        jump_chain=(),
        otp_secret=None,
        compat_post_steps=(),
        compat_menu_choice="",
        compat_menu_pattern="OTP",
        compat_otp_pattern="OTP",
        config_alias=None,
    )


def test_tssh_persistent_session_keeps_state(tmp_path: Path, monkeypatch) -> None:
    from ops_agent import tssh_session as ts

    target = _fake_tssh_target(tmp_path, monkeypatch)
    session = ts.TsshPersistentSession("run-tssh", target)
    try:
        out, code, timed = session.run("export OPS_T=9; cd /tmp", timeout=10)
        assert code == 0 and not timed
        out, code, timed = session.run("echo t=$OPS_T; pwd", timeout=10)
        assert code == 0 and not timed
        assert "t=9" in out
        assert "/tmp" in out
        # 目录会被记住，供下一条 cwd 语义使用
        assert session.cwd == "/tmp"
        out, code, _ = session.run("pwd", cwd="/", timeout=10)
        assert "/" in out
    finally:
        ts.forget_tssh_session("run-tssh", "fake")


def test_tssh_persistent_session_timeout_and_exit(tmp_path: Path, monkeypatch) -> None:
    from ops_agent import tssh_session as ts

    target = _fake_tssh_target(tmp_path, monkeypatch)
    session = ts.TsshPersistentSession("run-tssh-2", target)
    try:
        with pytest.raises(ts.TsshSessionTimeout):
            session.run("sleep 30", timeout=1)
        assert not session.alive
    finally:
        ts.forget_tssh_session("run-tssh-2", "fake")

    session = ts.TsshPersistentSession("run-tssh-3", target)
    try:
        with pytest.raises(ts.TsshSessionGone):
            session.run("exit 3", timeout=5)
    finally:
        ts.forget_tssh_session("run-tssh-3", "fake")


def test_tssh_native_session_waits_for_prompt(tmp_path: Path, monkeypatch) -> None:
    from types import SimpleNamespace

    from ops_agent import tssh_session as ts

    monkeypatch.setattr(ts, "_PROBE_TIMEOUT_SECONDS", 3)
    fake = tmp_path / "fake-tssh-native"
    # 模拟登录完成后出现提示符，再进入本地 shell
    fake.write_text(
        "#!/bin/bash\nprintf '\\nops@host:~$ '\nsleep 0.1\nexec /bin/bash --noprofile --norc\n"
    )
    fake.chmod(0o755)
    target = SimpleNamespace(
        alias="fake-native",
        compat_mode="native_tssh",
        compat_tssh_path=str(fake),
        address=None,
        ssh_user=None,
        ssh_port=22,
        identity_file=None,
        jump_chain=(),
        otp_secret=None,
        compat_post_steps=(),
        config_alias=None,
    )
    session = ts.TsshPersistentSession("run-native", target, login_timeout=30)
    try:
        out, code, timed = session.run("export N=2; pwd", timeout=10)
        assert code == 0 and not timed
        out, code, _ = session.run("echo n=$N", timeout=10)
        assert "n=2" in out
    finally:
        ts.forget_tssh_session("run-native", "fake-native")
