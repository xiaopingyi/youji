import json
from dataclasses import replace
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock

from langgraph.checkpoint.memory import MemorySaver

from fakes import FakeRepo, _now

from ops_agent.config import Settings
from core.executor import execute_run
from core.graph import _execute_approved
from core.tools.registry import build_core_tools
from core.tools.types import ASK_USER_QUESTION_TOOL
from ops_agent.tools import Tool, build_ops_tools

DEMO_ARGS = '{"host": "xinjiapo", "service": "ops-agent-demo.service"}'


def make_settings() -> Settings:
    return Settings(
        base_url="https://llm.example/v1",
        api_key="test-key",
        model="qwen3:4b",
        target_hosts=("xinjiapo",),
        restartable_services=("ops-agent-demo.service",),
    )


def make_registry(runner=None):
    calls: list[dict] = []

    def default_runner(arguments, settings):
        calls.append(dict(arguments))
        return "restarted; active"

    tools = {
        "restart_service": replace(
            build_ops_tools()["restart_service"],
            runner=runner or default_runner,
        )
    }
    return tools, calls


def make_deferred_registry():
    calls: list[dict] = []

    def echo_runner(arguments, settings):
        calls.append(dict(arguments))
        return '{"echo": "hi"}'

    tools = {
        "check_disk_usage": Tool(
            name="check_disk_usage",
            description="检查磁盘",
            parameters={"type": "object", "properties": {"host": {"type": "string"}}},
            runner=lambda arguments, settings: "ok",
        ),
        "check_service_status": Tool(
            name="check_service_status",
            description="检查服务",
            parameters={"type": "object", "properties": {"host": {"type": "string"}}},
            runner=lambda arguments, settings: "ok",
        ),
        "list_running_services": Tool(
            name="list_running_services",
            description="列出运行服务",
            parameters={"type": "object", "properties": {"host": {"type": "string"}}},
            runner=lambda arguments, settings: "ok",
        ),
        "restart_service": Tool(
            name="restart_service",
            description="重启服务",
            parameters={"type": "object", "properties": {"host": {"type": "string"}}},
            runner=lambda arguments, settings: "ok",
            requires_approval=True,
        ),
        "custom__echo": Tool(
            name="custom__echo",
            description="回显文本",
            parameters={
                "type": "object",
                "properties": {"msg": {"type": "string"}},
                "required": ["msg"],
            },
            runner=echo_runner,
            source="custom_http",
            defer_loading=True,
        ),
    }
    for index in range(6):
        name = f"custom__extra_{index}"
        tools[name] = Tool(
            name=name,
            description=f"外部扩展能力 {index}",
            parameters={"type": "object", "properties": {}},
            runner=lambda arguments, settings: "ok",
            source="custom_http",
            defer_loading=True,
        )
    return tools, calls


def tool_call(call_id: str, name: str, arguments: str) -> SimpleNamespace:
    return SimpleNamespace(id=call_id, function=SimpleNamespace(name=name, arguments=arguments))


def tool_call_response(*calls: SimpleNamespace) -> SimpleNamespace:
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=None, tool_calls=list(calls)))]
    )


def text_response(text: str) -> SimpleNamespace:
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=text, tool_calls=None))]
    )


def make_client(*responses) -> MagicMock:
    client = MagicMock()
    client.chat.completions.create.side_effect = list(responses)
    return client


def prepare_run(repo: FakeRepo):
    session = repo.create_session("审批测试")
    run = repo.create_run(session.id, "帮我重启演示服务")
    run.status = "running"
    return session, run


def run_executor(
    run, repo, client, tools, checkpointer, *, permission_mode: str = "auto"
) -> None:
    execute_run(
        run.id,
        repo=repo,
        settings=make_settings(),
        client=client,
        tools=tools,
        checkpointer=checkpointer,
        permission_mode=permission_mode,
    )


