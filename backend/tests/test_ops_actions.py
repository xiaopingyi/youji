"""手动运维操作：隐藏锚点、审批、执行与重放保护。"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from core.tools.types import Tool
from ops_agent.api import create_app
from ops_agent.config import Settings
from ops_agent.ops.actions import (
    MANUAL_ACTION_SESSION_TITLE,
    ensure_manual_anchor,
    execute_manual_action,
    request_manual_action,
)
from ops_agent.repo import SqlRepository


def _repo(tmp_path) -> SqlRepository:
    engine = create_engine(f"sqlite:///{tmp_path / 'actions.db'}")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def _probe_tool(calls: list[dict], **overrides) -> Tool:
    def runner(arguments, _settings):
        calls.append(dict(arguments))
        return "done"

    values = {
        "name": "manual_probe",
        "description": "测试用手动操作",
        "parameters": {
            "type": "object",
            "properties": {"value": {"type": "string"}},
            "required": ["value"],
        },
        "runner": runner,
        "requires_approval": True,
        "always_ask": True,
        "read_only": False,
        "destructive": True,
    }
    values.update(overrides)
    return Tool(**values)


def test_manual_action_approval_execute_and_replay(tmp_path) -> None:
    repo = _repo(tmp_path)
    settings = Settings()
    calls: list[dict] = []
    tool = _probe_tool(calls)

    session_id, run_id = ensure_manual_anchor(repo)
    assert repo.get_session(session_id).title == MANUAL_ACTION_SESSION_TITLE
    assert repo.get_run(run_id).status == "succeeded"
    assert ensure_manual_anchor(repo) == (session_id, run_id)

    approval = request_manual_action(
        repo,
        settings,
        tool=tool,
        arguments={"value": "x"},
        summary="测试手动操作",
    )
    assert approval.status == "pending"
    assert approval.run_id == run_id
    assert approval.session_id == session_id

    outcome, _ = repo.decide_approval(
        approval.id, decision="approved", decided_by="tester"
    )
    assert outcome == "ok"
    result = execute_manual_action(
        repo, settings, approval_id=approval.id, tool=tool
    )
    assert result.ok
    assert result.content == "done"
    assert calls == [{"value": "x"}]
    assert repo.get_approval(approval.id).status == "executed"

    replay = execute_manual_action(
        repo, settings, approval_id=approval.id, tool=tool
    )
    assert replay.ok
    assert "操作已完成" in replay.content
    assert len(calls) == 1


def test_rejected_action_does_not_execute(tmp_path) -> None:
    repo = _repo(tmp_path)
    settings = Settings()
    calls: list[dict] = []
    tool = _probe_tool(calls)
    approval = request_manual_action(
        repo,
        settings,
        tool=tool,
        arguments={"value": "x"},
        summary="测试拒绝",
    )
    outcome, _ = repo.decide_approval(
        approval.id, decision="rejected", decided_by="tester"
    )
    assert outcome == "ok"
    result = execute_manual_action(
        repo, settings, approval_id=approval.id, tool=tool
    )
    assert not result.ok
    assert "拒绝" in result.content
    assert calls == []


def test_required_mode_denies_before_approval(tmp_path) -> None:
    repo = _repo(tmp_path)
    calls: list[dict] = []
    tool = _probe_tool(
        calls,
        required_mode="full",
        required_mode_reason="只允许完全访问模式",
    )
    with pytest.raises(PermissionError):
        request_manual_action(
            repo,
            Settings(),
            tool=tool,
            arguments={"value": "x"},
            summary="测试拒绝",
        )
    assert calls == []


def test_manual_anchor_hidden_from_session_list(tmp_path) -> None:
    repo = _repo(tmp_path)
    ensure_manual_anchor(repo)
    client = TestClient(create_app(repo=repo))
    sessions = client.get("/api/sessions").json()
    assert all(item["title"] != MANUAL_ACTION_SESSION_TITLE for item in sessions)
    assert repo.list_sessions()
