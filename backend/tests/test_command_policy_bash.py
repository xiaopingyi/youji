import pytest

from ops_agent.command_policy import (
    PolicySnapshot,
    decide_command,
    parse_command,
)
from ops_agent.command_policy_bash import (
    MAX_COMMAND_LENGTH,
    has_bash_only,
    parse_shell,
)
from ops_agent.config import Settings
from core.leases import build_lease_scope
from core.policy.gate import evaluate_tool_call
from ops_agent.shell_runtime import (
    probe_shell_dialect,
    reset_shell_dialect_cache,
    wrap_shell_command,
)
from ops_agent.tools import Tool


def _rule(
    effect="deny",
    matcher=None,
    host_scope=None,
    reason="测试规则",
    rule_id="r1",
    name="测试规则",
    version=1,
    created_at="2026-01-01T00:00:00+00:00",
):
    return {
        "id": rule_id,
        "name": name,
        "effect": effect,
        "host_scope": host_scope or {},
        "matcher": matcher or {"executables": ["rm"]},
        "reason": reason,
        "version": version,
        "created_at": created_at,
    }


def _snapshot(rules=(), **overrides):
    return PolicySnapshot.from_dict(
        {
            "revision": 1,
            "enforcement": "enforce",
            "strict": False,
            "enabled": True,
            "rules": list(rules),
            **overrides,
        }
    )


def _settings(snapshot=None) -> Settings:
    return Settings(target_hosts=("hw-253",), command_policy=snapshot or _snapshot())


def _shell_tool() -> Tool:
    from dataclasses import replace

    from ops_agent.tools import build_run_shell_tool

    return replace(
        build_run_shell_tool(),
        parameters={},
        runner=lambda arguments, settings: "ok",
    )


def _decide(command, snapshot=None, mode="full", unattended=False, strict=False):
    snap = snapshot or _snapshot(strict=strict)
    return decide_command(
        tool="run_shell",
        host="hw-253",
        command=command,
        mode=mode,
        unattended=unattended,
        snapshot=snap,
    )


def test_parse_find_exec_and_sudo_wrappers() -> None:
    parsed = parse_shell("sudo -n find /opt/app -exec rm -f {} \\;")
    assert parsed.status == "partial"
    nodes = list(_flatten(parsed.nodes))
    executables = [node.executable for node in nodes]
    assert "find" in executables and "rm" in executables
    rm = next(node for node in nodes if node.executable == "rm")
    assert rm.path_unresolved is True
    assert "/opt/app" in rm.paths


def test_parse_xargs_and_nested_shell() -> None:
    xargs = parse_shell("echo /opt/app | xargs -I{} rm -rf {}")
    rm = next(node for node in _flatten(xargs.nodes) if node.executable == "rm")
    assert rm.argv == ("rm", "-rf", "{}")
    assert rm.path_unresolved is True

    nested = parse_shell("bash -c 'rm -rf /opt/app'")
    child = next(node for node in _flatten(nested.nodes) if node.executable == "rm")
    assert child.paths == ("/opt/app",)


def test_opaque_constructs_are_marked() -> None:
    for command, reason in [
        ("python -c 'print(1)'", "解释器"),
        ("ssh prod 'rm -rf /data'", "跨主机"),
        ("source /tmp/setup.sh", "动态代码"),
        ("bash <<'EOF'\nrm -rf /opt\nEOF", "Heredoc"),
    ]:
        parsed = parse_shell(command)
        assert parsed.status == "unresolved", command
        assert any(reason in item for item in parsed.diagnostics), parsed.diagnostics


def test_syntax_error_and_limits_are_invalid() -> None:
    assert parse_shell("rm -rf '/opt/app").status == "invalid"
    assert parse_shell("\x00rm -rf /opt").status == "invalid"
    assert parse_shell("echo " + "x" * (MAX_COMMAND_LENGTH + 1)).status == "invalid"


