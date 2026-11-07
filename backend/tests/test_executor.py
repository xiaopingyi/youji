from types import SimpleNamespace
from unittest.mock import MagicMock

from langgraph.checkpoint.memory import MemorySaver

from fakes import FakeRepo

from ops_agent.config import Settings
from core.executor import execute_run
from ops_agent.tools import Tool


def make_settings() -> Settings:
    return Settings(
        base_url="https://llm.example/v1",
        api_key="test-key",
        model="qwen3:4b",
        target_hosts=("xinjiapo",),
    )


def make_tools() -> dict[str, Tool]:
    return {
        "check_disk_usage": Tool(
            name="check_disk_usage",
            description="检查磁盘（只读）",
            parameters={
                "type": "object",
                "properties": {"host": {"type": "string"}},
                "required": ["host"],
            },
            runner=lambda arguments, settings: "disk 16% used",
        )
    }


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


def prepare_run(repo: FakeRepo) -> tuple[SimpleNamespace, SimpleNamespace]:
    session = repo.create_session("测试会话")
    repo.add_message(session.id, "user", "之前的问题")
    repo.add_message(session.id, "assistant", "之前的回答")
    run = repo.create_run(session.id, "磁盘还够吗？")
    run.status = "running"
    return session, run


def test_execute_run_success_records_events_and_answer() -> None:
    repo = FakeRepo()
    session, run = prepare_run(repo)
    client = make_client(
        tool_call_response(tool_call("call_1", "check_disk_usage", '{"host": "xinjiapo"}')),
        text_response("磁盘剩余 164G。"),
    )

    execute_run(
        run.id,
        repo=repo,
        settings=make_settings(),
        client=client,
        tools=make_tools(),
        checkpointer=MemorySaver(),
    )

    finished = repo.get_run(run.id)
    assert finished.status == "succeeded"
    assert finished.answer == "磁盘剩余 164G。"
    kinds = [e.kind for e in repo.list_events(run.id)]
    assert [kind for kind in kinds if kind != "context_usage"] == [
        "status",
        "agent_step",
        "tool_call",
        "tool_result",
        "answer",
        "status",
    ]
    assert "context_usage" in kinds

    roles = [m.role for m in repo.list_messages(session.id)]
    assert roles == ["user", "assistant", "user", "assistant"]
    assert repo.list_messages(session.id)[-1].content == "磁盘剩余 164G。"

    first_messages = client.chat.completions.create.call_args_list[0].kwargs["messages"]
    # messages 列表在循环中持续追加，断言前 4 条前缀即首次调用时的完整历史
    assert [m["role"] for m in first_messages[:4]] == ["system", "user", "assistant", "user"]
    assert first_messages[1]["content"] == "之前的问题"


def test_execute_run_cancel_before_model_call() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    run.cancel_requested = True
    client = make_client()

    execute_run(
        run.id,
        repo=repo,
        settings=make_settings(),
        client=client,
        tools=make_tools(),
        checkpointer=MemorySaver(),
    )

    assert repo.get_run(run.id).status == "cancelled"
    assert client.chat.completions.create.call_count == 0


def test_execute_run_failure_records_error_event() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    client = make_client()
    client.chat.completions.create.side_effect = RuntimeError("boom")

    execute_run(
        run.id,
        repo=repo,
        settings=make_settings(),
        client=client,
        tools=make_tools(),
        checkpointer=MemorySaver(),
    )

    finished = repo.get_run(run.id)
    assert finished.status == "failed"
    assert "boom" in finished.error
    kinds = [e.kind for e in repo.list_events(run.id)]
    assert kinds == ["status", "error", "status"]


def test_execute_run_friendly_model_unavailable_error() -> None:
    repo = FakeRepo()
    _, run = prepare_run(repo)
    client = make_client()
    client.chat.completions.create.side_effect = RuntimeError(
        "Error code: 503 - {'error': {'code': 'model_not_found', "
        "'message': '分组 玩具 下模型 deepseek 无可用渠道（distributor）'}}"
    )

    execute_run(
        run.id,
        repo=repo,
        settings=make_settings(),
        client=client,
        tools=make_tools(),
        checkpointer=MemorySaver(),
    )

    finished = repo.get_run(run.id)
    assert finished.status == "failed"
    assert "当前模型暂时不可用" in (finished.error or "")
    error_event = next(e for e in repo.list_events(run.id) if e.kind == "error")
    assert error_event.payload["model_unavailable"] is True
    assert "model_not_found" in error_event.payload["detail"]


