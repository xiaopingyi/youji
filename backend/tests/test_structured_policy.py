import pytest
from fastapi.testclient import TestClient
from test_sqlite import make_sqlite_repo

from ops_agent.api import create_app
from ops_agent.command_policy import (
    PolicySnapshot,
    decide_structured_tool,
    decide_structured_with_observe,
    validate_rule_fields,
)
from ops_agent.config import Settings
from core.graph import _execute_approved
from core.policy.gate import evaluate_tool_call
from ops_agent.tools import Tool


def _rule(
    *,
    effect="deny",
    services=("nginx*",),
    tools=("restart_service",),
    host_scope=None,
    reason="测试规则",
    rule_id="r1",
    name="测试规则",
):
    return {
        "id": rule_id,
        "name": name,
        "effect": effect,
        "tools": list(tools),
        "host_scope": host_scope or {},
        "matcher": {"services": list(services)},
        "reason": reason,
        "version": 1,
        "created_at": "2026-01-01T00:00:00+00:00",
    }


def _snapshot(rules=(), **overrides):
    return PolicySnapshot.from_dict(
        {
            "revision": 1,
            "enforcement": "enforce",
            "strict": False,
            "enabled": True,
            "rules": list(rules),
            **overrides,
        }
    )


def _settings(snapshot=None) -> Settings:
    return Settings(target_hosts=("hw-253",), command_policy=snapshot or _snapshot())


def _tool() -> Tool:
    return Tool(
        name="restart_service",
        description="重启服务",
        parameters={},
        runner=lambda arguments, settings: "ok",
        requires_approval=True,
        read_only=False,
        destructive=True,
    )


def test_structured_rule_validation() -> None:
    fields = validate_rule_fields(
        name="禁止重启",
        effect="deny",
        matcher={"services": ["nginx*"]},
        reason="测试",
        tools=["restart_service"],
    )
    assert fields["tools"] == ["restart_service"]
    assert fields["matcher"] == {"services": ["nginx*"]}

    defaulted = validate_rule_fields(
        name="默认规则",
        effect="deny",
        matcher={"executables": ["find"]},
        reason="测试",
    )
    assert defaulted["tools"] == ["run_command", "run_shell"]

    with pytest.raises(ValueError):
        validate_rule_fields(
            name="混合",
            effect="deny",
            matcher={"executables": ["find"]},
            reason="测试",
            tools=["restart_service", "run_shell"],
        )
    with pytest.raises(ValueError):
        validate_rule_fields(
            name="字段不匹配",
            effect="deny",
            matcher={"services": ["nginx"]},
            reason="测试",
            tools=["run_shell"],
        )
    with pytest.raises(ValueError):
        validate_rule_fields(
            name="字段不匹配2",
            effect="deny",
            matcher={"executables": ["find"]},
            reason="测试",
            tools=["restart_service"],
        )


def test_structured_decision_and_host_scope() -> None:
    snapshot = _snapshot([_rule()])
    denied = decide_structured_tool(
        tool="restart_service",
        host="hw-253",
        arguments={"service": "nginx-api"},
        mode="full",
        unattended=False,
        snapshot=snapshot,
    )
    assert denied.effect == "deny"
    assert denied.code == "user_rule_denied"
    assert denied.matched_rules[0].rule_id == "r1"

    other_host = decide_structured_tool(
        tool="restart_service",
        host="hw-254",
        arguments={"service": "nginx-api"},
        mode="full",
        unattended=False,
        snapshot=_snapshot([_rule(host_scope={"aliases": ["hw-253"]})]),
    )
    assert other_host.effect == "allow"

    allowed = decide_structured_tool(
        tool="restart_service",
        host="hw-253",
        arguments={"service": "postgres"},
        mode="full",
        unattended=False,
        snapshot=snapshot,
    )
    assert allowed.effect == "allow"


def test_structured_system_and_observe() -> None:
    critical = decide_structured_tool(
        tool="restart_service",
        host="hw-253",
        arguments={"service": "ssh"},
        mode="full",
        unattended=False,
        snapshot=_snapshot(),
    )
    assert critical.effect == "ask"
    assert critical.code == "system_critical_service"

    observed = decide_structured_with_observe(
        tool="restart_service",
        host="hw-253",
        arguments={"service": "nginx-api"},
        mode="full",
        unattended=False,
        snapshot=_snapshot([_rule()], enforcement="observe"),
    )
    assert observed.effect == "allow"
    assert observed.code == "observe_user_rule"
    assert observed.metadata["observed_effect"] == "deny"


