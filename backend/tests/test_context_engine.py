from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock

from fakes import FakeRepo
from langgraph.checkpoint.memory import MemorySaver

from ops_agent.config import Settings
from core.context_engine import (
    build_session_context,
    fit_existing_messages,
    summarize_events,
)
from core.context_store import ContextStore
from core.context_tools import build_context_tools
from core.executor import execute_run
from ops_agent.tools import Tool


def event(
    event_id: int,
    kind: str,
    role: str,
    content: str = "",
    *,
    call_id: str | None = None,
    tool_name: str | None = None,
    payload: dict | None = None,
) -> SimpleNamespace:
    return SimpleNamespace(
        id=event_id,
        kind=kind,
        role=role,
        content=content,
        call_id=call_id,
        tool_name=tool_name,
        payload=payload or {},
        created_at=datetime.now(timezone.utc),
    )


def tool_call(call_id: str, name: str = "run_command") -> dict:
    return {
        "id": call_id,
        "type": "function",
        "function": {"name": name, "arguments": '{"host": "xinjiapo"}'},
    }


def test_session_projection_includes_tool_evidence_and_folds_old_refs() -> None:
    events = [
        event(1, "message", "user", "先查日志"),
        event(
            2,
            "tool_call",
            "assistant",
            payload={"tool_calls": [tool_call("c1")]},
        ),
        event(
            3,
            "tool_result",
            "tool",
            "旧日志：ERROR 磁盘已满",
            call_id="c1",
            tool_name="run_command",
            payload={"call_id": "c1", "ref": "ctx_old"},
        ),
        event(4, "message", "assistant", "已定位磁盘问题"),
        event(5, "message", "user", "看一下当前磁盘"),
        event(
            6,
            "tool_call",
            "assistant",
            payload={"tool_calls": [tool_call("c2")]},
        ),
        event(
            7,
            "tool_result",
            "tool",
            "最新日志预览",
            call_id="c2",
            tool_name="run_command",
            payload={"call_id": "c2", "ref": "ctx_new"},
        ),
    ]

    system, messages, fit = build_session_context(
        events,
        system_prompt="系统提示",
        question="现在够吗",
        tools={},
        max_tokens=20000,
        output_reserve_tokens=1000,
        keep_recent_turns=2,
        ref_loader=lambda ref: "完整日志：/var/log/app.log 已轮转" if ref == "ctx_new" else (_ for _ in ()).throw(ValueError("不应读取旧引用")),
    )

    assert system == "系统提示"
    assert [message["role"] for message in messages] == [
        "user",
        "assistant",
        "tool",
        "assistant",
        "user",
        "assistant",
        "tool",
        "user",
    ]
    old_tool = messages[2]
    assert "ctx_old" in old_tool["content"]
    assert "旧日志" not in old_tool["content"]
    assert "完整日志" in messages[6]["content"]
    assert fit.dropped_turns == 0
    assert fit.folded_results == 1


def test_budget_guard_drops_old_turns_and_keeps_tool_pairs() -> None:
    big = "日志行 " * 2000
    messages = [
        {"role": "system", "content": "系统提示"},
        {"role": "user", "content": "旧问题 " + big},
        {"role": "assistant", "content": "旧回答 " + big},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [tool_call("c1")],
        },
        {"role": "tool", "tool_call_id": "c1", "content": big},
        {"role": "assistant", "content": "旧结论"},
        {"role": "user", "content": "当前问题"},
    ]

    fit = fit_existing_messages(
        messages,
        tools={},
        max_tokens=2200,
        output_reserve_tokens=1000,
        keep_recent_turns=1,
    )

    assert fit.messages[0]["role"] == "system"
    assert fit.messages[-1]["content"] == "当前问题"
    assert fit.dropped_turns >= 1
    assert fit.trimmed is True
    for index, message in enumerate(fit.messages):
        if message.get("tool_calls"):
            expected = {call["id"] for call in message["tool_calls"]}
            found = set()
            cursor = index + 1
            while cursor < len(fit.messages) and fit.messages[cursor]["role"] == "tool":
                found.add(fit.messages[cursor]["tool_call_id"])
                cursor += 1
            assert expected <= found


def test_summarize_events_prefers_llm_and_falls_back() -> None:
    events = [
        event(1, "message", "user", "检查 embykeeper 日志"),
        event(2, "tool_result", "tool", "Permission denied", tool_name="run_command"),
    ]

    class Response:
        choices = [SimpleNamespace(message=SimpleNamespace(content="- 已确认：日志权限不足"))]

    class Client:
        class chat:
            class completions:
                @staticmethod
                def create(**kwargs):
                    return Response()

    class Settings:
        model = "summary-model"

    summary, method = summarize_events(events, client=Client(), settings=Settings())
    assert method == "llm"
    assert "权限不足" in summary

    class BrokenClient:
        class chat:
            class completions:
                @staticmethod
                def create(**kwargs):
                    raise RuntimeError("gateway down")

    summary, method = summarize_events(
        events, client=BrokenClient(), settings=Settings(), previous_summary="旧摘要"
    )
    assert method == "deterministic"
    assert "旧摘要" in summary
    assert "embykeeper" in summary