def test_agent_version_controls_prompt_model_tools_and_budget() -> None:
    repo = FakeRepo()
    session = repo.create_session("智能体运行")
    agent = repo.create_agent(name="磁盘专家", description=None, draft_config={})
    version = repo.publish_agent(
        agent.id,
        {
            "system_prompt": "你是磁盘专家。",
            "prompt": None,
            "skills": [],
            "tools": ["check_disk_usage"],
            "model": "agent-model-x",
            "knowledge_scope": "public",
            "max_iterations": 1,
        },
    )
    run = repo.create_run(session.id, "磁盘怎么样", agent_version_id=version.id)
    run.status = "running"

    tools = make_tools()
    tools["check_service_status"] = Tool(
        name="check_service_status",
        description="查看服务状态",
        parameters={"type": "object", "properties": {"host": {"type": "string"}}, "required": ["host"]},
        runner=lambda arguments, settings: "active",
    )
    client = make_client(
        tool_call_response(tool_call("c1", "check_disk_usage", '{"host": "xinjiapo"}')),
        tool_call_response(tool_call("c2", "check_disk_usage", '{"host": "xinjiapo"}')),
    )

    execute_run(
        run.id,
        repo=repo,
        settings=make_settings(),
        client=client,
        tools=tools,
        checkpointer=MemorySaver(),
    )

    finished = repo.get_run(run.id)
    assert finished.status == "succeeded"
    assert "预算" in (finished.answer or "")

    first_kwargs = client.chat.completions.create.call_args_list[0].kwargs
    assert first_kwargs["model"] == "agent-model-x"
    assert first_kwargs["messages"][0]["content"].startswith("你是磁盘专家。")
    assert "当前授权的服务器别名" in first_kwargs["messages"][0]["content"]
    assert [item["function"]["name"] for item in first_kwargs["tools"]] == ["check_disk_usage"]


def make_agent_version(repo: FakeRepo, name: str, system_prompt: str, tools: list[str]):
    agent = repo.create_agent(name=name, description=None, draft_config={})
    return repo.publish_agent(
        agent.id,
        {
            "system_prompt": system_prompt,
            "prompt": None,
            "skills": [],
            "tools": tools,
            "model": "",
            "knowledge_scope": "public",
            "max_iterations": 8,
        },
    )


def test_attachment_text_is_injected_into_prompt() -> None:
    repo = FakeRepo()
    session = repo.create_session("附件会话")
    attachment = repo.create_attachment(
        session_id=session.id,
        filename="today.log",
        content_type="text/plain",
        size=20,
        storage_path=None,
        text_content="CHECKIN_OK 2026-10-19",
    )
    run = repo.create_run(
        session.id, "总结附件里的签到结果", attachment_ids=[attachment.id]
    )
    run.status = "running"
    client = make_client(text_response("附件显示签到成功。"))

    execute_run(
        run.id,
        repo=repo,
        settings=make_settings(),
        client=client,
        tools=make_tools(),
        checkpointer=MemorySaver(),
    )

    assert repo.get_run(run.id).status == "succeeded"
    messages = client.chat.completions.create.call_args.kwargs["messages"]
    user_message = next(item for item in messages if item["role"] == "user")
    assert "today.log" in user_message["content"]
    assert "CHECKIN_OK 2026-10-19" in user_message["content"]


def test_full_access_exposes_run_shell_and_gates_catastrophic_command() -> None:
    repo = FakeRepo()
    session = repo.create_session("完全访问测试")
    run = repo.create_run(session.id, "清理一下")
    run.status = "running"
    client = make_client(
        tool_call_response(
            tool_call(
                "call_danger",
                "run_shell",
                '{"host": "xinjiapo", "command": "rm -rf /"}',
            )
        )
    )

    execute_run(
        run.id,
        repo=repo,
        settings=make_settings(),
        client=client,
        tools=make_tools(),
        checkpointer=MemorySaver(),
        permission_mode="full",
    )

    finished = repo.get_run(run.id)
    assert finished.status == "failed"
    tool_names = [
        item["function"]["name"]
        for item in client.chat.completions.create.call_args.kwargs["tools"]
    ]
    assert "run_shell" in tool_names

    assert repo.list_approvals(run.id) == []
    denials = [
        event for event in repo.list_events(run.id)
        if event.kind == "permission_decision"
    ]
    assert denials
    assert denials[0].payload["code"] == "system_critical_delete"