def test_update_plan_emits_plan_event_without_tool_step() -> None:
    repo = FakeRepo()
    session = repo.create_session("待办事件")
    run = repo.create_run(session.id, "做三件事")
    run.status = "running"
    tools, calls = make_deferred_registry()
    tools["update_plan"] = Tool(
        name="update_plan",
        description="更新待办",
        parameters={"type": "object", "properties": {}},
        runner=lambda arguments, settings: "ok",
    )
    client = make_client(
        SimpleNamespace(
            choices=[
                SimpleNamespace(
                    message=SimpleNamespace(
                        content="我先列个计划。",
                        reasoning_content="先规划。",
                        tool_calls=[
                            tool_call(
                                "p1",
                                "update_plan",
                                '{"items": [{"title": "列出账号", "status": "completed"}, {"title": "输入时长", "status": "in_progress"}, {"title": "确认执行", "status": "pending"}]}',
                            )
                        ],
                    )
                )
            ]
        ),
        text_response("完成"),
    )

    run_executor(run, repo, client, tools, MemorySaver())

    events = repo.list_events(run.id)
    plans = [event for event in events if event.kind == "plan_updated"]
    assert len(plans) == 1
    assert [item["status"] for item in plans[0].payload["items"]] == [
        "completed",
        "in_progress",
        "pending",
    ]
    assert not [
        event
        for event in events
        if event.kind == "agent_step"
        and "update_plan" in event.payload.get("tools", [])
    ]


def test_graph_emits_agent_step_with_narration_and_tools() -> None:
    repo = FakeRepo()
    session = repo.create_session("步骤事件")
    run = repo.create_run(session.id, "检查磁盘")
    run.status = "running"
    tools, calls = make_deferred_registry()
    client = make_client(
        SimpleNamespace(
            choices=[
                SimpleNamespace(
                    message=SimpleNamespace(
                        content="我先检查磁盘，再给出结论。",
                        reasoning_content="需要先获取真实数据。",
                        tool_calls=[
                            tool_call(
                                "c1",
                                "check_disk_usage",
                                '{"host": "xinjiapo"}',
                            )
                        ],
                    )
                )
            ]
        ),
        text_response("磁盘空间充足。"),
    )

    run_executor(run, repo, client, tools, MemorySaver())

    steps = [event for event in repo.list_events(run.id) if event.kind == "agent_step"]
    assert len(steps) == 1
    assert steps[0].payload["narration"] == "我先检查磁盘，再给出结论。"
    assert steps[0].payload["tools"] == ["check_disk_usage"]
    assert steps[0].payload["reasoning_chars"] == len("需要先获取真实数据。")
    assert steps[0].payload["elapsed_ms"] >= 0


def test_deferred_tool_search_loads_tool_for_next_turn() -> None:
    repo = FakeRepo()
    session = repo.create_session("工具检索")
    run = repo.create_run(session.id, "你好")
    run.status = "running"
    tools, calls = make_deferred_registry()
    client = make_client(
        tool_call_response(tool_call("s1", "search_tools", '{"query": "echo", "top_k": 3}')),
        tool_call_response(tool_call("c1", "custom__echo", '{"msg": "hi"}')),
        text_response("回显成功"),
    )

    run_executor(run, repo, client, tools, MemorySaver())

    assert repo.get_run(run.id).status == "succeeded"
    assert calls == [{"msg": "hi"}]
    assert client.chat.completions.create.call_count == 3
    first_tools = {
        schema["function"]["name"]
        for schema in client.chat.completions.create.call_args_list[0].kwargs["tools"]
    }
    second_tools = {
        schema["function"]["name"]
        for schema in client.chat.completions.create.call_args_list[1].kwargs["tools"]
    }
    assert "search_tools" in first_tools
    assert "custom__echo" not in first_tools
    assert "custom__echo" in second_tools
    events = repo.list_events(run.id)
    assert any(
        event.kind == "tool_call" and event.payload["name"] == "custom__echo"
        for event in events
    )
    assert repo.list_messages(session.id)[-1].content == "回显成功"


def test_gated_tool_suspends_for_approval() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools, calls = make_registry()
    client = make_client(
        tool_call_response(tool_call("c1", "restart_service", DEMO_ARGS)),
        text_response("已重启"),
    )

    run_executor(run, repo, client, tools, MemorySaver())

    assert repo.get_run(run.id).status == "waiting_approval"
    approvals = repo.list_approvals(run.id)
    assert len(approvals) == 1
    assert approvals[0].status == "pending"
    assert approvals[0].arguments == {"host": "xinjiapo", "service": "ops-agent-demo.service"}
    assert calls == []
    kinds = [e.kind for e in repo.list_events(run.id)]
    assert "approval_required" in kinds
    assert client.chat.completions.create.call_count == 1


def test_suspension_precreates_approvals_for_all_calls_in_turn() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools, calls = make_registry()
    client = make_client(
        tool_call_response(
            tool_call("c1", "restart_service", DEMO_ARGS),
            tool_call("c2", "restart_service", DEMO_ARGS),
        ),
        text_response("已处理"),
    )

    run_executor(run, repo, client, tools, MemorySaver())

    assert repo.get_run(run.id).status == "waiting_approval"
    approvals = repo.list_approvals(run.id)
    assert len(approvals) == 2
    assert {item.status for item in approvals} == {"pending"}
    events = [e for e in repo.list_events(run.id) if e.kind == "approval_required"]
    assert len(events) == 2
    assert calls == []