def test_context_store_archives_large_output_and_cleans_expired(tmp_path) -> None:
    repo = FakeRepo()
    store = ContextStore(repo, root=tmp_path / "refs", threshold_bytes=8192)
    content = "x" * 12000

    stored = store.archive(
        session_id="s1",
        run_id="r1",
        call_id="call_1",
        content=content,
        label="run_command",
    )
    assert stored.truncated is True
    assert stored.ref and stored.ref.startswith("ctx_")
    assert "中间省略" in stored.event_content
    assert store.read(stored.ref, session_id="s1") == content
    record = repo.get_context_ref(stored.ref)
    assert record is not None
    assert record.storage_path.endswith(".json.gz")

    small = store.archive(
        session_id="s1", run_id="r1", call_id="call_2", content="ok"
    )
    assert small.ref is None and small.truncated is False

    record.expires_at = datetime.now(timezone.utc) - timedelta(days=1)
    assert store.cleanup_expired() == 1
    assert repo.get_context_ref(stored.ref) is None
    assert not (tmp_path / "refs" / f"{stored.ref}.json.gz").exists()


def test_retention_redacts_old_tool_results_but_keeps_messages(tmp_path) -> None:
    repo = FakeRepo()
    repo.create_session("保留期测试")
    tool_event = repo.append_session_event(
        "sid",
        kind="tool_result",
        role="tool",
        content="旧工具输出",
        run_id="r1",
        call_id="c1",
    )
    user_event = repo.append_session_event(
        "sid",
        kind="message",
        role="user",
        content="必须永久保留的用户问题",
        run_id="r1",
    )
    old = datetime.now(timezone.utc) - timedelta(days=40)
    tool_event.created_at = old
    user_event.created_at = old

    store = ContextStore(repo, root=tmp_path / "refs", retention_days=30)
    assert store.cleanup_expired() == 1
    assert tool_event.content.startswith("[工具结果原文已超过保留期")
    assert tool_event.payload["retention_expired"] is True
    assert user_event.content == "必须永久保留的用户问题"


def test_capacity_limit_evicts_oldest_refs(tmp_path) -> None:
    repo = FakeRepo()
    store = ContextStore(
        repo,
        root=tmp_path / "refs",
        threshold_bytes=1024,
        max_total_bytes=5000,
    )
    first = store.archive(
        session_id="s1", run_id="r1", call_id="c1", content="A" * 2000
    )
    second = store.archive(
        session_id="s1", run_id="r1", call_id="c2", content="B" * 2000
    )
    assert repo.context_ref_total_bytes() == 4000

    store.max_total_bytes = 2500
    assert store.enforce_capacity() == 1
    assert repo.get_context_ref(first.ref) is None
    assert repo.get_context_ref(second.ref) is not None
    assert repo.context_ref_total_bytes() == 2000


def test_context_tools_read_ref_and_search_history(tmp_path) -> None:
    repo = FakeRepo()
    repo.create_session("测试")
    store = ContextStore(repo, root=tmp_path / "refs", threshold_bytes=1024)
    stored = store.archive(
        session_id="sid",
        run_id="r1",
        call_id="c1",
        content="A" * 2000 + "关键日志" + "B" * 2000,
        label="run_command",
    )
    repo.append_session_event(
        "sid",
        kind="message",
        role="user",
        content="之前问过 embykeeper 日志在哪里",
        run_id="r1",
    )
    repo.append_session_event(
        "sid",
        kind="message",
        role="user",
        content="当前问题 embykeeper 的最新提问",
        run_id="r2",
    )

    tools = build_context_tools(
        repo, store, "sid", has_history=True, has_refs=True, run_id="r2"
    )
    content = tools["read_context_ref"].runner(
        {"ref": stored.ref, "offset": 1990, "max_chars": 500}, None
    )
    assert "关键日志" in content
    assert "[ref=" in content

    result = tools["search_session_history"].runner({"query": "embykeeper"}, None)
    assert "之前问过" in result
    assert "最新提问" not in result
    assert "event" in result


