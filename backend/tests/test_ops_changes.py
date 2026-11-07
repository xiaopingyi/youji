"""P3 统一变更中心：计划校验、分步审批、串行执行、核验与回滚。"""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from core.tools.types import Tool
from ops_agent.api import create_app
from ops_agent.config import Settings
from ops_agent.ops import changes
from ops_agent.ops.changes import (
    ChangeError,
    cancel_change,
    create_batch_change,
    create_change,
    execute_change,
    execute_rollback,
    request_rollback,
    submit_change,
)
from ops_agent.repo import SqlRepository


class _Calls:
    def __init__(self) -> None:
        self.items: list[tuple[str, dict]] = []
        self.fail: set[str] = set()

    def runner(self, name: str):
        def run(arguments, settings):
            self.items.append((name, dict(arguments)))
            if name in self.fail:
                raise RuntimeError(f"{name} 执行失败")
            return f"{name} 已完成"

        return run


def _tools(calls: _Calls) -> dict[str, Tool]:
    return {
        "restart_service": Tool(
            name="restart_service",
            description="重启服务",
            parameters={
                "type": "object",
                "properties": {"host": {"type": "string"}, "service": {"type": "string"}},
                "required": ["host", "service"],
            },
            runner=calls.runner("restart_service"),
            requires_approval=True,
            read_only=False,
            destructive=True,
        ),
        "remote_file_write": Tool(
            name="remote_file_write",
            description="写入文件",
            parameters={
                "type": "object",
                "properties": {"host": {"type": "string"}, "path": {"type": "string"}},
                "required": ["host", "path"],
            },
            runner=calls.runner("remote_file_write"),
            requires_approval=True,
            read_only=False,
            destructive=True,
        ),
        "file_backup_restore": Tool(
            name="file_backup_restore",
            description="恢复备份",
            parameters={
                "type": "object",
                "properties": {"host": {"type": "string"}, "backup_id": {"type": "string"}},
                "required": ["host", "backup_id"],
            },
            runner=calls.runner("file_backup_restore"),
            requires_approval=True,
            read_only=False,
            destructive=True,
        ),
        "run_shell": Tool(
            name="run_shell",
            description="执行 Shell",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "command": {"type": "string"},
                },
                "required": ["host", "command"],
            },
            runner=calls.runner("run_shell"),
            requires_approval=True,
            read_only=False,
            destructive=True,
            required_mode="full",
        ),
        "check_service_status": Tool(
            name="check_service_status",
            description="检查服务状态",
            parameters={
                "type": "object",
                "properties": {"host": {"type": "string"}, "service": {"type": "string"}},
                "required": ["host", "service"],
            },
            runner=calls.runner("check_service_status"),
            read_only=True,
        ),
    }


def _setup(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'changes.db'}")
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    workspace = repo.create_workspace(
        name="演示项目", description=None, folders=[], instructions=None, enabled=True
    )
    for alias in ("web-1", "web-2"):
        repo.create_server_target(
            alias=alias,
            name=alias,
            address="127.0.0.1",
            ssh_user="root",
            auth_method="agent",
            enabled=True,
            restartable_services=[],
        )
    repo.add_project_resource(workspace.id, "web-1")
    calls = _Calls()
    monkeypatch.setattr(changes, "load_tools", lambda _repo: _tools(calls))
    settings = Settings(
        model="fake-model",
        target_hosts=("web-1", "web-2"),
        command_policy={
            "revision": 7,
            "enforcement": "enforce",
            "strict": False,
            "enabled": True,
            "rules": [],
        },
    )
    return repo, workspace, settings, calls


def _steps() -> list[dict]:
    return [
        {
            "kind": "forward",
            "tool_name": "restart_service",
            "arguments": {"host": "web-1", "service": "demo.service"},
            "summary": "重启 demo 服务",
        }
    ]


def test_create_change_validates_scope_and_tools(tmp_path, monkeypatch) -> None:
    repo, workspace, settings, _calls = _setup(tmp_path, monkeypatch)

    with pytest.raises(ChangeError):
        create_change(repo, settings, workspace_id=workspace.id, title="", steps=_steps())
    with pytest.raises(ChangeError):
        create_change(
            repo, settings, workspace_id=workspace.id, title="空计划", steps=[]
        )
    with pytest.raises(ChangeError):
        create_change(
            repo,
            settings,
            workspace_id=workspace.id,
            title="未知工具",
            steps=[{**_steps()[0], "tool_name": "nope"}],
        )
    with pytest.raises(ChangeError):
        create_change(
            repo,
            settings,
            workspace_id=workspace.id,
            title="越权主机",
            steps=[
                {
                    "kind": "forward",
                    "tool_name": "restart_service",
                    "arguments": {"host": "web-2", "service": "demo.service"},
                }
            ],
        )
    with pytest.raises(ChangeError):
        create_change(
            repo,
            settings,
            workspace_id=workspace.id,
            title="只读步骤",
            steps=[
                {
                    "kind": "forward",
                    "tool_name": "check_service_status",
                    "arguments": {"host": "web-1", "service": "demo.service"},
                }
            ],
        )
    with pytest.raises(ChangeError):
        create_change(
            repo,
            settings,
            workspace_id=workspace.id,
            title="参数缺失",
            steps=[
                {
                    "kind": "forward",
                    "tool_name": "restart_service",
                    "arguments": {"host": "web-1"},
                }
            ],
        )

    change = create_change(
        repo,
        settings,
        workspace_id=workspace.id,
        title="重启演示服务",
        summary="验证变更中心",
        steps=_steps()
        + [
            {
                "kind": "verify",
                "tool_name": "check_service_status",
                "arguments": {"host": "web-1", "service": "demo.service"},
            }
        ],
    )
    assert change.status == "draft"
    assert change.risk_level == "high"
    assert change.policy_revision == 7
    assert change.created_by
    assert len(repo.list_change_steps(change.id)) == 2


