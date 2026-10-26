from types import SimpleNamespace

from core.context_engine import build_context, effective_context_budget
from ops_agent.tools import Tool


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
            runner=lambda arguments, settings: "ok",
        )
    }


def make_history(turns: int, text: str = "x" * 600) -> list[dict]:
    history = []
    for index in range(turns):
        history.append({"role": "user", "content": f"早期问题 {index} {text}"})
        history.append({"role": "assistant", "content": f"早期回答 {index} {text}"})
    return history


def test_context_keeps_full_history_within_budget() -> None:
    history = make_history(2)
    system, selected = build_context(
        history,
        system_prompt="系统提示",
        question="当前问题",
        tools=make_tools(),
        max_tokens=12000,
    )
    assert system == "系统提示"
    assert selected == history


def test_context_trims_old_turns_and_compacts_them() -> None:
    history = make_history(6)
    system, selected = build_context(
        history,
        system_prompt="系统提示",
        question="当前问题",
        tools=make_tools(),
        max_tokens=2800,
    )
    assert "较早对话压缩记录" in system
    assert "早期问题 0" in system
    assert len(selected) < len(history)
    assert selected[-2]["role"] == "user"
    assert selected[-1]["role"] == "assistant"


def test_effective_context_budget_reserves_output_only_once() -> None:
    settings = SimpleNamespace(
        context_max_tokens=100000,
        model_context_window=81920,
        model_max_output_tokens=8192,
    )
    assert effective_context_budget(settings) == 81920 - 512


def test_context_extreme_budget_keeps_system_and_question() -> None:
    history = make_history(3)
    system, selected = build_context(
        history,
        system_prompt="系统提示",
        question="当前问题",
        tools=make_tools(),
        max_tokens=1000,
    )
    assert selected == []
    assert "较早对话压缩记录" in system
