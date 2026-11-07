"""本地工作区的只读命令不再逐条审批，写操作仍然审批。"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

from agent_ext_workspace.tools import build_workspace_tools
from core.policy.gate import evaluate_tool_call


def _shell_tool(tmp_path: Path):
    workspace = SimpleNamespace(
        name="测试工作区", folders=[str(tmp_path)], instructions=None
    )
    return build_workspace_tools(workspace)["workspace_shell"]


def _decide(command: str, tmp_path: Path):
    return evaluate_tool_call(
        _shell_tool(tmp_path),
        {"command": command},
        permission_mode="full",
    )


def test_readonly_workspace_commands_are_allowed(tmp_path: Path) -> None:
    for command in (
        "oci --profile xinjiapo usage-api usage-summary request-summarized-usages --tenant-id ocid1.x",
        "oci --profile xinjiapo usage-api usage-summary --help 2>&1 | head -40",
        "which oci 2>/dev/null; ls /opt/homebrew/bin/oci; python3 -c \"import oci; print(oci.__version__)\"",
        "awk '/^\\[/{print $0}' ~/.oci/config",
        "grep -c error /var/log/syslog 2>/dev/null",
    ):
        decision = _decide(command, tmp_path)
        assert decision.effect == "allow", (command, decision.effect, decision.code)


def test_write_workspace_commands_still_ask(tmp_path: Path) -> None:
    for command in (
        "cat > /tmp/usg.json <<'EOF'\n{}\nEOF",
        "sed -i 's/a/b/' /tmp/x",
        "rm -rf /tmp/x",
        "sudo systemctl restart nginx",
        "python3 -c \"import os; os.system('rm -rf /tmp/x')\"",
        "oci compute instance terminate --instance-id x",
    ):
        decision = _decide(command, tmp_path)
        assert decision.effect == "ask", (command, decision.effect, decision.code)