def test_submit_requires_approvals_then_executes_and_verifies(
    tmp_path, monkeypatch
) -> None:
    repo, workspace, settings, calls = _setup(tmp_path, monkeypatch)
    change = create_change(
        repo,
        settings,
        workspace_id=workspace.id,
        title="重启演示服务",
        steps=_steps()
        + [
            {
                "kind": "verify",
                "tool_name": "check_service_status",
                "arguments": {"host": "web-1", "service": "demo.service"},
            }
        ],
    )
    submitted = submit_change(repo, settings, change.id)
    assert submitted.status == "awaiting_approval"
    forward = repo.list_change_steps(change.id, kind="forward")
    assert forward[0].approval_id
    assert forward[0].status == "awaiting_approval"

    with pytest.raises(ChangeError):
        execute_change(repo, settings, change.id)
    assert calls.items == []

    repo.decide_approval(
        forward[0].approval_id, decision="approved", decided_by="test"
    )
    executed = execute_change(repo, settings, change.id)
    assert executed.status == "succeeded"
    steps = repo.list_change_steps(change.id)
    assert [item.status for item in steps] == ["succeeded", "succeeded"]
    assert calls.items[0][0] == "restart_service"
    assert calls.items[1][0] == "check_service_status"
    assert steps[0].result_content


def test_step_failure_stops_later_steps_and_marks_unknown(
    tmp_path, monkeypatch
) -> None:
    repo, workspace, settings, calls = _setup(tmp_path, monkeypatch)
    calls.fail.add("restart_service")
    change = create_change(
        repo,
        settings,
        workspace_id=workspace.id,
        title="两步变更",
        steps=[
            {
                "kind": "forward",
                "tool_name": "restart_service",
                "arguments": {"host": "web-1", "service": "demo.service"},
            },
            {
                "kind": "forward",
                "tool_name": "remote_file_write",
                "arguments": {"host": "web-1", "path": "/opt/app/config.yml"},
            },
        ],
    )
    submit_change(repo, settings, change.id)
    for step in repo.list_change_steps(change.id, kind="forward"):
        repo.decide_approval(
            step.approval_id, decision="approved", decided_by="test"
        )

    executed = execute_change(repo, settings, change.id)
    assert executed.status == "executing_unknown"
    steps = repo.list_change_steps(change.id)
    assert [item.status for item in steps] == ["unknown", "skipped"]
    assert [item[0] for item in calls.items] == ["restart_service"]


def test_rejected_approval_marks_change_failed(tmp_path, monkeypatch) -> None:
    repo, workspace, settings, calls = _setup(tmp_path, monkeypatch)
    change = create_change(
        repo, settings, workspace_id=workspace.id, title="被拒绝", steps=_steps()
    )
    submit_change(repo, settings, change.id)
    step = repo.list_change_steps(change.id, kind="forward")[0]
    repo.decide_approval(step.approval_id, decision="rejected", decided_by="test")

    executed = execute_change(repo, settings, change.id)
    assert executed.status == "failed"
    assert executed.error
    assert calls.items == []
    assert repo.list_change_steps(change.id)[0].status == "rejected"


def test_verification_failure_requires_rollback_then_rolls_back(
    tmp_path, monkeypatch
) -> None:
    repo, workspace, settings, calls = _setup(tmp_path, monkeypatch)
    calls.fail.add("check_service_status")
    change = create_change(
        repo,
        settings,
        workspace_id=workspace.id,
        title="需要回滚",
        steps=_steps()
        + [
            {
                "kind": "verify",
                "tool_name": "check_service_status",
                "arguments": {"host": "web-1", "service": "demo.service"},
            },
            {
                "kind": "rollback",
                "tool_name": "file_backup_restore",
                "arguments": {"host": "web-1", "backup_id": "backup-1"},
            },
        ],
    )
    submit_change(repo, settings, change.id)
    forward = repo.list_change_steps(change.id, kind="forward")[0]
    repo.decide_approval(
        forward.approval_id, decision="approved", decided_by="test"
    )

    executed = execute_change(repo, settings, change.id)
    assert executed.status == "rollback_required"
    assert "核验失败不等于未执行" in (executed.error or "")

    requested = request_rollback(repo, settings, change.id)
    assert requested.status == "awaiting_rollback_approval"
    rollback_step = repo.list_change_steps(change.id, kind="rollback")[0]
    assert rollback_step.approval_id

    with pytest.raises(ChangeError):
        execute_rollback(repo, settings, change.id)
    repo.decide_approval(
        rollback_step.approval_id, decision="approved", decided_by="test"
    )
    rolled_back = execute_rollback(repo, settings, change.id)
    assert rolled_back.status == "rollback_verified"
    assert repo.list_change_steps(change.id, kind="rollback")[0].status == "succeeded"


