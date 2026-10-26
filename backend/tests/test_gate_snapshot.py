"""权限闸门决策黄金快照。

重构期间唯一不可漂移的是“同一个工具调用，在同一模式下得到同样的
allow / ask / deny、同样的 code 和同样的策略元数据”。
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from ops_agent.config import Settings
from core.policy.gate import evaluate_tool_call
from ops_agent.tools import Tool, build_registry, build_run_shell_tool
from agent_ext_workspace.tools import build_workspace_tools

FIXTURE = Path(__file__).parent / "fixtures" / "gate_decisions.json"


def _settings() -> Settings:
    return Settings(
        base_url="https://llm.example/v1",
        api_key="test-key",
        model="qwen3:4b",
        target_hosts=("web-1", "db-1"),
        restartable_services=("nginx",),
        command_allowed_roots=("/var/log",),
        command_policy={
            "revision": 3,
            "enforcement": "enforce",
            "strict": False,
            "enabled": True,
            "rules": [
                {
                    "id": "deny-backup",
                    "name": "保护备份目录",
                    "effect": "deny",
                    "reason": "备份目录只读",
                    "tools": ["run_command", "run_shell"],
                    "matcher": {"path_prefixes": ["/var/log/backup"]},
                    "host_scope": {},
                },
                {
                    "id": "ask-redis",
                    "name": "Redis 变更需复核",
                    "effect": "ask",
                    "reason": "Redis 变更需人工确认",
                    "tools": ["restart_service"],
                    "matcher": {"services": ["redis"]},
                    "host_scope": {},
                },
            ],
        },
    )


def _tools(tmp_path: Path) -> dict[str, Tool]:
    workspace = SimpleNamespace(
        folders=[str(tmp_path)], name="demo", instructions=None
    )
    tools = dict(build_registry())
    tools["run_shell"] = build_run_shell_tool()
    tools.update(build_workspace_tools(workspace))
    tools["custom_read"] = Tool(
        name="custom_read",
        description="自定义只读 HTTP 工具",
        parameters={"type": "object", "properties": {}},
        runner=lambda arguments, settings: "",
        source="custom_http",
    )
    tools["custom_write"] = Tool(
        name="custom_write",
        description="自定义写入 HTTP 工具",
        parameters={"type": "object", "properties": {}},
        runner=lambda arguments, settings: "",
        source="custom_http",
        read_only=False,
        destructive=True,
        requires_approval=True,
    )
    tools["mcp_read"] = Tool(
        name="mcp_read",
        description="MCP 只读工具",
        parameters={"type": "object", "properties": {}},
        runner=lambda arguments, settings: "",
        source="mcp",
    )
    tools["mcp_write"] = Tool(
        name="mcp_write",
        description="MCP 写入工具",
        parameters={"type": "object", "properties": {}},
        runner=lambda arguments, settings: "",
        source="mcp",
        read_only=False,
        destructive=True,
        requires_approval=True,
    )
    return tools


CASES: tuple[tuple[str, dict[str, Any]], ...] = (
    ("check_disk_usage", {"host": "web-1"}),
    ("check_disk_usage", {"host": "unknown-1"}),
    ("check_service_status", {"host": "web-1", "service": "nginx"}),
    ("check_service_status", {"host": "web-1", "service": "bad service"}),
    ("list_running_services", {"host": "web-1"}),
    ("run_diagnostic", {"host": "web-1", "check": "memory"}),
    ("run_command", {"host": "web-1", "command": "df -h /"}),
    ("run_command", {"host": "web-1", "command": "cat /var/log/backup/app.log"}),
    ("run_command", {"host": "web-1", "command": "cat /var/log/app.log | sh"}),
    ("run_shell", {"host": "web-1", "command": "echo ok"}),
    ("run_shell", {"host": "web-1", "command": "rm -rf /"}),
    ("run_shell", {"host": "web-1", "command": "cat /etc/shadow"}),
    ("run_shell", {"host": "web-1", "command": "cat /var/log/backup/app.log"}),
    ("restart_service", {"host": "web-1", "service": "nginx"}),
    ("restart_service", {"host": "web-1", "service": "redis"}),
    ("docker_ps", {"host": "web-1"}),
    (
        "docker_container_action",
        {"host": "web-1", "container": "app", "action": "restart"},
    ),
    ("k8s_get", {"host": "web-1"}),
    ("k8s_delete_pod", {"host": "web-1", "pod": "api-0"}),
    ("workspace_list", {}),
    ("workspace_write", {"path": "notes.txt", "content": "x"}),
    ("workspace_shell", {"command": "echo ok"}),
    ("client__echo", {"text": "hi"}),
    ("update_plan", {"items": [{"title": "step", "status": "pending"}]}),
    ("custom_read", {}),
    ("custom_write", {}),
    ("mcp_read", {}),
    ("mcp_write", {}),
)

CONTEXTS: tuple[tuple[str, dict[str, Any]], ...] = (
    ("auto", {"permission_mode": "auto"}),
    ("full", {"permission_mode": "full"}),
    ("always_ask", {"permission_mode": "always_ask"}),
    ("unattended_auto", {"permission_mode": "auto", "unattended": True}),
    ("unattended_full", {"permission_mode": "full", "unattended": True}),
)

LEASE_CONTEXTS: tuple[tuple[str, dict[str, Any]], ...] = (
    ("auto_leased", {"permission_mode": "auto", "lease_id": "lease-1"}),
    ("full_leased", {"permission_mode": "full", "lease_id": "lease-1"}),
)


def _entries(tmp_path: Path) -> list[dict[str, Any]]:
    tools = _tools(tmp_path)
    settings = _settings()
    entries: list[dict[str, Any]] = []
    for context_name, context in CONTEXTS + LEASE_CONTEXTS:
        for tool_name, arguments in CASES:
            decision = evaluate_tool_call(
                tools[tool_name],
                arguments,
                settings=settings,
                **context,
            )
            entries.append(
                {
                    "context": context_name,
                    "tool": tool_name,
                    "arguments": arguments,
                    "decision": decision.as_event(),
                }
            )
    for context_name, context in (
        ("auto_no_settings", {"permission_mode": "auto"}),
        ("full_no_settings", {"permission_mode": "full"}),
    ):
        for tool_name, arguments in CASES:
            decision = evaluate_tool_call(
                tools[tool_name],
                arguments,
                settings=None,
                **context,
            )
            entries.append(
                {
                    "context": context_name,
                    "tool": tool_name,
                    "arguments": arguments,
                    "decision": decision.as_event(),
                }
            )
    return entries


def test_gate_decisions_match_golden_snapshot(tmp_path: Path) -> None:
    entries = _entries(tmp_path)
    if os.environ.get("UPDATE_SNAPSHOTS") == "1":
        FIXTURE.parent.mkdir(parents=True, exist_ok=True)
        FIXTURE.write_text(
            json.dumps(entries, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        return
    expected = json.loads(FIXTURE.read_text(encoding="utf-8"))
    assert entries == expected