def make_settings(**overrides) -> Settings:
    values = {
        "base_url": "https://llm.example/v1",
        "api_key": "test-key",
        "model": "qwen3:4b",
        "target_hosts": ("xinjiapo",),
        "context_max_tokens": 12000,
        "model_max_output_tokens": 4096,
    }
    values.update(overrides)
    return Settings(**values)


def text_response(text: str) -> SimpleNamespace:
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=text, tool_calls=None))]
    )


def tool_call_response(call_id: str, name: str = "check_disk_usage") -> SimpleNamespace:
    call = SimpleNamespace(
        id=call_id,
        function=SimpleNamespace(name=name, arguments='{"host": "xinjiapo"}'),
    )
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=None, tool_calls=[call]))]
    )


def make_client(*responses) -> MagicMock:
    client = MagicMock()
    client.chat.completions.create.side_effect = list(responses)
    return client


def disk_tool(output: str = "disk 16% used") -> dict[str, Tool]:
    return {
        "check_disk_usage": Tool(
            name="check_disk_usage",
            description="检查磁盘（只读）",
            parameters={
                "type": "object",
                "properties": {"host": {"type": "string"}},
                "required": ["host"],
            },
            runner=lambda arguments, settings: output,
        )
    }


def test_executor_compacts_old_history_and_records_checkpoint(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path / "data"))
    repo = FakeRepo()
    session = repo.create_session("压缩测试")
    for index in range(6):
        repo.add_message(session.id, "user", f"早期问题 {index} " + "x" * 900)
        repo.add_message(session.id, "assistant", f"早期回答 {index} " + "y" * 900)
    run = repo.create_run(session.id, "总结一下")
    run.status = "running"
    client = make_client(text_response("压缩后的摘要"), text_response("最终回答"))

    execute_run(
        run.id,
        repo=repo,
        settings=make_settings(context_max_tokens=2400, model_max_output_tokens=1000),
        client=client,
        tools={},
        checkpointer=MemorySaver(),
    )

    finished = repo.get_run(run.id)
    assert finished.status == "succeeded"
    assert finished.answer == "最终回答"
    compaction = repo.latest_compaction_event(session.id)
    assert compaction is not None
    assert compaction.content == "压缩后的摘要"
    assert compaction.payload["covers_through_event_id"] > 0
    assert compaction.payload["method"] == "llm"
    kinds = [event.kind for event in repo.list_events(run.id)]
    assert "context_compacting" in kinds
    assert kinds.index("context_compacting") < kinds.index("context_compacted")
    first_call = client.chat.completions.create.call_args_list[1].kwargs
    assert "[较早会话压缩摘要" in first_call["messages"][0]["content"]
    assert "压缩后的摘要" in first_call["messages"][0]["content"]


def test_executor_archives_large_tool_output_and_exposes_context_tools(
    tmp_path, monkeypatch
) -> None:
    monkeypatch.setenv("OPS_AGENT_DATA_DIR", str(tmp_path / "data"))
    repo = FakeRepo()
    session = repo.create_session("大输出测试")
    run = repo.create_run(session.id, "查看磁盘")
    run.status = "running"
    checkpoint = MemorySaver()
    big_output = "L" * 20000
    client = make_client(
        tool_call_response("call_big"),
        text_response("磁盘输出已存档。"),
        text_response("第二次回答。"),
    )

    execute_run(
        run.id,
        repo=repo,
        settings=make_settings(),
        client=client,
        tools=disk_tool(big_output),
        checkpointer=checkpoint,
    )

    assert repo.get_run(run.id).status == "succeeded"
    results = [
        event
        for event in repo.list_session_events(session.id)
        if event.kind == "tool_result"
    ]
    assert len(results) == 1
    ref = results[0].payload["ref"]
    assert ref and results[0].payload["truncated"] is True
    assert repo.get_context_ref(ref) is not None

    second_call = client.chat.completions.create.call_args_list[1].kwargs
    tool_messages = [
        message for message in second_call["messages"] if message["role"] == "tool"
    ]
    assert ref in tool_messages[0]["content"]
    assert len(tool_messages[0]["content"]) < len(big_output)
    second_tool_names = {item["function"]["name"] for item in second_call["tools"]}
    assert "read_context_ref" in second_tool_names

    second_run = repo.create_run(session.id, "那再看看别的")
    second_run.status = "running"
    execute_run(
        second_run.id,
        repo=repo,
        settings=make_settings(context_max_tokens=40000),
        client=client,
        tools=disk_tool(),
        checkpointer=MemorySaver(),
    )
    third_call = client.chat.completions.create.call_args_list[2].kwargs
    tool_names = {item["function"]["name"] for item in third_call["tools"]}
    assert {"read_context_ref", "search_session_history"} <= tool_names
    assert checkpoint.get_tuple({"configurable": {"thread_id": run.id}}) is None

