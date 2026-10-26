from types import SimpleNamespace

from langgraph.checkpoint.memory import MemorySaver
from fakes import FakeRepo

from core.budget import RunBudgetLimits, RunBudgetState
from ops_agent.config import Settings
from core.graph import build_agent_graph
from ops_agent.tools import Tool


def make_settings(**overrides) -> Settings:
    values = {
        "base_url": "https://llm.example/v1",
        "api_key": "test-key",
        "model": "qwen3:4b",
        "target_hosts": ("xinjiapo",),
        "run_max_total_tokens": 1000,
        "run_max_active_seconds": 900,
        "run_max_tool_calls": 30,
    }
    values.update(overrides)
    return Settings(**values)


def make_tools() -> dict[str, Tool]:
    return {
        "check_disk_usage": Tool(
            name="check_disk_usage",
            description="检查磁盘",
            parameters={
                "type": "object",
                "properties": {"host": {"type": "string"}},
                "required": ["host"],
            },
            runner=lambda arguments, settings: "disk 16% used",
        )
    }


def tool_call_response() -> SimpleNamespace:
    call = SimpleNamespace(
        id="call_1",
        function=SimpleNamespace(
            name="check_disk_usage", arguments='{"host": "xinjiapo"}'
        ),
    )
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=None, tool_calls=[call]))]
    )


class Client:
    def __init__(self) -> None:
        self.calls = 0
        self.chat = SimpleNamespace(
            completions=SimpleNamespace(create=self.create),
        )

    def create(self, **kwargs):
        self.calls += 1
        return tool_call_response()


def test_budget_state_tracks_tokens_cost_and_reasons() -> None:
    limits = RunBudgetLimits(
        max_total_tokens=100,
        max_active_seconds=10,
        max_tool_calls=2,
        max_cost_usd=0.5,
        input_price_per_million=2.0,
        output_price_per_million=4.0,
    )
    state = RunBudgetState()
    state.add_usage(
        {"prompt_tokens": 10_000, "completion_tokens": 5_000, "total_tokens": 15_000},
        limits,
    )
    state.add_elapsed(3.5)
    state.add_tool_calls(2)
    assert state.total_tokens == 15_000
    assert state.cost_usd == (10_000 * 2.0 + 5_000 * 4.0) / 1_000_000
    reasons = state.reasons(limits)
    assert any("Token" in reason for reason in reasons)
    assert not any("时长" in reason for reason in reasons)
    assert not any("工具" in reason for reason in reasons)


def test_zero_token_limit_means_unlimited() -> None:
    limits = RunBudgetLimits.from_settings(
        SimpleNamespace(run_max_total_tokens=0)
    )
    assert limits.max_total_tokens == 0
    state = RunBudgetState(total_tokens=5_000_000)
    state.add_elapsed(3.0)
    assert not any("Token" in reason for reason in state.reasons(limits))
    assert "Token 5000000/不限" in state.summary_text(limits)


def test_graph_stops_when_run_budget_is_exhausted() -> None:
    repo = FakeRepo()
    client = Client()
    graph = build_agent_graph(
        client=client,
        settings=make_settings(),
        tools=make_tools(),
        repo=repo,
        checkpointer=MemorySaver(),
        budget_limits=RunBudgetLimits(
            max_total_tokens=1,
            max_active_seconds=900,
            max_tool_calls=30,
        ),
    )
    result = graph.invoke(
        {
            "messages": [
                {"role": "system", "content": "系统提示"},
                {"role": "user", "content": "检查磁盘"},
            ],
            "steps": 0,
            "loaded_tools": [],
            "budget": RunBudgetState().as_dict(),
        },
        {"configurable": {"thread_id": "run-budget", "session_id": "session-1"}},
    )

    assert client.calls == 1
    assert "运行预算" in result["messages"][-1]["content"]
    assert result["budget"]["total_tokens"] > 1
    events = repo.list_events("run-budget")
    assert any(event.kind == "budget_exceeded" for event in events)
    tool_results = [event for event in events if event.kind == "tool_result"]
    assert tool_results
    assert "运行预算已用尽" in tool_results[0].payload["content"]


class TextClient:
    def __init__(self) -> None:
        self.calls = 0
        self.chat = SimpleNamespace(
            completions=SimpleNamespace(create=self.create),
        )

    def create(self, **kwargs):
        self.calls += 1
        return SimpleNamespace(
            choices=[
                SimpleNamespace(
                    message=SimpleNamespace(content="ok", tool_calls=None)
                )
            ]
        )


def test_graph_records_usage_cost() -> None:
    repo = FakeRepo()
    client = TextClient()
    graph = build_agent_graph(
        client=client,
        settings=make_settings(
            model_input_price_per_million=2.0,
            model_output_price_per_million=4.0,
        ),
        tools=make_tools(),
        repo=repo,
        checkpointer=MemorySaver(),
    )
    graph.invoke(
        {
            "messages": [
                {"role": "system", "content": "系统提示"},
                {"role": "user", "content": "你好"},
            ],
            "steps": 0,
            "loaded_tools": [],
            "budget": RunBudgetState().as_dict(),
        },
        {"configurable": {"thread_id": "run-cost", "session_id": "session-1"}},
    )

    assert repo.usage_records
    assert repo.usage_records[0].cost_usd > 0