def test_approved_resumes_and_executes_once() -> None:
    repo = FakeRepo()
    session, run = prepare_run(repo)
    tools, calls = make_registry()
    client = make_client(
        tool_call_response(tool_call("c1", "restart_service", DEMO_ARGS)),
        text_response("服务已重启，结果 active。"),
    )
    checkpointer = MemorySaver()

    run_executor(run, repo, client, tools, checkpointer)
    approval = repo.list_approvals(run.id)[0]
    outcome, _ = repo.decide_approval(approval.id, decision="approved", decided_by="tester")
    assert outcome == "ok"
    assert repo.get_run(run.id).status == "queued"

    repo.get_run(run.id).status = "running"  # 模拟 Worker 再次认领
    run_executor(run, repo, client, tools, checkpointer)

    assert repo.get_run(run.id).status == "succeeded"
    assert calls == [{"host": "xinjiapo", "service": "ops-agent-demo.service"}]
    assert repo.get_approval(approval.id).status == "executed"
    assert client.chat.completions.create.call_count == 2
    assert repo.list_messages(session.id)[-1].content == "服务已重启，结果 active。"


def test_rejected_tool_not_executed() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools, calls = make_registry()
    client = make_client(
        tool_call_response(tool_call("c1", "restart_service", DEMO_ARGS)),
        text_response("好的，未执行重启。"),
    )
    checkpointer = MemorySaver()

    run_executor(run, repo, client, tools, checkpointer)
    approval = repo.list_approvals(run.id)[0]
    repo.decide_approval(approval.id, decision="rejected", decided_by="tester")
    repo.get_run(run.id).status = "running"
    run_executor(run, repo, client, tools, checkpointer)

    assert repo.get_run(run.id).status == "succeeded"
    assert calls == []
    results = [e for e in repo.list_events(run.id) if e.kind == "tool_result"]
    assert any("拒绝" in e.payload["content"] for e in results)


def test_execute_approved_is_idempotent() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools, calls = make_registry()
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="c1",
        tool_name="restart_service",
        arguments={"host": "xinjiapo", "service": "ops-agent-demo.service"},
        summary="重启演示服务",
    )
    repo.decide_approval(approval.id, decision="approved", decided_by="tester")
    call = {"id": "c1", "function": {"name": "restart_service", "arguments": DEMO_ARGS}}
    tool = tools["restart_service"]
    decision = {"approval_id": approval.id, "decision": "approved"}

    first = _execute_approved(call, tool, decision, repo=repo, settings=make_settings())
    second = _execute_approved(call, tool, decision, repo=repo, settings=make_settings())

    assert first.ok and second.ok
    assert len(calls) == 1
    assert "历史结果" in second.content


def test_non_restartable_service_rejected_without_approval() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools, calls = make_registry()
    client = make_client(
        tool_call_response(
            tool_call("c1", "restart_service", '{"host": "xinjiapo", "service": "mysql"}')
        ),
        text_response("该服务不在授权列表，未执行。"),
    )

    run_executor(run, repo, client, tools, MemorySaver())

    assert repo.get_run(run.id).status == "succeeded"
    assert repo.list_approvals(run.id) == []
    assert calls == []
    results = [e for e in repo.list_events(run.id) if e.kind == "tool_result"]
    assert any("不在可重启列表" in e.payload["content"] for e in results)


def test_expired_approval_cannot_be_decided() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools, _ = make_registry()
    client = make_client(
        tool_call_response(tool_call("c1", "restart_service", DEMO_ARGS)), text_response("x")
    )

    run_executor(run, repo, client, tools, MemorySaver())
    approval = repo.list_approvals(run.id)[0]
    approval.expires_at = _now() - timedelta(minutes=1)

    outcome, _ = repo.decide_approval(approval.id, decision="approved", decided_by="tester")
    assert outcome == "expired"