def test_redirects_are_captured() -> None:
    parsed = parse_shell("cat /opt/app/.env > /tmp/out 2>/tmp/err")
    node = parsed.nodes[0]
    assert "/tmp/out" in node.redirect_writes
    assert "/tmp/err" in node.redirect_writes
    assert "/opt/app/.env" in node.paths

    read = parse_shell("cat < /etc/shadow")
    assert "/etc/shadow" in read.nodes[0].redirect_reads


def test_bash_only_detection_for_sh_dialect() -> None:
    assert has_bash_only("[[ -f /opt/app ]]") is True
    assert has_bash_only("rm -rf /opt/app") is False
    assert parse_shell("[[ -f /opt/app ]] && rm -rf /opt/app", dialect="bash").status != "invalid"
    assert parse_shell("[[ -f /opt/app ]]", dialect="sh").status == "unresolved"


def test_user_rule_matches_inner_command_of_wrapper() -> None:
    snapshot = _snapshot(
        [
            _rule(
                matcher={
                    "executables": ["rm"],
                    "flags_all": ["-r", "-f"],
                    "path_prefixes": ["/opt/app"],
                    "path_match": "within_or_ancestor",
                }
            )
        ]
    )
    decision = _decide("sudo -n rm -rf /opt/app", snapshot)
    assert decision.effect == "deny"
    assert decision.code == "user_rule_denied"


def test_system_rules_apply_to_shell_nodes() -> None:
    assert _decide("rm -rf /").code == "system_critical_delete"
    assert _decide("echo x > /etc/shadow").code == "system_critical_redirect"
    assert _decide("cat /opt/app/.env").code == "system_sensitive_read"
    assert _decide("mkfs.ext4 /dev/sda").effect == "deny"


def test_full_mode_allows_harmless_and_asks_for_opaque() -> None:
    assert _decide("systemctl status nginx").effect == "allow"
    opaque = _decide("python -c 'print(1)'")
    assert opaque.effect == "ask"
    assert opaque.code == "policy_unresolved"


def test_strict_mode_denies_opaque() -> None:
    decision = _decide("python -c 'print(1)'", strict=True)
    assert decision.effect == "deny"
    assert decision.code == "policy_unresolved_strict"


def test_shell_tool_gate_respects_mode_matrix() -> None:
    tool = _shell_tool()
    arguments = {"host": "hw-253", "command": "echo hi"}
    for mode in ("auto", "always_ask"):
        decision = evaluate_tool_call(
            tool, arguments, permission_mode=mode, settings=_settings()
        )
        assert decision.effect == "deny"
        assert decision.code == "shell_not_full"

    unattended = evaluate_tool_call(
        tool,
        arguments,
        permission_mode="auto",
        settings=_settings(),
        unattended=True,
    )
    assert unattended.effect == "deny"
    assert unattended.code == "unattended_unsafe_tool"


def test_shell_tool_gate_allows_and_denies_by_policy() -> None:
    tool = _shell_tool()
    allowed = evaluate_tool_call(
        tool,
        {"host": "hw-253", "command": "echo hi"},
        permission_mode="full",
        settings=_settings(),
    )
    assert allowed.effect == "allow"

    snapshot = _snapshot(
        [_rule(matcher={"executables": ["rm"], "flags_any": ["-r"]})]
    )
    denied = evaluate_tool_call(
        tool,
        {"host": "hw-253", "command": "rm -rf /opt/app"},
        permission_mode="full",
        settings=_settings(snapshot),
    )
    assert denied.effect == "deny"
    assert denied.code == "user_rule_denied"


def test_run_shell_lease_is_bound_to_exact_command() -> None:
    scope = build_lease_scope(
        _shell_tool(),
        {"host": "hw-253", "command": "echo hi"},
        permission_mode="full",
    )
    assert scope is not None
    assert scope["kind"] == "exact_command"
    other = build_lease_scope(
        _shell_tool(),
        {"host": "hw-253", "command": "echo bye"},
        permission_mode="full",
    )
    from core.leases import lease_matches

    assert not lease_matches(scope, other)


