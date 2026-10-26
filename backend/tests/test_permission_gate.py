from ops_agent.config import Settings
from core.policy.gate import evaluate_tool_call
from ops_agent.tools import Tool


def make_tool(name: str = "tool", **overrides) -> Tool:
    values = {
        "name": name,
        "description": "",
        "parameters": {"type": "object", "properties": {}},
        "runner": lambda arguments, settings: "",
    }
    values.update(overrides)
    return Tool(**values)


def test_meta_tool_is_always_allowed() -> None:
    tool = make_tool("search_tools", requires_approval=True)
    decision = evaluate_tool_call(tool, {}, permission_mode="always_ask")
    assert decision.effect == "allow"


def test_unreviewed_mcp_readonly_requires_approval() -> None:
    tool = make_tool(
        "mcp__fake__echo",
        source="mcp",
        read_only=False,
        destructive=True,
        requires_approval=True,
    )
    assert evaluate_tool_call(tool, {}, permission_mode="auto").effect == "ask"
    assert evaluate_tool_call(tool, {}, permission_mode="full").effect == "ask"


def test_explicitly_reviewed_mcp_readonly_runs_without_approval() -> None:
    tool = make_tool(
        "mcp__fake__echo",
        source="mcp",
        read_only=True,
        destructive=False,
        requires_approval=False,
    )
    assert evaluate_tool_call(tool, {}, permission_mode="auto").effect == "allow"
    assert evaluate_tool_call(tool, {}, permission_mode="full").effect == "allow"


def test_custom_http_write_requires_approval_even_in_full_mode() -> None:
    tool = make_tool(
        "custom__deploy",
        source="custom_http",
        read_only=False,
        destructive=True,
        requires_approval=True,
    )
    assert evaluate_tool_call(tool, {}, permission_mode="full").effect == "ask"


def test_builtin_full_mode_keeps_existing_semantics() -> None:
    restart = make_tool(
        "restart_service",
        read_only=False,
        destructive=True,
        requires_approval=True,
    )
    assert evaluate_tool_call(restart, {}, permission_mode="full").effect == "allow"

    workspace_shell = make_tool(
        "workspace_shell",
        read_only=False,
        destructive=True,
        requires_approval=True,
        always_ask=True,
        always_ask_code="workspace_shell",
        always_ask_reason="本地命令始终需要审批",
    )
    assert evaluate_tool_call(workspace_shell, {}, permission_mode="full").effect == "ask"

    from ops_agent.tools import build_run_shell_tool

    dangerous_shell = build_run_shell_tool()
    decision = evaluate_tool_call(
        dangerous_shell,
        {"command": "rm -rf /"},
        permission_mode="full",
    )
    assert decision.effect == "ask"


def test_host_outside_allowlist_is_denied() -> None:
    tool = make_tool("check_disk_usage")
    settings = Settings.from_env({})
    decision = evaluate_tool_call(
        tool,
        {"host": "unknown-host"},
        permission_mode="auto",
        settings=settings,
    )
    assert decision.effect == "deny"
    assert decision.code == "host_not_allowed"


def test_unattended_run_never_waits_for_approval() -> None:
    write_tool = make_tool(
        "restart_service",
        read_only=False,
        requires_approval=True,
    )
    decision = evaluate_tool_call(
        write_tool,
        {},
        permission_mode="auto",
        unattended=True,
    )
    assert decision.effect == "deny"
    assert decision.code == "unattended_unsafe_tool"

    always_ask_readonly = make_tool("check_disk_usage")
    decision = evaluate_tool_call(
        always_ask_readonly,
        {},
        permission_mode="always_ask",
        unattended=True,
    )
    assert decision.effect == "deny"
    assert decision.code == "unattended_approval"

    readonly = make_tool("check_disk_usage")
    assert (
        evaluate_tool_call(
            readonly,
            {},
            permission_mode="auto",
            unattended=True,
        ).effect
        == "allow"
    )