def test_cancel_rejects_pending_approvals(tmp_path, monkeypatch) -> None:
    repo, workspace, settings, _calls = _setup(tmp_path, monkeypatch)
    change = create_change(
        repo, settings, workspace_id=workspace.id, title="取消", steps=_steps()
    )
    submit_change(repo, settings, change.id)
    step = repo.list_change_steps(change.id, kind="forward")[0]
    cancelled = cancel_change(repo, change.id)
    assert cancelled.status == "cancelled"
    assert repo.list_change_steps(change.id)[0].status == "skipped"
    approval = repo.get_approval(step.approval_id)
    assert approval is not None
    assert approval.status == "rejected"
    with pytest.raises(ChangeError):
        submit_change(repo, settings, change.id)


def test_change_api_flow(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv(
        "OPS_AGENT_SECRET_KEY_FILE", str(tmp_path / "changes.key")
    )
    repo, workspace, settings, calls = _setup(tmp_path, monkeypatch)
    client = TestClient(create_app(repo=repo))

    created = client.post(
        "/api/ops/changes",
        json={
            "workspace_id": workspace.id,
            "title": "API 变更",
            "summary": "通过 API 创建",
            "steps": _steps()
            + [
                {
                    "kind": "verify",
                    "tool_name": "check_service_status",
                    "arguments": {"host": "web-1", "service": "demo.service"},
                }
            ],
        },
    )
    assert created.status_code == 201, created.text
    change_id = created.json()["id"]
    assert created.json()["status"] == "draft"
    assert created.json()["risk_level"] == "high"

    listed = client.get(
        "/api/ops/changes", params={"workspace_id": workspace.id}
    ).json()
    assert [item["id"] for item in listed] == [change_id]

    submitted = client.post(f"/api/ops/changes/{change_id}/submit")
    assert submitted.status_code == 200
    assert submitted.json()["status"] == "awaiting_approval"
    approval_id = submitted.json()["steps"][0]["approval_id"]
    repo.decide_approval(
        approval_id, decision="approved", decided_by="test"
    )

    early = client.post(f"/api/ops/changes/{change_id}/execute")
    assert early.status_code == 200
    assert early.json()["status"] == "succeeded"
    assert calls.items

    detail = client.get(f"/api/ops/changes/{change_id}").json()
    assert [item["status"] for item in detail["steps"]] == [
        "succeeded",
        "succeeded",
    ]

    # 已执行的变更不能再提交或取消。
    assert client.post(f"/api/ops/changes/{change_id}/submit").status_code == 400
    assert client.post(f"/api/ops/changes/{change_id}/cancel").status_code == 400
    assert client.delete(f"/api/ops/changes/{change_id}").status_code == 409


def test_batch_change_accepts_full_mode_shell_tool(tmp_path, monkeypatch) -> None:
    repo, workspace, settings, _calls = _setup(tmp_path, monkeypatch)
    repo.add_project_resource(workspace.id, "web-2")
    change = create_batch_change(
        repo,
        settings,
        workspace_id=workspace.id,
        title="批量更新脚本",
        tool_name="run_shell",
        arguments={"command": "echo deploy"},
        servers=["web-1", "web-2"],
    )
    steps = repo.list_change_steps(change.id, kind="forward")
    assert [(item.sequence, item.host) for item in steps] == [(1, "web-1"), (2, "web-2")]
    assert steps[0].arguments["command"] == "echo deploy"
    submitted = submit_change(repo, settings, change.id)
    assert submitted.status == "awaiting_approval"


def test_agent_propose_batch_change_creates_draft(tmp_path, monkeypatch) -> None:
    from ops_agent.tools import build_ops_tools

    repo, workspace, settings, calls = _setup(tmp_path, monkeypatch)
    repo.add_project_resource(workspace.id, "web-2")
    tool = build_ops_tools(repo=repo)["propose_batch_change"]
    result = json.loads(
        tool.runner(
            {
                "workspace_id": workspace.id,
                "title": "批量重启 demo",
                "tool_name": "restart_service",
                "servers": ["web-1", "web-2", "web-1"],
                "arguments": {"service": "demo.service"},
                "summary": "Agent 提议",
            },
            settings,
        )
    )
    assert result["status"] == "draft"
    assert result["servers"] == ["web-1", "web-2"]
    assert result["step_count"] == 2
    change = repo.get_change(result["change_id"])
    assert change is not None
    assert change.status == "draft"
    assert change.source == "agent"
    assert calls.items == []
