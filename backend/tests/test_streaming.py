from types import SimpleNamespace
import threading
import time

import pytest

import core.streaming as streaming
from core.streaming import (
    StreamAborted,
    StreamTimeout,
    create_model_turn,
)


def make_delta(*, content=None, reasoning=None, tool_calls=None):
    return SimpleNamespace(content=content, reasoning=reasoning, tool_calls=tool_calls)


def make_chunk(delta=None, *, finish_reason=None, usage=None):
    choices = [] if delta is None else [SimpleNamespace(delta=delta, finish_reason=finish_reason)]
    return SimpleNamespace(choices=choices, usage=usage)


class FakeStream:
    def __init__(self, chunks):
        self.chunks = list(chunks)
        self.closed = False

    def __iter__(self):
        yield from self.chunks

    def close(self):
        self.closed = True


def make_client(stream):
    client = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=lambda **kwargs: stream),
        )
    )
    return client


def test_stream_assembles_content_reasoning_tool_calls_and_usage() -> None:
    stream = FakeStream(
        [
            make_chunk(make_delta(content="")),
            make_chunk(make_delta(reasoning="先检查")),
            make_chunk(make_delta(reasoning="磁盘。")),
            make_chunk(make_delta(content="磁盘")),
            make_chunk(make_delta(content="正常。")),
            make_chunk(
                make_delta(
                    tool_calls=[
                        SimpleNamespace(
                            index=0,
                            id="call_1",
                            function=SimpleNamespace(
                                name="check_disk_usage", arguments='{"host": "xin'
                            ),
                        )
                    ]
                )
            ),
            make_chunk(
                make_delta(
                    tool_calls=[
                        SimpleNamespace(
                            index=0,
                            id=None,
                            function=SimpleNamespace(name=None, arguments='jiapo"}'),
                        )
                    ]
                ),
                finish_reason="tool_calls",
            ),
            make_chunk(
                usage=SimpleNamespace(prompt_tokens=10, completion_tokens=20, total_tokens=30)
            ),
        ]
    )
    content_snapshots = []
    reasoning_snapshots = []

    turn = create_model_turn(
        make_client(stream),
        {"model": "test"},
        on_content=content_snapshots.append,
        on_reasoning=reasoning_snapshots.append,
    )

    assert turn.content == "磁盘正常。"
    assert turn.tool_calls == [
        {
            "id": "call_1",
            "type": "function",
            "function": {
                "name": "check_disk_usage",
                "arguments": '{"host": "xinjiapo"}',
            },
        }
    ]
    assert turn.usage.total_tokens == 30
    assert turn.finish_reason == "tool_calls"
    assert turn.streamed is True
    assert content_snapshots[-1] == "磁盘正常。"
    assert reasoning_snapshots[-1] == "先检查磁盘。"
    assert stream.closed is True


def test_full_response_fallback_is_supported() -> None:
    response = SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(
                    content="直接回答",
                    tool_calls=[
                        SimpleNamespace(
                            id="call_2",
                            function=SimpleNamespace(name="x", arguments="{}"),
                        )
                    ],
                ),
                finish_reason="stop",
            )
        ],
        usage=None,
    )
    client = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=lambda **kwargs: response),
        )
    )

    turn = create_model_turn(client, {"model": "test"})

    assert turn.content == "直接回答"
    assert turn.tool_calls[0]["id"] == "call_2"
    assert turn.streamed is False


def test_stream_aborts_when_cancelled() -> None:
    stream = FakeStream([make_chunk(make_delta(content="a"))] * 5)
    client = make_client(stream)

    with pytest.raises(StreamAborted):
        create_model_turn(client, {"model": "test"}, should_stop=lambda: True)

    assert stream.closed is True


class BlockingStream:
    def __init__(self, first_chunk):
        self.first_chunk = first_chunk
        self.close_event = threading.Event()
        self.close_called = False
        self.sent = False

    def __iter__(self):
        return self

    def __next__(self):
        if not self.sent:
            self.sent = True
            return self.first_chunk
        self.close_event.wait(timeout=5)
        raise StopIteration

    def close(self):
        self.close_called = True
        self.close_event.set()


def test_stream_times_out_when_gateway_stops_sending(monkeypatch) -> None:
    monkeypatch.setattr(streaming, "STREAM_IDLE_TIMEOUT_SECONDS", 0.2)
    stream = BlockingStream(make_chunk(make_delta(content="已生成部分回答")))
    started = time.monotonic()

    with pytest.raises(StreamTimeout):
        create_model_turn(make_client(stream), {"model": "test"})

    assert stream.close_called is True
    assert time.monotonic() - started < 3