def test_execution_failure_recorded_and_reported() -> None:
    def broken_runner(arguments, settings):
        raise RuntimeError("ssh failed")

    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools, calls = make_registry(runner=broken_runner)
    client = make_client(
        tool_call_response(tool_call("c1", "restart_service", DEMO_ARGS)),
        text_response("重启失败，需要人工检查。"),
    )
    checkpointer = MemorySaver()

    run_executor(run, repo, client, tools, checkpointer)
    approval = repo.list_approvals(run.id)[0]
    repo.decide_approval(approval.id, decision="approved", decided_by="tester")
    repo.get_run(run.id).status = "running"
    run_executor(run, repo, client, tools, checkpointer)

    assert repo.get_approval(approval.id).status == "failed"
    assert repo.get_run(run.id).status == "succeeded"
    results = [
        e for e in repo.list_events(run.id) if e.kind == "tool_result" and e.payload["id"] == "c1"
    ]
    assert any("执行失败" in e.payload["content"] for e in results)


def test_cancel_waiting_approval_rejects_pending() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools, calls = make_registry()
    client = make_client(
        tool_call_response(tool_call("c1", "restart_service", DEMO_ARGS)), text_response("x")
    )

    run_executor(run, repo, client, tools, MemorySaver())
    approval = repo.list_approvals(run.id)[0]

    status = repo.request_cancel(run.id)

    assert status == "cancelled"
    assert repo.get_approval(approval.id).status == "rejected"
    assert calls == []


def test_full_permission_mode_skips_approval() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools, calls = make_registry()
    client = make_client(
        tool_call_response(tool_call("c1", "restart_service", DEMO_ARGS)),
        text_response("已在完全访问模式下重启"),
    )

    run_executor(run, repo, client, tools, MemorySaver(), permission_mode="full")

    assert repo.get_run(run.id).status == "succeeded"
    assert repo.list_approvals(run.id) == []
    assert calls == [{"host": "xinjiapo", "service": "ops-agent-demo.service"}]


def test_full_mode_still_requires_approval_for_unreviewed_mcp_write() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    calls: list[dict] = []

    def runner(arguments, settings):
        calls.append(dict(arguments))
        return "written"

    tools = {
        "mcp__fake__write": Tool(
            name="mcp__fake__write",
            description="未审核的 MCP 写工具",
            parameters={"type": "object", "properties": {}},
            runner=runner,
            source="mcp",
            read_only=False,
            destructive=True,
            requires_approval=True,
        )
    }
    client = make_client(
        tool_call_response(tool_call("c1", "mcp__fake__write", "{}")),
    )

    run_executor(run, repo, client, tools, MemorySaver(), permission_mode="full")

    assert repo.get_run(run.id).status == "waiting_approval"
    approvals = repo.list_approvals(run.id)
    assert len(approvals) == 1
    assert approvals[0].status == "pending"
    assert calls == []


def test_always_ask_requires_approval_for_readonly_tool() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    calls: list[dict] = []

    def runner(arguments, settings):
        calls.append(dict(arguments))
        return "ok"

    tools = {
        "read_only_check": Tool(
            name="read_only_check",
            description="只读检查",
            parameters={"type": "object", "properties": {}},
            runner=runner,
        )
    }
    client = make_client(
        tool_call_response(tool_call("c1", "read_only_check", "{}")),
        text_response("检查完成"),
    )
    checkpointer = MemorySaver()

    run_executor(
        run, repo, client, tools, checkpointer, permission_mode="always_ask"
    )

    assert repo.get_run(run.id).status == "waiting_approval"
    assert calls == []
    approval = repo.list_approvals(run.id)[0]
    repo.decide_approval(approval.id, decision="approved", decided_by="tester")
    repo.get_run(run.id).status = "running"
    run_executor(
        run, repo, client, tools, checkpointer, permission_mode="always_ask"
    )

    assert repo.get_run(run.id).status == "succeeded"
    assert calls == [{}]


def test_client_tool_suspends_and_resumes() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools = {
        "client__echo": Tool(
            name="client__echo",
            description="客户端回显",
            parameters={
                "type": "object",
                "properties": {"text": {"type": "string"}},
                "required": ["text"],
            },
            runner=lambda arguments, settings: (_ for _ in ()).throw(
                RuntimeError("not server")
            ),
            source="client",
            executor="client",
        )
    }
    client = make_client(
        tool_call_response(tool_call("c1", "client__echo", '{"text": "hello"}')),
        text_response("客户端工具返回 hello"),
    )
    checkpointer = MemorySaver()

    run_executor(run, repo, client, tools, checkpointer)

    assert repo.get_run(run.id).status == "waiting_client_tool"
    pending = repo.list_client_tool_calls(run.id)
    assert len(pending) == 1 and pending[0].status == "pending"
    assert any(
        event.kind == "client_tool_required" for event in repo.list_events(run.id)
    )

    finished = repo.finish_client_tool_call(
        run_id=run.id, call_id="c1", content="hello-client"
    )
    assert finished is not None
    repo.get_run(run.id).status = "running"
    run_executor(run, repo, client, tools, checkpointer)

    assert repo.get_run(run.id).status == "succeeded"
    tools_results = [
        event
        for event in repo.list_events(run.id)
        if event.kind == "tool_result" and event.payload.get("id") == "c1"
    ]
    assert tools_results[-1].payload["content"] == "hello-client"
    assert repo.list_messages(run.session_id)[-1].content == "客户端工具返回 hello"


