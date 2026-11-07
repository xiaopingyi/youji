from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

from fastapi.testclient import TestClient
from langgraph.checkpoint.memory import MemorySaver

from fakes import FakeRepo, _now

from ops_agent.api import create_app
from ops_agent.config import Settings
from core.executor import execute_run
from core.leases import build_lease_scope, lease_matches
from core.mcp_client import (
    McpToolInfo,
    mcp_server_digest,
    mcp_tool_digest,
)
from core.secret_store import SecretBox
from ops_agent.tools import Tool

ARGS = '{"host": "xinjiapo", "service": "ops-agent-demo.service"}'


def make_settings() -> Settings:
    return Settings(
        base_url="https://llm.example/v1",
        api_key="test-key",
        model="qwen3:4b",
        target_hosts=("xinjiapo",),
        restartable_services=("ops-agent-demo.service",),
    )


def make_tools() -> tuple[dict[str, Tool], list[dict]]:
    calls: list[dict] = []

    def runner(arguments, settings):
        calls.append(dict(arguments))
        return "restarted; active"

    return (
        {
            "restart_service": Tool(
                name="restart_service",
                description="重启服务",
                parameters={
                    "type": "object",
                    "properties": {
                        "host": {"type": "string"},
                        "service": {"type": "string"},
                    },
                    "required": ["host", "service"],
                },
                runner=runner,
                requires_approval=True,
                read_only=False,
                destructive=True,
            )
        },
        calls,
    )


def tool_call(name: str = "restart_service", arguments: str = ARGS) -> SimpleNamespace:
    return SimpleNamespace(
        id="call-1",
        function=SimpleNamespace(name=name, arguments=arguments),
    )


def tool_response(*calls: SimpleNamespace) -> SimpleNamespace:
    return SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(content=None, tool_calls=list(calls))
            )
        ]
    )


def text_response(text: str) -> SimpleNamespace:
    return SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(content=text, tool_calls=None)
            )
        ]
    )


def make_client(*responses) -> MagicMock:
    client = MagicMock()
    client.chat.completions.create.side_effect = list(responses)
    return client


def prepare_run(repo: FakeRepo) -> tuple[SimpleNamespace, SimpleNamespace]:
    session = repo.create_session("租约测试")
    run = repo.create_run(session.id, "重启演示服务")
    run.status = "running"
    return session, run


def run_agent(
    run: SimpleNamespace,
    repo: FakeRepo,
    client: MagicMock,
    tools: dict[str, Tool],
    *,
    permission_mode: str = "auto",
    checkpointer=None,
) -> None:
    execute_run(
        run.id,
        repo=repo,
        settings=make_settings(),
        client=client,
        tools=tools,
        checkpointer=checkpointer or MemorySaver(),
        permission_mode=permission_mode,
    )


def test_lease_scope_scopes_mcp_and_exact_shell_commands() -> None:
    mcp_tool = Tool(
        name="mcp__fake__read",
        description="",
        parameters={"type": "object", "properties": {}},
        runner=lambda arguments, settings: "",
        source="mcp",
        config_digest="digest-a",
    )
    scope = build_lease_scope(mcp_tool, {}, permission_mode="auto")
    assert scope is not None
    assert scope["kind"] == "mcp_tool"
    assert scope["host"] is None
    assert scope["digest"] == "digest-a"
    assert lease_matches(scope, dict(scope))

    unbound_mcp = Tool(
        name="mcp__fake__read",
        description="",
        parameters={"type": "object", "properties": {}},
        runner=lambda arguments, settings: "",
        source="mcp",
    )
    assert build_lease_scope(unbound_mcp, {}, permission_mode="auto") is None

    shell = Tool(
        name="run_shell",
        description="",
        parameters={"type": "object", "properties": {}},
        runner=lambda arguments, settings: "",
        read_only=False,
        destructive=True,
    )
    shell_scope = build_lease_scope(
        shell, {"command": "ls -la", "host": "xinjiapo"}, permission_mode="full"
    )
    assert shell_scope is not None
    assert shell_scope["kind"] == "exact_command"
    assert lease_matches(
        shell_scope,
        build_lease_scope(
            shell, {"command": "ls -la", "host": "xinjiapo"}, permission_mode="full"
        ),
    )
    assert not lease_matches(
        shell_scope,
        build_lease_scope(
            shell, {"command": "ps aux", "host": "xinjiapo"}, permission_mode="full"
        ),
    )
    assert (
        build_lease_scope(
            shell, {"command": "docker rm -f app", "host": "xinjiapo"},
            permission_mode="full",
        )
        is None
    )
    assert (
        build_lease_scope(
            shell, {"command": "ls", "host": "xinjiapo"}, permission_mode="always_ask"
        )
        is None
    )

    workspace_shell = Tool(
        name="workspace_shell",
        description="",
        parameters={"type": "object", "properties": {}},
        runner=lambda arguments, settings: "",
        read_only=False,
        requires_approval=True,
    )
    assert build_lease_scope(workspace_shell, {}, permission_mode="full") is None
    assert (
        build_lease_scope(
            workspace_shell, {"command": "ls -la"}, permission_mode="full"
        )["kind"]
        == "exact_command"
    )
    assert (
        build_lease_scope(
            workspace_shell, {"command": "cat .env"}, permission_mode="full"
        )
        is None
    )


