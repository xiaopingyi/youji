"""毛坯房验收：没有运维包，内核仍能对话、调工具、走审批边界。"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock

from core.config import CoreSettings
from core.extensions.contracts import RunExtensionContext
from core.extensions.registry import collect_run_tools, unregister
from core.loop import run_agent
from core.tools.registry import build_core_tools

from ops_agent.extensions import register_default_extensions


def _client(*responses) -> MagicMock:
    client = MagicMock()
    client.chat.completions.create.side_effect = list(responses)
    return client


def _tool_call(call_id: str, name: str, arguments: str):
    return SimpleNamespace(
        id=call_id,
        function=SimpleNamespace(name=name, arguments=arguments),
    )


def _tool_response(*calls):
    return SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(content=None, tool_calls=list(calls))
            )
        ]
    )


def _text_response(text: str):
    return SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(content=text, tool_calls=None)
            )
        ]
    )


def test_core_plus_workspace_runs_without_ops(tmp_path) -> None:
    (tmp_path / "notes.txt").write_text("hello", encoding="utf-8")
    unregister("ops")
    try:
        workspace = SimpleNamespace(
            id="ws-1",
            folders=[str(tmp_path)],
            name="demo",
            instructions=None,
        )
        settings = CoreSettings(
            base_url="https://llm.example/v1",
            api_key="test-key",
            model="qwen3:4b",
        )
        tools = {
            **build_core_tools(),
            **collect_run_tools(
                RunExtensionContext(
                    settings=settings,
                    workspace=workspace,
                    permission_mode="auto",
                )
            ),
        }
        client = _client(
            _tool_response(_tool_call("c1", "workspace_list", "{}")),
            _text_response("看到了 notes.txt"),
        )

        answer = run_agent(
            "列一下工作区", client=client, settings=settings, tools=tools
        )

        assert answer == "看到了 notes.txt"
        tool_messages = [
            item
            for item in client.chat.completions.create.call_args_list[1].kwargs[
                "messages"
            ]
            if item.get("role") == "tool"
        ]
        assert "notes.txt" in tool_messages[-1]["content"]
    finally:
        register_default_extensions()


def test_core_only_runs_with_meta_tool() -> None:
    unregister("ops")
    unregister("workspace")
    try:
        settings = CoreSettings(
            base_url="https://llm.example/v1",
            api_key="test-key",
            model="qwen3:4b",
        )
        client = _client(
            _tool_response(
                _tool_call(
                    "c1",
                    "update_plan",
                    '{"items":[{"title":"step","status":"pending"}]}',
                )
            ),
            _text_response("完成"),
        )

        answer = run_agent(
            "试一下",
            client=client,
            settings=settings,
            tools=build_core_tools(),
        )

        assert answer == "完成"
        tool_messages = [
            item
            for item in client.chat.completions.create.call_args_list[1].kwargs[
                "messages"
            ]
            if item.get("role") == "tool"
        ]
        assert tool_messages[-1]["content"] == "待办清单已更新"
    finally:
        register_default_extensions()