def test_ask_user_question_suspends_and_resumes() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools = build_core_tools()
    payload = {
        "questions": [
            {
                "header": "处理方式",
                "question": "验证码识别要走哪条方案？",
                "options": [
                    {"label": "改 link.py（推荐）", "description": "指向本地模型"},
                    {"label": "先调参数", "description": "只放宽超时"},
                ],
            }
        ]
    }
    client = make_client(
        tool_call_response(
            tool_call(
                "q1",
                ASK_USER_QUESTION_TOOL,
                json.dumps(payload, ensure_ascii=False),
            )
        ),
        text_response("按你选的方案继续"),
    )
    checkpointer = MemorySaver()

    run_executor(run, repo, client, tools, checkpointer)

    assert repo.get_run(run.id).status == "waiting_client_tool"
    pending = repo.list_client_tool_calls(run.id)
    assert len(pending) == 1
    assert pending[0].tool_name == ASK_USER_QUESTION_TOOL
    required = next(
        event
        for event in repo.list_events(run.id)
        if event.kind == "client_tool_required"
    )
    assert required.payload["tool"] == ASK_USER_QUESTION_TOOL
    assert required.payload["arguments"]["questions"][0]["options"][1]["label"] == "先调参数"

    answer = "1. 验证码识别要走哪条方案？ -> 改 link.py（推荐）"
    finished = repo.finish_client_tool_call(
        run_id=run.id, call_id="q1", content=answer
    )
    assert finished is not None
    repo.get_run(run.id).status = "running"
    run_executor(run, repo, client, tools, checkpointer)

    assert repo.get_run(run.id).status == "succeeded"
    results = [
        event
        for event in repo.list_events(run.id)
        if event.kind == "tool_result" and event.payload.get("id") == "q1"
    ]
    assert results[-1].payload["content"] == answer
    assert repo.list_messages(run.session_id)[-1].content == "按你选的方案继续"


def test_client_tool_then_gated_tool_still_suspends_for_approval() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools, calls = make_registry()
    tools["client__echo"] = Tool(
        name="client__echo",
        description="客户端回显",
        parameters={
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        },
        runner=lambda arguments, settings: (_ for _ in ()).throw(
            RuntimeError("not server")
        ),
        source="client",
        executor="client",
    )
    client = make_client(
        tool_call_response(
            tool_call("c1", "client__echo", '{"text": "hello"}'),
            tool_call("c2", "restart_service", DEMO_ARGS),
        ),
        text_response("已重启"),
    )
    checkpointer = MemorySaver()

    run_executor(run, repo, client, tools, checkpointer)
    assert repo.get_run(run.id).status == "waiting_client_tool"

    repo.finish_client_tool_call(
        run_id=run.id, call_id="c1", content="hello-client"
    )
    repo.get_run(run.id).status = "running"
    run_executor(run, repo, client, tools, checkpointer)

    # 已经完成的客户端工具不能终止挂起处理，后面的写操作仍要进入审批
    assert repo.get_run(run.id).status == "waiting_approval"
    approvals = repo.list_approvals(run.id)
    assert len(approvals) == 1
    assert approvals[0].tool_name == "restart_service"
    assert calls == []