def test_mcp_schema_change_invalidates_existing_lease() -> None:
    repo = FakeRepo()
    session, run = prepare_run(repo)
    record = SimpleNamespace(
        id="server-1",
        name="fake",
        command="python",
        args=["server.py"],
        env_ciphertext=None,
        approval_mode="auto",
        allowed_tools=["read"],
        trust_readonly_annotations=True,
        timeout_seconds=30,
    )
    server_digest = mcp_server_digest(record)
    original_info = McpToolInfo(
        name="read",
        description="读取",
        input_schema={"type": "object", "properties": {"path": {"type": "string"}}},
        annotations={"readOnlyHint": True},
    )
    changed_info = McpToolInfo(
        name="read",
        description="读取",
        input_schema={
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "recursive": {"type": "boolean"},
            },
        },
        annotations={"readOnlyHint": True},
    )
    original_tool = Tool(
        name="mcp__fake__read",
        description="读取",
        parameters=original_info.input_schema,
        runner=lambda arguments, settings: "",
        source="mcp",
        config_digest=mcp_tool_digest(server_digest, original_info),
    )
    changed_tool = Tool(
        name="mcp__fake__read",
        description="读取",
        parameters=changed_info.input_schema,
        runner=lambda arguments, settings: "",
        source="mcp",
        config_digest=mcp_tool_digest(server_digest, changed_info),
    )
    original_scope = build_lease_scope(original_tool, {}, permission_mode="auto")
    changed_scope = build_lease_scope(changed_tool, {}, permission_mode="auto")
    assert original_scope is not None and changed_scope is not None
    assert original_scope["digest"] != changed_scope["digest"]

    repo.create_lease(
        session_id=session.id,
        run_id=run.id,
        approval_id=None,
        scope=original_scope,
        created_by="tester",
        minutes=30,
    )
    assert repo.find_active_lease(session.id, original_scope) is not None
    assert not lease_matches(original_scope, changed_scope)
    assert repo.find_active_lease(session.id, changed_scope) is None


def test_approved_lease_allows_same_tool_in_later_run() -> None:
    repo = FakeRepo()
    session, first_run = prepare_run(repo)
    tools, calls = make_tools()
    client = make_client(
        tool_response(tool_call()),
        text_response("已重启"),
        tool_response(tool_call()),
        text_response("再次重启完成"),
    )
    checkpointer = MemorySaver()

    run_agent(first_run, repo, client, tools, checkpointer=checkpointer)
    assert repo.get_run(first_run.id).status == "waiting_approval"
    approval = repo.list_approvals(first_run.id)[0]
    assert approval.lease_scope is not None

    outcome, _ = repo.decide_approval(
        approval.id, decision="approved", decided_by="tester", lease_minutes=30
    )
    assert outcome == "ok"
    lease = repo.get_lease_by_approval(approval.id)
    assert lease is not None
    assert lease.label.endswith("重启服务 ops-agent-demo.service")

    first_run.status = "running"  # 模拟 Worker 再次认领
    run_agent(first_run, repo, client, tools, checkpointer=checkpointer)
    assert repo.get_run(first_run.id).status == "succeeded", repo.get_run(
        first_run.id
    ).error
    assert len(calls) == 1

    second_run = repo.create_run(session.id, "再重启一次")
    second_run.status = "running"
    run_agent(second_run, repo, client, tools, checkpointer=checkpointer)

    assert repo.get_run(second_run.id).status == "succeeded"
    assert len(calls) == 2
    assert repo.list_approvals(second_run.id) == []
    # 首次审批恢复执行 + 第二次运行都命中了该租约。
    assert repo.get_lease(lease.id).use_count == 2


