"""P3 自动处置与多主机批量变更：策略约束、限流熔断、批量串行与 API。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from core.tools.types import Tool
from ops_agent.api import create_app
from ops_agent.config import Settings
from ops_agent.ops import changes, remediation
from ops_agent.ops.changes import ChangeError, create_batch_change, execute_change, submit_change
from ops_agent.ops.remediation import (
    AUTO_ACTOR,
    RemediationError,
    create_policy,
    delete_policy,
    maybe_auto_remediate,
    reset_policy,
    update_policy,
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
                "properties": {
                    "host": {"type": "string"},
                    "service": {"type": "string"},
                },
                "required": ["host", "service"],
            },
            runner=calls.runner("restart_service"),
            requires_approval=True,
            read_only=False,
            destructive=True,
        ),
        "docker_container_action": Tool(
            name="docker_container_action",
            description="容器操作",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "container": {"type": "string"},
                    "action": {
                        "type": "string",
                        "enum": ["start", "stop", "restart", "remove"],
                    },
                },
                "required": ["host", "container", "action"],
            },
            runner=calls.runner("docker_container_action"),
            requires_approval=True,
            read_only=False,
            destructive=True,
        ),
        "file_backup_restore": Tool(
            name="file_backup_restore",
            description="恢复备份",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "backup_id": {"type": "string"},
                },
                "required": ["host", "backup_id"],
            },
            runner=calls.runner("file_backup_restore"),
            requires_approval=True,
            read_only=False,
            destructive=True,
        ),
        "check_service_status": Tool(
            name="check_service_status",
            description="检查服务状态",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string"},
                    "service": {"type": "string"},
                },
                "required": ["host", "service"],
            },
            runner=calls.runner("check_service_status"),
            read_only=True,
        ),
    }


def _setup(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'remediation.db'}")
    init_db(engine)
    repo = SqlRepository(make_session_factory(engine))
    workspace = repo.create_workspace(
        name="演示项目", description=None, folders=[], instructions=None, enabled=True
    )
    other = repo.create_workspace(
        name="其他项目", description=None, folders=[], instructions=None, enabled=True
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
        repo.add_project_resource(workspace.id, alias)
    calls = _Calls()
    tools = _tools(calls)
    monkeypatch.setattr(changes, "load_tools", lambda _repo: tools)
    monkeypatch.setattr(remediation, "load_tools", lambda _repo: tools)
    settings = Settings(
        model="fake-model",
        target_hosts=("web-1", "web-2"),
        command_policy={
            "revision": 3,
            "enforcement": "enforce",
            "strict": False,
            "enabled": True,
            "rules": [],
        },
    )
    return repo, workspace, other, settings, calls


def _payload(workspace_id: str, **overrides):
    payload = {
        "workspace_id": workspace_id,
        "name": "磁盘告警重启",
        "server_id": "web-1",
        "rule_id": "rule-disk",
        "tool_name": "restart_service",
        "arguments": {"service": "demo.service"},
        "rollback_tool_name": "restart_service",
        "rollback_arguments": {"service": "demo.service"},
        "verify_tool_name": "check_service_status",
        "verify_arguments": {"service": "demo.service"},
        "dry_run": True,
        "auto_approve": False,
    }
    payload.update(overrides)
    return payload


def _alert(rule_id: str = "rule-disk", metric: str = "disk.percent"):
    return SimpleNamespace(rule_id=rule_id, metric=metric)


def _trigger(repo, workspace, settings, now, *, server_id="web-1", alert=None):
    return maybe_auto_remediate(
        repo,
        settings,
        workspace_id=workspace.id,
        server_id=server_id,
        alert=alert or _alert(),
        now=now,
    )


def test_policy_validation_rejects_unsafe_shapes(tmp_path, monkeypatch) -> None:
    repo, workspace, _other, settings, _calls = _setup(tmp_path, monkeypatch)

    with pytest.raises(RemediationError):
        create_policy(
            repo, settings, _payload(workspace.id, name=" ")
        )
    with pytest.raises(RemediationError):
        create_policy(
            repo, settings, _payload(workspace.id, rule_id=None, metric=None)
        )
    with pytest.raises(RemediationError):
        create_policy(repo, settings, _payload(workspace.id, server_id="web-9"))
    with pytest.raises(RemediationError):
        create_policy(
            repo, settings, _payload(workspace.id, tool_name="file_backup_restore")
        )
    with pytest.raises(RemediationError):
        create_policy(
            repo,
            settings,
            _payload(
                workspace.id,
                tool_name="docker_container_action",
                arguments={"container": "app", "action": "stop"},
            ),
        )
    with pytest.raises(RemediationError):
        create_policy(
            repo, settings, _payload(workspace.id, dry_run=True, auto_approve=True)
        )
    with pytest.raises(RemediationError):
        create_policy(
            repo,
            settings,
            _payload(workspace.id, verify_tool_name="restart_service"),
        )
    with pytest.raises(RemediationError):
        create_policy(
            repo, settings, _payload(workspace.id, rollback_tool_name="nope")
        )
    assert repo.list_remediation_policies(workspace_id=workspace.id) == []


def test_policy_crud_and_reset(tmp_path, monkeypatch) -> None:
    repo, workspace, _other, settings, _calls = _setup(tmp_path, monkeypatch)
    policy = create_policy(repo, settings, _payload(workspace.id))
    assert policy.dry_run is True
    assert policy.auto_approve is False
    assert policy.enabled is True

    listed = repo.list_remediation_policies(workspace_id=workspace.id)
    assert [item.id for item in listed] == [policy.id]

    updated = update_policy(
        repo,
        settings,
        policy.id,
        {"dry_run": False, "auto_approve": True, "cooldown_minutes": 5},
    )
    assert updated.dry_run is False
    assert updated.auto_approve is True
    assert updated.cooldown_minutes == 5

    with pytest.raises(RemediationError):
        update_policy(repo, settings, policy.id, {"tool_name": "file_backup_restore"})
    with pytest.raises(RemediationError):
        update_policy(repo, settings, policy.id, {"dry_run": True})

    repo.update_remediation_policy(
        policy.id,
        consecutive_failures=3,
        disabled_reason="熔断",
        enabled=False,
    )
    reset = reset_policy(repo, policy.id)
    assert reset.consecutive_failures == 0
    assert reset.disabled_reason is None
    assert reset.enabled is True

    assert delete_policy(repo, policy.id) is True
    assert delete_policy(repo, policy.id) is False
    assert repo.list_remediation_policies(workspace_id=workspace.id) == []


def test_dry_run_creates_draft_change_without_approval(tmp_path, monkeypatch) -> None:
    repo, workspace, _other, settings, calls = _setup(tmp_path, monkeypatch)
    policy = create_policy(repo, settings, _payload(workspace.id))

    results = _trigger(repo, workspace, settings, datetime.now(timezone.utc))
    assert len(results) == 1
    assert results[0]["status"] == "draft"
    change = repo.get_change(results[0]["change_id"])
    assert change is not None
    assert change.status == "draft"
    assert change.source == "auto_remediation"
    assert change.correlation_id == f"auto:{policy.id}"
    assert change.created_by == AUTO_ACTOR
    steps = repo.list_change_steps(change.id)
    assert [item.kind for item in steps] == ["forward", "verify", "rollback"]
    assert all(item.approval_id is None for item in steps)
    assert calls.items == []
    refreshed = repo.get_remediation_policy(policy.id)
    assert refreshed is not None
    assert refreshed.last_change_id == change.id
    assert refreshed.last_triggered_at is not None


def test_auto_approve_executes_change_and_resets_failures(tmp_path, monkeypatch) -> None:
    repo, workspace, _other, settings, calls = _setup(tmp_path, monkeypatch)
    policy = create_policy(
        repo,
        settings,
        _payload(workspace.id, dry_run=False, auto_approve=True),
    )
    results = _trigger(repo, workspace, settings, datetime.now(timezone.utc))
    assert results[0]["status"] == "succeeded", results
    change = repo.get_change(results[0]["change_id"])
    assert change is not None
    assert change.status == "succeeded"
    assert [item[0] for item in calls.items] == [
        "restart_service",
        "check_service_status",
    ]
    forward = repo.list_change_steps(change.id, kind="forward")[0]
    approval = repo.get_approval(forward.approval_id)
    assert approval is not None
    assert approval.status == "executed"
    assert approval.decided_by == AUTO_ACTOR
    refreshed = repo.get_remediation_policy(policy.id)
    assert refreshed is not None
    assert refreshed.consecutive_failures == 0


def test_cooldown_and_hour_window_and_hourly_limit(tmp_path, monkeypatch) -> None:
    repo, workspace, _other, settings, _calls = _setup(tmp_path, monkeypatch)
    policy = create_policy(
        repo,
        settings,
        _payload(
            workspace.id,
            dry_run=False,
            auto_approve=True,
            cooldown_minutes=30,
            max_attempts_per_hour=2,
        ),
    )
    now = datetime.now(timezone.utc)
    first = _trigger(repo, workspace, settings, now)
    assert first[0]["status"] == "succeeded"
    # 仓储按真实时钟写 created_at；测试里把它对齐到模拟时间，保证限流可复现。
    repo.update_change(first[0]["change_id"], created_at=now)

    cooled = _trigger(repo, workspace, settings, now + timedelta(minutes=5))
    assert cooled[0]["status"] == "skipped"
    assert "冷却" in cooled[0]["reason"]

    repo.update_remediation_policy(policy.id, cooldown_minutes=1)
    second = _trigger(repo, workspace, settings, now + timedelta(minutes=2))
    assert second[0]["status"] == "succeeded"
    repo.update_change(second[0]["change_id"], created_at=now + timedelta(minutes=2))

    # 一小时内已有两次，第三次被每小时上限拦住。
    hourly = _trigger(repo, workspace, settings, now + timedelta(minutes=5))
    assert hourly[0]["status"] == "skipped"
    assert "每小时" in hourly[0]["reason"]

    repo.update_remediation_policy(
        policy.id,
        allowed_start_hour=now.hour,
        allowed_end_hour=now.hour,
    )
    window = _trigger(repo, workspace, settings, now + timedelta(hours=2))
    assert window[0]["status"] == "skipped"
    assert "允许时段" in window[0]["reason"]


def test_circuit_breaker_disables_after_three_failures(tmp_path, monkeypatch) -> None:
    repo, workspace, _other, settings, calls = _setup(tmp_path, monkeypatch)
    calls.fail.add("restart_service")
    policy = create_policy(
        repo,
        settings,
        _payload(
            workspace.id,
            dry_run=False,
            auto_approve=True,
            cooldown_minutes=1,
            max_attempts_per_hour=10,
        ),
    )
    now = datetime.now(timezone.utc)
    for index in range(3):
        result = _trigger(repo, workspace, settings, now + timedelta(minutes=2 * index))
        assert result[0]["status"] == "executing_unknown"
    refreshed = repo.get_remediation_policy(policy.id)
    assert refreshed is not None
    assert refreshed.consecutive_failures == 3
    assert refreshed.enabled is False
    assert refreshed.disabled_reason and "熔断" in refreshed.disabled_reason

    # 熔断后不再触发新变更。
    before = len(repo.list_changes(workspace_id=workspace.id))
    after = _trigger(repo, workspace, settings, now + timedelta(hours=1))
    assert after == []
    assert len(repo.list_changes(workspace_id=workspace.id)) == before


def test_batch_change_groups_servers_and_runs_serially(tmp_path, monkeypatch) -> None:
    repo, workspace, _other, settings, calls = _setup(tmp_path, monkeypatch)
    change = create_batch_change(
        repo,
        settings,
        workspace_id=workspace.id,
        title="批量重启",
        tool_name="restart_service",
        arguments={"service": "demo.service"},
        servers=["web-1", "web-2", "web-1"],
        verify_tool_name="check_service_status",
        verify_arguments={"service": "demo.service"},
        rollback_tool_name="restart_service",
        rollback_arguments={"service": "demo.service"},
    )
    steps = repo.list_change_steps(change.id)
    assert [(item.sequence, item.kind, item.host) for item in steps] == [
        (1, "forward", "web-1"),
        (2, "verify", "web-1"),
        (3, "rollback", "web-1"),
        (4, "forward", "web-2"),
        (5, "verify", "web-2"),
        (6, "rollback", "web-2"),
    ]
    assert steps[0].arguments["host"] == "web-1"
    assert steps[3].arguments["host"] == "web-2"

    submit_change(repo, settings, change.id)
    for step in repo.list_change_steps(change.id, kind="forward"):
        repo.decide_approval(
            step.approval_id, decision="approved", decided_by="test"
        )
    executed = execute_change(repo, settings, change.id)
    assert executed.status == "succeeded"
    # 变更中心按阶段执行：先全部执行步骤，再统一核验。
    assert [item[0] for item in calls.items] == [
        "restart_service",
        "restart_service",
        "check_service_status",
        "check_service_status",
    ]
    assert [item[1]["host"] for item in calls.items] == [
        "web-1",
        "web-2",
        "web-1",
        "web-2",
    ]


def test_batch_change_stops_after_first_server_failure(tmp_path, monkeypatch) -> None:
    repo, workspace, _other, settings, calls = _setup(tmp_path, monkeypatch)
    calls.fail.add("restart_service")
    change = create_batch_change(
        repo,
        settings,
        workspace_id=workspace.id,
        title="批量重启失败",
        tool_name="restart_service",
        arguments={"service": "demo.service"},
        servers=["web-1", "web-2"],
    )
    submit_change(repo, settings, change.id)
    for step in repo.list_change_steps(change.id, kind="forward"):
        repo.decide_approval(
            step.approval_id, decision="approved", decided_by="test"
        )
    executed = execute_change(repo, settings, change.id)
    assert executed.status == "executing_unknown"
    statuses = [item.status for item in repo.list_change_steps(change.id)]
    assert statuses == ["unknown", "skipped"]
    assert [item[1]["host"] for item in calls.items] == ["web-1"]

    with pytest.raises(ChangeError):
        create_batch_change(
            repo,
            settings,
            workspace_id=workspace.id,
            title="越权批量",
            tool_name="restart_service",
            arguments={"service": "demo.service"},
            servers=["web-9"],
        )


def test_remediation_and_batch_api_flow(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv(
        "OPS_AGENT_SECRET_KEY_FILE", str(tmp_path / "remediation.key")
    )
    repo, workspace, other, _settings, _calls = _setup(tmp_path, monkeypatch)
    client = TestClient(create_app(repo=repo))

    batch = client.post(
        "/api/ops/changes/batch",
        json={
            "workspace_id": workspace.id,
            "title": "批量重启",
            "tool_name": "restart_service",
            "arguments": {"service": "demo.service"},
            "servers": ["web-1", "web-2"],
            "verify_tool_name": "check_service_status",
            "verify_arguments": {"service": "demo.service"},
        },
    )
    assert batch.status_code == 201, batch.text
    assert len(batch.json()["steps"]) == 4
    assert batch.json()["steps"][0]["host"] == "web-1"

    created = client.post(
        "/api/ops/auto-remediation",
        json=_payload(workspace.id),
    )
    assert created.status_code == 201, created.text
    policy_id = created.json()["id"]
    assert created.json()["dry_run"] is True
    assert created.json()["enabled"] is True

    listed = client.get(
        "/api/ops/auto-remediation", params={"workspace_id": workspace.id}
    ).json()
    assert [item["id"] for item in listed] == [policy_id]
    other_list = client.get(
        "/api/ops/auto-remediation", params={"workspace_id": other.id}
    ).json()
    assert other_list == []

    updated = client.patch(
        f"/api/ops/auto-remediation/{policy_id}",
        json={"dry_run": False, "auto_approve": True},
    )
    assert updated.status_code == 200
    assert updated.json()["auto_approve"] is True

    rejected = client.patch(
        f"/api/ops/auto-remediation/{policy_id}",
        json={"tool_name": "file_backup_restore"},
    )
    assert rejected.status_code == 400

    reset = client.post(f"/api/ops/auto-remediation/{policy_id}/reset")
    assert reset.status_code == 200
    assert reset.json()["consecutive_failures"] == 0

    scope = client.post(
        "/api/ops/auto-remediation",
        json=_payload(workspace.id, name="越权", server_id="web-9"),
    )
    assert scope.status_code == 400

    deleted = client.delete(f"/api/ops/auto-remediation/{policy_id}")
    assert deleted.status_code == 200
    assert client.get(f"/api/ops/auto-remediation/{policy_id}").status_code == 404