def test_subagent_runs_nested_and_reports_events() -> None:
    repo = FakeRepo()
    child = repo.create_agent(
        name="磁盘子智能体",
        description=None,
        draft_config={"tools": ["check_disk_usage"]},
    )
    version = repo.publish_agent(
        child.id,
        {
            "system_prompt": "你是磁盘检查子智能体。",
            "tools": ["check_disk_usage"],
            "model": "",
            "max_iterations": 3,
        },
    )
    assert version is not None
    session = repo.create_session("子智能体测试")
    run = repo.create_run(session.id, "派子智能体检查磁盘")
    run.status = "running"

    calls: list[dict] = []
    tools = {
        "dispatch_subagent": Tool(
            name="dispatch_subagent",
            description="派发子智能体",
            parameters={
                "type": "object",
                "properties": {
                    "agent_id": {"type": "string"},
                    "task": {"type": "string"},
                },
                "required": ["agent_id", "task"],
            },
            runner=lambda arguments, settings: "",
        ),
        "check_disk_usage": Tool(
            name="check_disk_usage",
            description="检查磁盘",
            parameters={
                "type": "object",
                "properties": {"host": {"type": "string"}},
                "required": ["host"],
            },
            runner=lambda arguments, settings: calls.append(dict(arguments)) or "磁盘正常",
        ),
    }
    client = make_client(
        tool_call_response(
            tool_call(
                "parent-call",
                "dispatch_subagent",
                f'{{"agent_id": "{child.id}", "task": "检查磁盘"}}',
            )
        ),
        tool_call_response(tool_call("child-call", "check_disk_usage", '{"host": "xinjiapo"}')),
        text_response("子智能体：磁盘正常"),
        text_response("父智能体：子智能体反馈磁盘正常"),
    )

    run_executor(run, repo, client, tools, MemorySaver())

    assert repo.get_run(run.id).status == "succeeded"
    assert calls == [{"host": "xinjiapo"}]
    events = repo.list_events(run.id)
    assert any(event.kind == "subagent_started" for event in events)
    assert any(event.kind == "subagent_finished" for event in events)
    child_tool_events = [
        event for event in events if event.kind == "tool_call"
        and event.payload.get("name") == "check_disk_usage"
    ]
    assert child_tool_events
    assert child_tool_events[0].payload["subagent"]["agent_id"] == child.id


def test_subagent_waits_for_approval_in_always_ask_mode() -> None:
    repo = FakeRepo()
    child = repo.create_agent(
        name="审批子智能体",
        description=None,
        draft_config={"tools": ["check_disk_usage"]},
    )
    repo.publish_agent(
        child.id,
        {
            "system_prompt": "你是子智能体。",
            "tools": ["check_disk_usage"],
            "model": "",
            "max_iterations": 3,
        },
    )
    session = repo.create_session("子智能体审批")
    run = repo.create_run(session.id, "派子智能体检查磁盘")
    run.status = "running"
    tools = {
        "dispatch_subagent": Tool(
            name="dispatch_subagent",
            description="派发子智能体",
            parameters={
                "type": "object",
                "properties": {
                    "agent_id": {"type": "string"},
                    "task": {"type": "string"},
                },
                "required": ["agent_id", "task"],
            },
            runner=lambda arguments, settings: "",
        ),
        "check_disk_usage": Tool(
            name="check_disk_usage",
            description="检查磁盘",
            parameters={
                "type": "object",
                "properties": {"host": {"type": "string"}},
                "required": ["host"],
            },
            runner=lambda arguments, settings: "ok",
        ),
    }
    client = make_client(
        tool_call_response(
            tool_call(
                "parent-call",
                "dispatch_subagent",
                f'{{"agent_id": "{child.id}", "task": "检查磁盘"}}',
            )
        ),
        tool_call_response(tool_call("child-call", "check_disk_usage", '{"host": "xinjiapo"}')),
        text_response("子智能体完成"),
        text_response("父智能体完成"),
    )
    checkpointer = MemorySaver()

    run_executor(
        run, repo, client, tools, checkpointer, permission_mode="always_ask"
    )

    assert repo.get_run(run.id).status == "waiting_approval"
    approval = repo.list_approvals(run.id)[0]
    assert approval.tool_name == "dispatch_subagent"
    repo.decide_approval(approval.id, decision="approved", decided_by="tester")
    repo.get_run(run.id).status = "running"
    run_executor(
        run, repo, client, tools, checkpointer, permission_mode="always_ask"
    )

    assert repo.get_run(run.id).status == "succeeded"
    assert repo.list_messages(session.id)[-1].content == "父智能体完成"


def test_stagnation_forces_summary_without_more_tools() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools = {
        "noop": Tool(
            name="noop",
            description="返回空结果",
            parameters={"type": "object", "properties": {}},
            runner=lambda arguments, settings: "",
        )
    }
    client = make_client(
        tool_call_response(tool_call("c1", "noop", "{}")),
        tool_call_response(tool_call("c2", "noop", "{}")),
        tool_call_response(tool_call("c3", "noop", "{}")),
        text_response("已确认的信息：当前没有更多可读取的数据。"),
    )

    run_executor(run, repo, client, tools, MemorySaver())

    assert repo.get_run(run.id).status == "succeeded"
    assert "已确认的信息" in (repo.get_run(run.id).answer or "")
    assert client.chat.completions.create.call_count == 4
    assert client.chat.completions.create.call_args_list[3].kwargs["tools"] == []


