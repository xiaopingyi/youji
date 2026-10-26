import subprocess
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import MagicMock

from ops_agent.config import Settings
from core.loop import dispatch_tool_call, run_agent
from ops_agent.tools import Tool, build_ops_tools


def make_settings() -> Settings:
    return Settings(
        base_url="https://llm.example/v1",
        api_key="test-key",
        model="qwen3:4b",
        target_hosts=("xinjiapo",),
    )


def make_registry(runner=None):
    calls: list[dict] = []

    def default_runner(arguments, settings):
        calls.append(arguments)
        return "Filesystem Size Used Avail Use% Mounted on\n/dev/sda1 193G 29G 164G 16% /"

    tool = replace(
        build_ops_tools()["check_disk_usage"],
        runner=runner or default_runner,
    )
    return {"check_disk_usage": tool}, calls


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


def messages_of_call(client: MagicMock, index: int = -1) -> list[dict]:
    return client.chat.completions.create.call_args_list[index].kwargs["messages"]


def test_run_agent_filters_approval_required_and_client_tools() -> None:
    registry, _ = make_registry()
    registry["restart_service"] = Tool(
        name="restart_service",
        description="重启服务",
        parameters={"type": "object", "properties": {"host": {"type": "string"}}},
        runner=lambda arguments, settings: "restarted",
        requires_approval=True,
        read_only=False,
        destructive=True,
    )
    registry["client__echo"] = Tool(
        name="client__echo",
        description="客户端工具",
        parameters={"type": "object", "properties": {}},
        runner=lambda arguments, settings: "client",
        executor="client",
    )
    client = make_client(text_response("ok"))

    run_agent("你好", client=client, settings=make_settings(), tools=registry)

    names = [
        item["function"]["name"]
        for item in client.chat.completions.create.call_args.kwargs["tools"]
    ]
    assert names == ["check_disk_usage"]


def test_returns_direct_answer_without_tools() -> None:
    client = make_client(text_response("磁盘充足，无需处理。"))
    registry, _ = make_registry()

    answer = run_agent("磁盘怎么样？", client=client, settings=make_settings(), tools=registry)

    assert answer == "磁盘充足，无需处理。"
    assert client.chat.completions.create.call_count == 1
    kwargs = client.chat.completions.create.call_args.kwargs
    assert kwargs["model"] == "qwen3:4b"
    assert kwargs["temperature"] == 0
    assert kwargs["messages"][0]["role"] == "system"
    assert kwargs["messages"][1] == {"role": "user", "content": "磁盘怎么样？"}
    assert kwargs["tools"][0]["function"]["name"] == "check_disk_usage"


def test_executes_tool_and_feeds_result_back() -> None:
    client = make_client(
        tool_call_response(tool_call("call_1", "check_disk_usage", '{"host": "xinjiapo"}')),
        text_response("根分区已用 16%，剩余 164G。"),
    )
    registry, calls = make_registry()

    answer = run_agent("磁盘怎么样？", client=client, settings=make_settings(), tools=registry)

    assert answer == "根分区已用 16%，剩余 164G。"
    assert calls == [{"host": "xinjiapo"}]
    assert client.chat.completions.create.call_count == 2

    second_messages = messages_of_call(client)
    assistant = second_messages[-2]
    tool_message = second_messages[-1]
    assert assistant["role"] == "assistant"
    assert assistant["tool_calls"][0]["id"] == "call_1"
    assert tool_message["role"] == "tool"
    assert tool_message["tool_call_id"] == "call_1"
    assert "164G" in tool_message["content"]


def test_two_sequential_tool_cycles() -> None:
    client = make_client(
        tool_call_response(tool_call("call_1", "check_disk_usage", '{"host": "xinjiapo"}')),
        tool_call_response(tool_call("call_2", "check_disk_usage", '{"host": "xinjiapo"}')),
        text_response("第二次检查结果不变。"),
    )
    registry, calls = make_registry()

    answer = run_agent("再查一次", client=client, settings=make_settings(), tools=registry)

    assert answer == "第二次检查结果不变。"
    assert len(calls) == 2
    assert client.chat.completions.create.call_count == 3
    third_messages = messages_of_call(client)
    tool_messages = [m for m in third_messages if m.get("role") == "tool"]
    assert [m["tool_call_id"] for m in tool_messages] == ["call_1", "call_2"]


def test_unknown_tool_becomes_error_result() -> None:
    client = make_client(
        tool_call_response(tool_call("call_1", "no_such_tool", "{}")),
        text_response("我无法使用该工具。"),
    )
    registry, calls = make_registry()

    answer = run_agent("随便问问", client=client, settings=make_settings(), tools=registry)

    assert answer == "我无法使用该工具。"
    tool_message = messages_of_call(client)[-1]
    assert "未知工具" in tool_message["content"]
    assert calls == []


def test_invalid_json_arguments_become_error_result() -> None:
    client = make_client(
        tool_call_response(tool_call("call_1", "check_disk_usage", "{not-json")),
        text_response("好的。"),
    )
    registry, calls = make_registry()

    run_agent("磁盘怎么样？", client=client, settings=make_settings(), tools=registry)

    tool_message = messages_of_call(client)[-1]
    assert "JSON" in tool_message["content"]
    assert calls == []