def test_shell_wrapper_and_dialect_probe(monkeypatch) -> None:
    assert wrap_shell_command("bash", "echo $HOME").startswith(
        "/bin/bash --noprofile --norc -c "
    )
    assert wrap_shell_command("sh", "echo hi").startswith("/bin/sh -c ")
    with pytest.raises(ValueError):
        wrap_shell_command("unknown", "echo hi")

    reset_shell_dialect_cache()
    calls = []

    def fake_run_remote(target, alias, command, **kwargs):
        calls.append(command)
        return "__OPS_BASH__"

    monkeypatch.setattr("ops_agent.shell_runtime.run_remote", fake_run_remote)
    assert probe_shell_dialect(_settings(), "hw-253") == "bash"
    assert probe_shell_dialect(_settings(), "hw-253") == "bash"
    assert len(calls) == 1

    reset_shell_dialect_cache()

    def broken(*args, **kwargs):
        raise RuntimeError("ssh failed")

    monkeypatch.setattr("ops_agent.shell_runtime.run_remote", broken)
    assert probe_shell_dialect(_settings(), "hw-253") == "unknown"


def _flatten(nodes):
    for node in nodes:
        yield node
        yield from _flatten(node.children)


def test_shell_approval_revalidation_blocks_new_deny_rule() -> None:
    from fakes import FakeRepo

    from core.graph import _execute_approved

    repo = FakeRepo()
    session = repo.create_session("shell 策略恢复")
    run = repo.create_run(session.id, "清理目录")
    run.status = "running"
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="c1",
        tool_name="run_shell",
        arguments={"host": "hw-253", "command": "sudo rm -rf /opt/app"},
        summary="测试",
        policy={"rules": [], "mode": "full", "revision": 0},
    )
    approval.status = "approved"
    repo.command_policy = {
        "revision": 1,
        "enforcement": "enforce",
        "strict": False,
        "enabled": True,
        "rules": [
            _rule(
                matcher={
                    "executables": ["rm"],
                    "flags_all": ["-r", "-f"],
                    "path_prefixes": ["/opt/app"],
                }
            )
        ],
    }
    call = {
        "id": "c1",
        "function": {
            "name": "run_shell",
            "arguments": '{"host": "hw-253", "command": "sudo rm -rf /opt/app"}',
        },
    }
    result = _execute_approved(
        call,
        _shell_tool(),
        {"approval_id": approval.id},
        repo=repo,
        settings=_settings(),
        permission_mode="full",
    )
    assert result.ok is False
    assert "策略已变化" in result.content
    assert repo.get_approval(approval.id).status == "failed"


def test_shell_approval_revalidation_blocks_system_danger() -> None:
    from fakes import FakeRepo

    from core.graph import _execute_approved

    repo = FakeRepo()
    session = repo.create_session("shell 系统规则")
    run = repo.create_run(session.id, "危险命令")
    run.status = "running"
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="c1",
        tool_name="run_shell",
        arguments={"host": "hw-253", "command": "rm -rf /"},
        summary="测试",
        policy={"rules": [], "mode": "full", "revision": 0},
    )
    approval.status = "approved"
    call = {
        "id": "c1",
        "function": {
            "name": "run_shell",
            "arguments": '{"host": "hw-253", "command": "rm -rf /"}',
        },
    }
    result = _execute_approved(
        call,
        _shell_tool(),
        {"approval_id": approval.id},
        repo=repo,
        settings=_settings(),
        permission_mode="full",
    )
    assert result.ok is False
    assert "critical_delete" in result.content or "策略已变化" in result.content


def test_trap_and_scheduled_commands_are_opaque() -> None:
    assert parse_shell("trap 'rm -rf /opt' EXIT").status == "unresolved"
    assert parse_shell("at now").status == "unresolved"
    assert parse_shell("systemd-run --unit=x rm -rf /opt").status == "unresolved"
    assert parse_shell("crontab -l").status != "unresolved"