def test_previous_run_empty_results_do_not_force_summary() -> None:
    from core.graph import _stagnating

    history = [
        {"role": "user", "content": "上一轮问题"},
        {"role": "assistant", "content": "", "tool_calls": []},
        {"role": "tool", "content": "无输出"},
        {"role": "tool", "content": "permission denied"},
        {"role": "tool", "content": ""},
        {"role": "assistant", "content": "上一轮总结"},
        {"role": "user", "content": "我已经给权限了，继续上传"},
    ]
    assert _stagnating(history) is False

    current = [
        {"role": "user", "content": "继续"},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "c1"}]},
        {"role": "tool", "content": "无输出"},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "c2"}]},
        {"role": "tool", "content": "permission denied"},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "c3"}]},
        {"role": "tool", "content": ""},
    ]
    assert _stagnating(current) is True


def test_xml_tool_call_answer_falls_back_to_evidence_summary() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools = {
        "noop": Tool(
            name="noop",
            description="返回结果",
            parameters={"type": "object", "properties": {}},
            runner=lambda arguments, settings: "some result",
        )
    }
    client = make_client(
        tool_call_response(tool_call("c1", "noop", "{}")),
        text_response("<tool_call><function=noop></function></tool_call>"),
    )

    run_executor(run, repo, client, tools, MemorySaver())

    answer = repo.get_run(run.id).answer or ""
    assert answer.startswith("⚠️ 本次运行未生成最终结论")
    assert "排查结论（基于已执行的工具）" in answer
    assert "noop" in answer
    assert any(
        event.kind == "answer_incomplete"
        for event in repo.list_events(run.id)
    )


def test_empty_final_answer_retries_with_compact_conclusion() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    tools = {
        "noop": Tool(
            name="noop",
            description="返回结果",
            parameters={"type": "object", "properties": {}},
            runner=lambda arguments, settings: "some result",
        )
    }
    client = make_client(
        tool_call_response(tool_call("c1", "noop", "{}")),
        text_response(""),
        text_response("最终结论：一切正常。"),
    )

    run_executor(run, repo, client, tools, MemorySaver())

    assert repo.get_run(run.id).answer == "最终结论：一切正常。"
    events = repo.list_events(run.id)
    assert any(event.kind == "answer_retry" and event.payload.get("ok") for event in events)
    assert not any(event.kind == "answer_incomplete" for event in events)


def test_final_answer_is_redacted_before_persisting() -> None:
    """模型会复述工具输出里的凭据：落库/展示前必须脱敏一次。"""
    repo = FakeRepo()
    session, run = prepare_run(repo)
    tools = {
        "noop": Tool(
            name="noop",
            description="返回结果",
            parameters={"type": "object", "properties": {}},
            runner=lambda arguments, settings: "AWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP",
        )
    }
    client = make_client(
        tool_call_response(tool_call("c1", "noop", "{}")),
        text_response("读到的配置：AWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP"),
    )

    run_executor(run, repo, client, tools, MemorySaver())

    answer = repo.get_run(run.id).answer or ""
    assert "AKIAABCDEFGHIJKLMNOP" not in answer
    assert "AKIA***" in answer
    assert repo.list_messages(session.id)[-1].content == answer
    assert any(event.kind == "answer_redacted" for event in repo.list_events(run.id))


def test_background_subagent_dispatches_without_running_child_model() -> None:
    repo = FakeRepo()
    child = repo.create_agent(
        name="后台子智能体",
        description=None,
        draft_config={"tools": []},
    )
    repo.publish_agent(
        child.id,
        {
            "system_prompt": "你是后台子智能体。",
            "tools": [],
            "model": "",
            "max_iterations": 2,
        },
    )
    session = repo.create_session("后台委派")
    run = repo.create_run(session.id, "派一个后台任务")
    run.status = "running"
    tools = {
        "dispatch_subagent": Tool(
            name="dispatch_subagent",
            description="派发子智能体",
            parameters={
                "type": "object",
                "properties": {
                    "agent_id": {"type": "string"},
                    "task": {"type": "string"},
                    "background": {"type": "boolean"},
                },
                "required": ["agent_id", "task"],
            },
            runner=lambda arguments, settings: "",
        ),
        "check_subagent": Tool(
            name="check_subagent",
            description="查询子智能体",
            parameters={
                "type": "object",
                "properties": {"run_id": {"type": "string"}},
                "required": ["run_id"],
            },
            runner=lambda arguments, settings: "",
        ),
    }
    client = make_client(
        tool_call_response(
            tool_call(
                "parent-call",
                "dispatch_subagent",
                f'{{"agent_id": "{child.id}", "task": "后台检查", "background": true}}',
            )
        ),
        text_response("已派发后台任务"),
    )

    run_executor(run, repo, client, tools, MemorySaver())

    parent = repo.get_run(run.id)
    assert parent.status == "succeeded"
    assert parent.answer == "已派发后台任务"
    children = repo.list_child_runs(run.id)
    assert len(children) == 1
    assert children[0].status == "queued"
    assert children[0].parent_run_id == run.id
    assert client.chat.completions.create.call_count == 2
    assert any(
        event.kind == "subagent_dispatched" for event in repo.list_events(run.id)
    )