def test_stalled_stream_can_still_be_cancelled(monkeypatch) -> None:
    monkeypatch.setattr(streaming, "STREAM_IDLE_TIMEOUT_SECONDS", 5.0)
    stream = BlockingStream(make_chunk(make_delta(content="a")))
    started = time.monotonic()

    with pytest.raises(StreamAborted):
        create_model_turn(
            make_client(stream),
            {"model": "test"},
            should_stop=lambda: time.monotonic() - started > 0.1,
        )

    assert stream.close_called is True
    assert time.monotonic() - started < 3


def test_snapshot_writer_coalesces_and_flushes_on_close() -> None:
    from core.streaming import SnapshotWriter

    written = []
    writer = SnapshotWriter(lambda kind, text: written.append((kind, text)), interval=0.01)
    writer.submit("assistant_delta", "a")
    writer.submit("assistant_delta", "ab")
    writer.submit("assistant_thinking", "想")
    writer.close()

    assert ("assistant_delta", "ab") in written
    assert ("assistant_thinking", "想") in written


def test_graph_emits_streaming_events_through_snapshot_writer() -> None:
    from langgraph.checkpoint.memory import MemorySaver
    from fakes import FakeRepo

    from ops_agent.config import Settings
    from core.graph import build_agent_graph

    stream = FakeStream(
        [
            make_chunk(make_delta(reasoning="检查磁盘")),
            make_chunk(make_delta(content="磁盘")),
            make_chunk(make_delta(content="正常。")),
            make_chunk(usage=SimpleNamespace(prompt_tokens=5, completion_tokens=8, total_tokens=13)),
        ]
    )
    client = SimpleNamespace(
        chat=SimpleNamespace(
            completions=SimpleNamespace(create=lambda **kwargs: stream),
        )
    )
    repo = FakeRepo()
    graph = build_agent_graph(
        client=client,
        settings=Settings(
            base_url="https://llm.example/v1",
            api_key="test",
            model="test-model",
        ),
        tools={},
        repo=repo,
        checkpointer=MemorySaver(),
    )
    result = graph.invoke(
        {
            "messages": [
                {"role": "system", "content": "system"},
                {"role": "user", "content": "检查磁盘"},
            ],
            "steps": 0,
        },
        {"configurable": {"thread_id": "run-stream", "session_id": "session-1"}},
    )

    assert result["messages"][-1]["content"] == "磁盘正常。"
    kinds = [event.kind for event in repo.list_events("run-stream")]
    assert "assistant_thinking" in kinds
    assert "assistant_delta" in kinds
    deltas = [
        event.payload["content"]
        for event in repo.list_events("run-stream")
        if event.kind == "assistant_delta"
    ]
    assert deltas[-1] == "磁盘正常。"
    assert all("磁盘正常。".startswith(item) for item in deltas)


def test_parallel_tool_calls_fall_back_when_gateway_rejects() -> None:
    """不认 parallel_tool_calls 的网关：去掉该参数重试，并记住该模型。"""
    from types import SimpleNamespace

    import httpx
    from openai import BadRequestError

    from core.streaming import (
        create_model_turn,
        supports_parallel_tool_calls,
    )

    calls: list[dict] = []

    class _Completions:
        @staticmethod
        def create(**options):
            calls.append(options)
            if options.get("parallel_tool_calls"):
                raise BadRequestError(
                    "Unsupported parameter: 'parallel_tool_calls' is not supported",
                    response=httpx.Response(
                        400,
                        request=httpx.Request(
                            "POST", "https://llm.example/v1/chat/completions"
                        ),
                    ),
                    body=None,
                )
            return SimpleNamespace(
                choices=[
                    SimpleNamespace(
                        message=SimpleNamespace(
                            content="ok", reasoning_content=None, tool_calls=[]
                        )
                    )
                ],
                usage=None,
            )

    client = SimpleNamespace(
        chat=SimpleNamespace(completions=_Completions())
    )
    model = "gateway-no-parallel"
    turn = create_model_turn(
        client,
        {
            "model": model,
            "messages": [{"role": "user", "content": "hi"}],
            "tools": [],
            "parallel_tool_calls": True,
        },
    )

    assert turn.content == "ok"
    assert calls[0].get("parallel_tool_calls") is True
    assert calls[-1].get("parallel_tool_calls") is None
    assert supports_parallel_tool_calls(model) is False