def test_sudo_env_assignment_and_protected_writes() -> None:
    parsed = parse_shell("sudo FOO=1 rm -rf /opt/app")
    rm = next(node for node in _flatten(parsed.nodes) if node.executable == "rm")
    assert rm.paths == ("/opt/app",)

    denied = _decide("echo x | sudo tee /etc/shadow")
    assert denied.effect == "deny"
    assert denied.code == "system_sensitive_write"

    asked = _decide("chmod 777 /etc/passwd")
    assert asked.effect == "ask"
    assert asked.code == "system_protected_write"


def test_shell_approval_cannot_resume_after_mode_tightened() -> None:
    from fakes import FakeRepo

    from core.graph import _execute_approved

    repo = FakeRepo()
    session = repo.create_session("模式收紧")
    run = repo.create_run(session.id, "执行 Shell")
    run.status = "running"
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="c1",
        tool_name="run_shell",
        arguments={"host": "hw-253", "command": "echo hi"},
        summary="测试",
        policy={"rules": [], "mode": "full", "revision": 0},
    )
    approval.status = "approved"
    call = {
        "id": "c1",
        "function": {
            "name": "run_shell",
            "arguments": '{"host": "hw-253", "command": "echo hi"}',
        },
    }
    result = _execute_approved(
        call,
        _shell_tool(),
        {"approval_id": approval.id},
        repo=repo,
        settings=_settings(),
        permission_mode="auto",
    )
    assert result.ok is False
    assert "不允许任意 Shell" in result.content
    assert repo.get_approval(approval.id).status == "failed"


def test_run_shell_runner_wraps_with_detected_dialect(monkeypatch) -> None:
    from ops_agent.config import ServerTarget
    from ops_agent.tools import build_run_shell_tool

    reset_shell_dialect_cache()
    monkeypatch.setattr(
        "ops_agent.shell_runtime.run_remote",
        lambda *args, **kwargs: "__OPS_BASH__",
    )
    captured = {}

    def fake_run_remote(target, alias, command, **kwargs):
        captured["command"] = command
        return "ok"

    monkeypatch.setattr("ops_agent.tools.run_remote", fake_run_remote)
    settings = Settings(
        target_hosts=("xinjiapo",),
        server_targets=(ServerTarget(alias="xinjiapo", address="10.0.0.1"),),
    )
    result = build_run_shell_tool().runner(
        {"host": "xinjiapo", "command": "echo hello"}, settings
    )
    assert result == "ok"
    assert captured["command"].startswith("/bin/bash --noprofile --norc -c ")
    assert "echo hello" in captured["command"]


def test_run_shell_runner_rejects_bash_syntax_on_sh(monkeypatch) -> None:
    from ops_agent.config import ServerTarget
    from ops_agent.tools import build_run_shell_tool

    reset_shell_dialect_cache()
    monkeypatch.setattr(
        "ops_agent.shell_runtime.run_remote",
        lambda *args, **kwargs: "__OPS_SH__",
    )
    settings = Settings(
        target_hosts=("xinjiapo",),
        server_targets=(ServerTarget(alias="xinjiapo", address="10.0.0.1"),),
    )
    with pytest.raises(ValueError, match="bash 专有语法"):
        build_run_shell_tool().runner(
            {"host": "xinjiapo", "command": "[[ -f /etc/passwd ]] && echo yes"},
            settings,
        )


def test_docker_exec_readonly_commands_are_allowed() -> None:
    for command in (
        "sudo -n docker exec embykeeper sed -n '1,20p' /app/x.py",
        "sudo -n docker exec app grep -rn 'needle' /app",
        "sudo -n docker exec app cat /etc/hosts",
        "sudo -n docker exec app systemctl status nginx",
        "sudo -n docker exec app docker ps",
    ):
        decision = _decide(command)
        assert decision is not None and decision.effect == "allow", command


def test_docker_exec_write_commands_still_ask() -> None:
    for command in (
        "sudo -n docker exec app rm -rf /data",
        "sudo -n docker exec app sed -i 's/a/b/' /app/conf",
        "sudo -n docker exec app systemctl restart nginx",
        "sudo -n docker exec app sh -c 'rm -rf /data'",
    ):
        decision = _decide(command)
        assert decision is not None and decision.effect == "ask", command