def test_structured_gate_modes_and_lease() -> None:
    tool = _tool()
    arguments = {"host": "hw-253", "service": "nginx"}
    full = evaluate_tool_call(
        tool, arguments, permission_mode="full", settings=_settings()
    )
    assert full.effect == "allow"

    auto = evaluate_tool_call(
        tool, arguments, permission_mode="auto", settings=_settings()
    )
    assert auto.effect == "ask"
    assert auto.code == "tool_requires_approval"

    deny_snapshot = _snapshot([_rule()])
    denied = evaluate_tool_call(
        tool,
        arguments,
        permission_mode="auto",
        settings=_settings(deny_snapshot),
    )
    assert denied.effect == "deny"

    ask_snapshot = _snapshot([_rule(effect="ask")])
    asked = evaluate_tool_call(
        tool,
        arguments,
        permission_mode="full",
        settings=_settings(ask_snapshot),
    )
    assert asked.effect == "ask"

    leased = evaluate_tool_call(
        tool,
        arguments,
        permission_mode="auto",
        settings=_settings(),
        lease_id="lease-1",
    )
    assert leased.effect == "allow"
    assert leased.code == "lease_active"

    ask_with_lease = evaluate_tool_call(
        tool,
        arguments,
        permission_mode="auto",
        settings=_settings(ask_snapshot),
        lease_id="lease-1",
    )
    assert ask_with_lease.effect == "ask"

    unattended = evaluate_tool_call(
        tool,
        {"host": "hw-253", "service": "ssh"},
        permission_mode="auto",
        settings=_settings(),
        unattended=True,
    )
    assert unattended.effect == "deny"


def test_structured_approval_revalidation(tmp_path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    session = repo.create_session("服务策略恢复")
    run = repo.create_run(session.id, "重启服务")
    run.status = "running"
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="c1",
        tool_name="restart_service",
        arguments={"host": "hw-253", "service": "nginx"},
        summary="测试",
        policy={"rules": [], "mode": "auto", "revision": 0},
    )
    repo.decide_approval(approval.id, decision="approved", decided_by="tester")
    repo.create_command_policy_rule(
        name="禁止重启 nginx",
        effect="deny",
        tools=["restart_service"],
        matcher={"services": ["nginx*"]},
        reason="测试",
    )
    call = {
        "id": "c1",
        "function": {
            "name": "restart_service",
            "arguments": '{"host": "hw-253", "service": "nginx"}',
        },
    }
    result = _execute_approved(
        call,
        _tool(),
        {"approval_id": approval.id},
        repo=repo,
        settings=_settings(),
        permission_mode="auto",
    )
    assert result.ok is False
    assert "策略已变化" in result.content
    assert repo.get_approval(approval.id).status == "failed"


def test_structured_api_payload_and_test(tmp_path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    client = TestClient(create_app(repo=repo))

    created = client.post(
        "/api/settings/command-policy/rules",
        json={
            "name": "禁止重启 nginx",
            "effect": "deny",
            "tools": ["restart_service"],
            "matcher": {"services": ["nginx*"]},
            "reason": "测试",
        },
    )
    assert created.status_code == 201
    assert created.json()["tools"] == ["restart_service"]

    listing = client.get("/api/settings/command-policy").json()
    assert listing["rules"][0]["matcher"] == {"services": ["nginx*"]}

    tested = client.post(
        "/api/settings/command-policy/test",
        json={
            "tool": "restart_service",
            "service": "nginx-api",
            "host": "hw-253",
            "mode": "full",
        },
    )
    assert tested.status_code == 200
    body = tested.json()
    assert body["decision"]["decision"] == "deny"
    assert body["decision"]["matched_rules"][0]["rule_id"] == created.json()["id"]
    assert "restart_service nginx-api" in body["decision"]["command_preview"]

    bad = client.post(
        "/api/settings/command-policy/rules",
        json={
            "name": "混合规则",
            "effect": "deny",
            "tools": ["restart_service", "run_shell"],
            "matcher": {"services": ["nginx"]},
            "reason": "测试",
        },
    )
    assert bad.status_code == 400
