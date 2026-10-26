"""工具目录与系统提示词快照，用于确认拆分过程中能力清单不漂移。"""

from __future__ import annotations

import json
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

from ops_agent.config import Settings
from core.loop import run_agent
from ops_agent.tools import build_registry, build_run_shell_tool
from agent_ext_workspace.tools import build_workspace_tools

from tests.fakes import FakeRepo

FIXTURES = Path(__file__).parent / "fixtures"


def _normalized(value: object, root: Path) -> object:
    text = json.dumps(value, ensure_ascii=False, sort_keys=True)
    text = text.replace(str(root), "<WORKSPACE>")
    return json.loads(text)


def _registry_entries(tmp_path: Path) -> dict[str, object]:
    workspace = SimpleNamespace(
        folders=[str(tmp_path)], name="demo", instructions=None
    )
    tools = dict(build_registry(repo=FakeRepo(), embedder=None))
    tools["run_shell"] = build_run_shell_tool()
    tools.update(build_workspace_tools(workspace))
    return {
        name: _normalized(
            {
                "name": tool.name,
                "description": tool.description,
                "parameters": tool.parameters,
                "requires_approval": tool.requires_approval,
                "source": tool.source,
                "domain": tool.domain,
                "tags": list(tool.tags),
                "read_only": tool.read_only,
                "destructive": tool.destructive,
                "version": tool.version,
                "defer_loading": tool.defer_loading,
                "executor": tool.executor,
            },
            tmp_path,
        )
        for name, tool in sorted(tools.items())
    }


def _prompt_snapshot(tmp_path: Path) -> str:
    settings = Settings(
        base_url="https://llm.example/v1",
        api_key="test-key",
        model="qwen3:4b",
        target_hosts=("web-1", "db-1"),
        command_allowed_roots=("/var/log", "/srv"),
    )
    client = MagicMock()
    client.chat.completions.create.return_value = SimpleNamespace(
        choices=[
            SimpleNamespace(
                message=SimpleNamespace(content="好的", tool_calls=None)
            )
        ]
    )
    run_agent(
        "你好",
        client=client,
        settings=settings,
        tools=build_registry(),
    )
    messages = client.chat.completions.create.call_args.kwargs["messages"]
    return str(messages[0]["content"]).replace(str(tmp_path), "<WORKSPACE>")


def test_tool_registry_matches_golden_snapshot(tmp_path: Path) -> None:
    entries = _registry_entries(tmp_path)
    fixture = FIXTURES / "tool_registry.json"
    if os.environ.get("UPDATE_SNAPSHOTS") == "1":
        FIXTURES.mkdir(parents=True, exist_ok=True)
        fixture.write_text(
            json.dumps(entries, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        return
    assert entries == json.loads(fixture.read_text(encoding="utf-8"))


def test_system_prompt_matches_golden_snapshot(tmp_path: Path) -> None:
    prompt = _prompt_snapshot(tmp_path)
    fixture = FIXTURES / "system_prompt.json"
    if os.environ.get("UPDATE_SNAPSHOTS") == "1":
        FIXTURES.mkdir(parents=True, exist_ok=True)
        fixture.write_text(
            json.dumps({"prompt": prompt}, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        return
    assert prompt == json.loads(fixture.read_text(encoding="utf-8"))["prompt"]