def test_revoked_or_expired_lease_stops_applying() -> None:
    repo = FakeRepo()
    session, run = prepare_run(repo)
    tools, _ = make_tools()
    scope = build_lease_scope(
        tools["restart_service"],
        {"host": "xinjiapo", "service": "ops-agent-demo.service"},
        permission_mode="auto",
    )
    lease = repo.create_lease(
        session_id=session.id,
        run_id=run.id,
        approval_id=None,
        scope=scope,
        created_by="tester",
        minutes=30,
    )
    assert repo.find_active_lease(session.id, scope) is not None

    repo.revoke_lease(session.id, lease.id, revoked_by="tester")
    assert repo.find_active_lease(session.id, scope) is None

    expired = repo.create_lease(
        session_id=session.id,
        run_id=run.id,
        approval_id=None,
        scope=scope,
        created_by="tester",
        minutes=30,
    )
    expired.expires_at = _now() - timedelta(minutes=1)
    assert repo.find_active_lease(session.id, scope) is None


def test_lease_api_create_list_and_revoke(tmp_path: Path) -> None:
    repo = FakeRepo()
    session = repo.create_session("租约 API")
    run = repo.create_run(session.id, "重启服务")
    run.status = "waiting_approval"
    scope = {
        "tool": "restart_service",
        "source": "builtin",
        "host": "xinjiapo",
        "resource": "ops-agent-demo.service",
        "kind": "service",
        "label": "xinjiapo · 重启服务 ops-agent-demo.service",
    }
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="call-1",
        tool_name="restart_service",
        arguments={"host": "xinjiapo", "service": "ops-agent-demo.service"},
        summary="重启服务",
        lease_scope=scope,
    )
    app = create_app(repo=repo, secret_box=SecretBox(tmp_path / "settings.key"))
    client = TestClient(app)

    decided = client.post(
        f"/api/approvals/{approval.id}/decision",
        json={"decision": "approved", "lease_minutes": 30},
    )
    assert decided.status_code == 200
    lease = decided.json()["lease"]
    assert lease is not None
    assert lease["label"] == scope["label"]

    listed = client.get(f"/api/sessions/{session.id}/leases").json()
    assert [item["id"] for item in listed] == [lease["id"]]

    revoked = client.delete(
        f"/api/sessions/{session.id}/leases/{lease['id']}"
    )
    assert revoked.status_code == 200
    assert client.get(f"/api/sessions/{session.id}/leases").json() == []


def test_lease_api_rejects_unsupported_scope(tmp_path: Path) -> None:
    repo = FakeRepo()
    session = repo.create_session("危险命令")
    run = repo.create_run(session.id, "删除根目录")
    run.status = "waiting_approval"
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="call-1",
        tool_name="workspace_shell",
        arguments={"command": "rm -rf /"},
        summary="危险命令",
    )
    app = create_app(repo=repo, secret_box=SecretBox(tmp_path / "settings.key"))
    client = TestClient(app)

    response = client.post(
        f"/api/approvals/{approval.id}/decision",
        json={"decision": "approved", "lease_minutes": 30},
    )
    assert response.status_code == 400
    assert "不支持授权租约" in response.json()["detail"]


def test_dangerous_shell_cannot_get_lease() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools = {
        "run_shell": Tool(
            name="run_shell",
            description="任意 Shell",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "command": {"type": "string"},
                },
                "required": ["host", "command"],
            },
            runner=lambda arguments, settings: "unexpected",
            requires_approval=True,
            read_only=False,
            destructive=True,
        )
    }
    client = make_client(
        tool_response(
            tool_call(
                "run_shell",
                '{"host": "xinjiapo", "command": "rm -rf /"}',
            )
        )
    )
    run_agent(run, repo, client, tools, permission_mode="full")

    assert repo.get_run(run.id).status == "failed"
    assert repo.list_approvals(run.id) == []
    assert repo.list_leases(run.session_id) == []