def test_missing_arguments_become_error_result() -> None:
    client = make_client(
        tool_call_response(tool_call("call_1", "check_disk_usage", "{}")),
        text_response("需要主机参数。"),
    )
    registry, calls = make_registry()

    run_agent("磁盘怎么样？", client=client, settings=make_settings(), tools=registry)

    tool_message = messages_of_call(client)[-1]
    assert "缺少必填参数 host" in tool_message["content"]
    assert calls == []


def test_unauthorized_host_becomes_error_result() -> None:
    client = make_client(
        tool_call_response(tool_call("call_1", "check_disk_usage", '{"host": "prod-db"}')),
        text_response("该主机未授权。"),
    )
    registry, calls = make_registry()

    run_agent("查一下生产库", client=client, settings=make_settings(), tools=registry)

    tool_message = messages_of_call(client)[-1]
    assert "不在授权列表" in tool_message["content"]
    assert calls == []


def test_runner_exception_becomes_error_result() -> None:
    def broken_runner(arguments, settings):
        raise RuntimeError("boom")

    registry, _ = make_registry(runner=broken_runner)
    client = make_client(
        tool_call_response(tool_call("call_1", "check_disk_usage", '{"host": "xinjiapo"}')),
        text_response("工具执行失败。"),
    )

    answer = run_agent("磁盘怎么样？", client=client, settings=make_settings(), tools=registry)

    assert answer == "工具执行失败。"
    tool_message = messages_of_call(client)[-1]
    assert "执行失败" in tool_message["content"]


def test_timeout_becomes_error_result() -> None:
    def slow_runner(arguments, settings):
        raise subprocess.TimeoutExpired(cmd="ssh", timeout=15)

    registry, _ = make_registry(runner=slow_runner)
    client = make_client(
        tool_call_response(tool_call("call_1", "check_disk_usage", '{"host": "xinjiapo"}')),
        text_response("查询超时了。"),
    )

    run_agent("磁盘怎么样？", client=client, settings=make_settings(), tools=registry)

    tool_message = messages_of_call(client)[-1]
    assert "超时" in tool_message["content"]


def test_budget_exhausted_stops() -> None:
    repeated = [
        tool_call_response(tool_call(f"call_{i}", "check_disk_usage", '{"host": "xinjiapo"}'))
        for i in range(5)
    ]
    client = make_client(*repeated)
    registry, _ = make_registry()

    answer = run_agent(
        "磁盘怎么样？", client=client, settings=make_settings(), tools=registry, max_iterations=2
    )

    assert "预算" in answer
    assert client.chat.completions.create.call_count == 2


def test_dispatch_unknown_tool_returns_error_execution() -> None:
    registry, _ = make_registry()

    result = dispatch_tool_call("nope", "{}", tools=registry, settings=make_settings())

    assert result.ok is False
    assert "未知工具" in result.content


def test_deferred_tool_search_expands_visible_tools() -> None:
    calls: list[dict] = []

    def echo_runner(arguments, settings):
        calls.append(dict(arguments))
        return '{"echo": "hi"}'

    registry = {}
    for index in range(10):
        name = f"builtin_{index}"
        registry[name] = Tool(
            name=name,
            description=f"内置能力 {index}",
            parameters={"type": "object", "properties": {}},
            runner=lambda arguments, settings: "ok",
        )
    registry["custom__echo"] = Tool(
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
    )
    client = make_client(
        tool_call_response(tool_call("s1", "search_tools", '{"query": "echo"}')),
        tool_call_response(tool_call("c1", "custom__echo", '{"msg": "hi"}')),
        text_response("回显成功"),
    )

    answer = run_agent("你好", client=client, settings=make_settings(), tools=registry)

    assert answer == "回显成功"
    assert calls == [{"msg": "hi"}]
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


def test_run_agent_stops_when_run_budget_is_exhausted() -> None:
    registry, calls = make_registry()
    client = make_client(
        tool_call_response(
            tool_call("call_1", "check_disk_usage", '{"host": "xinjiapo"}')
        )
    )
    events: list[tuple[str, dict]] = []
    answer = run_agent(
        "检查磁盘",
        client=client,
        settings=Settings(
            base_url="https://llm.example/v1",
            api_key="test-key",
            model="qwen3:4b",
            target_hosts=("xinjiapo",),
            run_max_total_tokens=1000,
        ),
        tools=registry,
        system_prompt="x" * 5000,
        on_event=lambda kind, payload: events.append((kind, payload)),
    )

    assert "运行预算" in answer
    assert client.chat.completions.create.call_count == 1
    assert calls == []
    assert any(kind == "budget_exceeded" for kind, _ in events)


def test_run_agent_reports_usage_cost() -> None:
    registry, _ = make_registry()
    client = make_client(text_response("ok"))
    captured: list[dict] = []
    run_agent(
        "你好",
        client=client,
        settings=Settings(
            base_url="https://llm.example/v1",
            api_key="test-key",
            model="qwen3:4b",
            target_hosts=("xinjiapo",),
            model_input_price_per_million=2.0,
            model_output_price_per_million=4.0,
        ),
        tools=registry,
        on_usage=captured.append,
    )

    assert captured
    assert captured[0]["cost_usd"] > 0
