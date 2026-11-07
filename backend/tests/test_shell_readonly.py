from core.policy.gate import evaluate_tool_call
from core.shell_readonly import readonly_shell_command_deep
from ops_agent.config import ServerTarget, Settings
from ops_agent.tools import build_run_shell_tool
from agent_ext_workspace.tools import build_workspace_tools

ALLOWED = ["hw-253", "10.0.0.1"]


def test_deep_readonly_proves_loops_and_wrappers() -> None:
    assert readonly_shell_command_deep(
        "for p in a b; do echo $p; oci compute instance list --profile $p; done",
        allowed_hosts=ALLOWED,
    )
    assert readonly_shell_command_deep(
        "sudo -n docker exec app sh -c 'sed -n 1,20p /app/x.py'",
        allowed_hosts=ALLOWED,
    )
    assert readonly_shell_command_deep(
        "ssh -o BatchMode=yes hw-253 'df -h; systemctl status nginx'",
        allowed_hosts=ALLOWED,
    )
    assert readonly_shell_command_deep(
        "python3 -c \"import json,sys;print(len(json.load(sys.stdin)))\"",
        allowed_hosts=ALLOWED,
    )


def test_deep_readonly_rejects_changes_and_boundaries() -> None:
    for command in (
        "sudo -n docker exec app sh -c 'rm -rf /data'",
        "sudo -n docker exec mysql -e 'CREATE DATABASE x'",
        "echo hi > /tmp/x",
        "sed -i 's/a/b/' /app/conf",
        "cat /opt/app/.env",
        "ssh -o BatchMode=yes other-host 'ls /'",
        "ssh -o ProxyCommand='touch /tmp/pwn' hw-253 'ls'",
        "python3 -c \"import os; os.system('touch /tmp/x')\"",
        "python3 -c \"open('/tmp/x','w').write('x')\"",
        "docker stats",
    ):
        assert not readonly_shell_command_deep(
            command, allowed_hosts=ALLOWED
        ), command


def test_deep_readonly_proves_zspace_skill_commands() -> None:
    from core.skill_permissions import parse_skill_permissions
    from core.skill_presets import get_skill_preset

    preset = get_skill_preset("zspace-nas-agent-toolkit")
    policies = parse_skill_permissions((preset or {}).get("permissions"))
    assert readonly_shell_command_deep(
        "cd /Users/me/ops-agent-skills/zspace-nas-agent-toolkit-0.3.11 "
        "&& ./scripts/zspace-cli --profile default --timeout 40 "
        "--host http://192.168.1.226:5055 --allow-insecure-http "
        "--json system nas-info --params '{}'",
        allowed_hosts=ALLOWED,
        skill_permissions=policies,
    )
    assert readonly_shell_command_deep(
        "./scripts/zspace-cli --profile default doctor",
        allowed_hosts=ALLOWED,
        skill_permissions=policies,
    )
    assert not readonly_shell_command_deep(
        "./scripts/zspace-cli --profile default file delete "
        "--params '{\"paths\":[\"/x\"]}' --yes",
        allowed_hosts=ALLOWED,
        skill_permissions=policies,
    )
    assert not readonly_shell_command_deep(
        "./scripts/zspace-cli --profile default login --no-open --auth-code-stdin",
        allowed_hosts=ALLOWED,
        skill_permissions=policies,
    )
    assert not readonly_shell_command_deep(
        "./scripts/zspace-cli --profile default docker compose up --yes",
        allowed_hosts=ALLOWED,
        skill_permissions=policies,
    )
    assert not readonly_shell_command_deep(
        "./scripts/zspace-cli --profile default system info --params '{}'",
        allowed_hosts=ALLOWED,
    )


def _settings() -> Settings:
    return Settings(
        target_hosts=("hw-253",),
        server_targets=(
            ServerTarget(alias="hw-253", address="10.0.0.1"),
        ),
    )


def _run_shell_decision(command: str):
    return evaluate_tool_call(
        build_run_shell_tool(),
        {"host": "hw-253", "command": command},
        permission_mode="full",
        settings=_settings(),
    )


def test_unresolved_readonly_shell_is_auto_allowed() -> None:
    for command in (
        "for p in a b; do echo $p; oci compute instance list --profile $p; done",
        "sudo -n docker exec app sh -c 'sed -n 1,20p /app/x.py'",
        "ssh -o BatchMode=yes hw-253 'ls -l /tmp'",
        "python3 -c \"import json;print(json.load(open('/tmp/a.json')))\"",
    ):
        decision = _run_shell_decision(command)
        assert decision.effect == "allow", (command, decision.code, decision.reason)


def test_unresolved_but_writable_shell_still_asks() -> None:
    for command in (
        "sudo -n docker exec app sh -c 'rm -rf /data'",
        "ssh -o BatchMode=yes other-host 'ls -l /tmp'",
        "cat /opt/app/.env",
    ):
        decision = _run_shell_decision(command)
        assert decision.effect == "ask", (command, decision.code, decision.reason)


def test_exact_command_lease_allows_repeat_of_unresolved_shell() -> None:
    decision = evaluate_tool_call(
        build_run_shell_tool(),
        {
            "host": "hw-253",
            "command": "python3 -c \"import cli_anything_ms; print(cli_anything_ms.__file__)\"",
        },
        permission_mode="full",
        settings=_settings(),
        lease_id="lease-1",
    )
    assert decision.effect == "allow"
    assert decision.code == "lease_active"


def test_exact_command_lease_allows_workspace_shell_repeat(tmp_path) -> None:
    root = tmp_path / "workspace"
    root.mkdir()
    tool = build_workspace_tools(
        type("Workspace", (), {"id": "ws", "name": "测试", "folders": [str(root)]})()
    )["workspace_shell"]
    decision = evaluate_tool_call(
        tool,
        {"command": "cli-anything-ms --json system nas-info"},
        permission_mode="auto",
        settings=_settings(),
        lease_id="lease-1",
    )
    assert decision.effect == "allow"
    assert decision.code == "lease_active"


def test_workspace_shell_readonly_proof_keeps_writes_asking(tmp_path) -> None:
    root = tmp_path / "workspace"
    root.mkdir()
    tool = build_workspace_tools(
        type("Workspace", (), {"id": "ws", "name": "测试", "folders": [str(root)]})()
    )["workspace_shell"]
    settings = _settings()

    for command in (
        "for p in a b; do echo $p; oci compute instance list --profile $p; done",
        "sudo -n docker exec app sh -c 'grep -rn needle /app'",
        "ssh -o BatchMode=yes hw-253 'df -h'",
    ):
        decision = evaluate_tool_call(
            tool,
            {"command": command},
            permission_mode="auto",
            settings=settings,
        )
        assert decision.effect == "allow", (command, decision.code, decision.reason)

    for command in (
        "echo hi > /tmp/x",
        "cat .env",
        "sudo -n docker exec app sh -c 'rm -rf /data'",
    ):
        decision = evaluate_tool_call(
            tool,
            {"command": command},
            permission_mode="auto",
            settings=settings,
        )
        assert decision.effect == "ask", (command, decision.code, decision.reason)