def test_task_state_is_always_used_for_system_prompt_and_state() -> None:
    repo = FakeRepo()
    session = repo.create_session("默认 TaskState 任务")
    run = repo.create_run(session.id, "只回复一句话")
    run.status = "running"
    client = make_client(text_response("ok"))

    execute_run(
        run.id,
        repo=repo,
        settings=make_settings(),
        client=client,
        tools={},
        checkpointer=MemorySaver(),
    )

    assert repo.get_run(run.id).status == "succeeded"
    request = client.chat.completions.create.call_args.kwargs
    system_prompt = request["messages"][0]["content"]
    assert "任务简报" in system_prompt
    assert "默认 TaskState 任务" in system_prompt
    assert repo.get_task_state(session.id) is not None
    assert repo.get_task_state(session.id) is not None


def test_plan_gate_blocks_write_before_plan_approved() -> None:
    repo = FakeRepo()
    session = repo.create_session("计划门禁")
    session.plan_approval = True
    run = repo.create_run(session.id, "先写再计划")
    run.status = "running"
    calls: list[dict] = []
    tools = {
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
            runner=lambda arguments, settings: calls.append(dict(arguments)) or "ok",
            read_only=False,
        )
    }
    client = make_client(
        tool_call_response(
            tool_call(
                "write-call",
                "restart_service",
                '{"host": "xinjiapo", "service": "nginx"}',
            )
        ),
        text_response("计划尚未批准，未执行写操作"),
    )

    run_executor(run, repo, client, tools, MemorySaver())

    assert calls == []
    assert repo.get_run(run.id).status == "succeeded"
    assert any(
        event.kind == "tool_result"
        and "计划尚未审批" in str(event.payload.get("content") or "")
        for event in repo.list_events(run.id)
    )


def test_plan_gate_waits_for_approval_then_marks_plan_approved() -> None:
    repo = FakeRepo()
    session = repo.create_session("计划审批")
    session.plan_approval = True
    run = repo.create_run(session.id, "先给计划")
    run.status = "running"
    tools = build_core_tools(repo=repo)
    tools["restart_service"] = Tool(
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
        runner=lambda arguments, settings: "ok",
        read_only=False,
    )
    client = make_client(
        tool_call_response(
            tool_call(
                "plan-call",
                "update_plan",
                '{"items": [{"title": "检查服务", "status": "in_progress"}]}',
            )
        ),
        text_response("计划已批准，可以继续"),
    )
    checkpointer = MemorySaver()

    run_executor(run, repo, client, tools, checkpointer)

    assert repo.get_run(run.id).status == "waiting_approval"
    approval = repo.list_approvals(run.id)[0]
    assert approval.tool_name == "update_plan"
    assert approval.summary.startswith("计划审批")
    assert repo.get_task_state(session.id).plan_approved is False

    repo.decide_approval(approval.id, decision="approved", decided_by="tester")
    repo.get_run(run.id).status = "running"
    run_executor(run, repo, client, tools, checkpointer)

    assert repo.get_run(run.id).status == "succeeded"
    assert repo.get_task_state(session.id).plan_approved is True


def test_complete_goal_marks_task_state_completed() -> None:
    repo = FakeRepo()
    session = repo.create_session("目标完成")
    session.goal_mode = True
    run = repo.create_run(session.id, "完成目标")
    run.status = "running"
    tools = build_core_tools(repo=repo)
    client = make_client(
        tool_call_response(
            tool_call(
                "goal-call",
                "complete_goal",
                '{"summary": "目标已完成", "evidence": "测试通过"}',
            )
        ),
        text_response("目标已完成"),
    )

    run_executor(run, repo, client, tools, MemorySaver())

    assert repo.get_run(run.id).status == "succeeded"
    state = repo.get_task_state(session.id)
    assert state.goal_status == "completed"
    assert state.summary == "目标已完成"
