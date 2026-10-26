import dataclasses

import pytest
from fakes import FakeRepo
from fastapi.testclient import TestClient
from test_sqlite import make_sqlite_repo

from ops_agent.api import create_app
from ops_agent.command_policy import (
    PolicySnapshot,
    decide_command,
    decide_with_observe,
    parse_command,
    validate_matcher,
    validate_rule_fields,
)
from ops_agent.config import Settings
from core.graph import _execute_approved
from core.policy.gate import evaluate_tool_call
from ops_agent.tools import Tool


def _rule(
    *,
    effect="deny",
    matcher=None,
    host_scope=None,
    reason="测试规则",
    rule_id="r1",
    name="测试规则",
    version=1,
    created_at="2026-01-01T00:00:00+00:00",
):
    return {
        "id": rule_id,
        "name": name,
        "effect": effect,
        "host_scope": host_scope or {},
        "matcher": matcher or {"executables": ["find"]},
        "reason": reason,
        "version": version,
        "created_at": created_at,
    }


def _snapshot(rules=(), **overrides):
    return PolicySnapshot.from_dict(
        {
            "revision": 3,
            "enforcement": "enforce",
            "strict": False,
            "enabled": True,
            "rules": list(rules),
            **overrides,
        }
    )


def _settings(snapshot=None) -> Settings:
    return Settings(target_hosts=("hw-253",), command_policy=snapshot or _snapshot())


def _command_tool() -> Tool:
    from dataclasses import replace

    from ops_agent.tools import build_ops_tools

    return replace(
        build_ops_tools()["run_command"],
        parameters={},
        runner=lambda arguments, settings: "ok",
    )


def test_parse_simple_command_extracts_flags_paths_and_subcommand() -> None:
    parsed = parse_command("find /opt/app -type f -delete", tool="run_command")
    assert parsed.status == "parsed"
    node = parsed.nodes[0]
    assert node.executable == "find"
    assert "-delete" in node.flags
    assert node.paths == ("/opt/app",)

    docker = parse_command("docker --context prod rm web", tool="run_command")
    assert docker.nodes[0].executable == "docker"
    assert docker.nodes[0].subcommand == "rm"

    unknown = parse_command("docker --weird rm web", tool="run_command")
    assert unknown.nodes[0].subcommand_state == "unresolved"


def test_system_sensitive_read_asks_in_every_mode() -> None:
    tool = _command_tool()
    arguments = {"host": "hw-253", "command": "cat /opt/app/.env"}
    for mode in ("auto", "full"):
        decision = evaluate_tool_call(
            tool, arguments, permission_mode=mode, settings=_settings()
        )
        assert decision.effect == "ask"
        assert decision.code == "system_sensitive_read"


def test_normal_read_is_allowed_in_auto_mode() -> None:
    decision = evaluate_tool_call(
        _command_tool(),
        {"host": "hw-253", "command": "cat /opt/app/app.log"},
        permission_mode="auto",
        settings=_settings(),
    )
    assert decision.effect == "allow"
    assert decision.code == "policy_allowed"


def test_always_ask_still_requires_approval_for_normal_read() -> None:
    decision = evaluate_tool_call(
        _command_tool(),
        {"host": "hw-253", "command": "cat /opt/app/app.log"},
        permission_mode="always_ask",
        settings=_settings(),
    )
    assert decision.effect == "ask"
    assert decision.code == "always_ask"


def test_unattended_sensitive_read_is_denied() -> None:
    decision = evaluate_tool_call(
        _command_tool(),
        {"host": "hw-253", "command": "cat /opt/app/.env"},
        permission_mode="auto",
        settings=_settings(),
        unattended=True,
    )
    assert decision.effect == "deny"
    assert decision.code == "unattended_approval"


def test_user_deny_rule_matches_flags_and_path() -> None:
    snapshot = _snapshot(
        [
            _rule(
                matcher={
                    "executables": ["find"],
                    "flags_any": ["-delete"],
                    "path_prefixes": ["/opt/app"],
                }
            )
        ]
    )
    decision = decide_command(
        tool="run_command",
        host="hw-253",
        command="find /opt/app -type f -delete",
        mode="auto",
        unattended=False,
        snapshot=snapshot,
    )
    assert decision is not None
    assert decision.effect == "deny"
    assert decision.code == "user_rule_denied"
    assert decision.matched_rules[0].rule_id == "r1"


def test_path_prefix_respects_segment_boundary() -> None:
    snapshot = _snapshot(
        [_rule(matcher={"executables": ["find"], "path_prefixes": ["/opt/app"]})]
    )
    inside = decide_command(
        tool="run_command",
        host="hw-253",
        command="find /opt/app -name x",
        mode="auto",
        unattended=False,
        snapshot=snapshot,
    )
    sibling = decide_command(
        tool="run_command",
        host="hw-253",
        command="find /opt/application -name x",
        mode="auto",
        unattended=False,
        snapshot=snapshot,
    )
    assert inside.effect == "deny"
    assert sibling.effect == "allow"


def test_within_or_ancestor_matches_parent_target() -> None:
    matcher = {
        "executables": ["rm"],
        "flags_all": ["-r", "-f"],
        "path_prefixes": ["/opt/app"],
        "path_match": "within_or_ancestor",
    }
    snapshot = _snapshot([_rule(matcher=matcher)])
    parent = decide_command(
        tool="run_command",
        host="hw-253",
        command="rm -rf /opt",
        mode="auto",
        unattended=False,
        snapshot=snapshot,
    )
    inside = decide_command(
        tool="run_command",
        host="hw-253",
        command="rm -rf /opt/app/data",
        mode="auto",
        unattended=False,
        snapshot=snapshot,
    )
    assert parent.effect == "deny"
    assert inside.effect == "deny"


def test_glob_target_is_conservative_for_deny_rules() -> None:
    snapshot = _snapshot(
        [_rule(matcher={"executables": ["rm"], "path_prefixes": ["/opt/app"]})]
    )
    decision = decide_command(
        tool="run_command",
        host="hw-253",
        command="rm -rf /opt/ap*",
        mode="auto",
        unattended=False,
        snapshot=snapshot,
    )
    assert decision.effect == "deny"
    assert decision.code == "user_rule_denied_possible"


def test_host_scope_filters_rules() -> None:
    snapshot = _snapshot(
        [
            _rule(
                matcher={"executables": ["find"], "flags_any": ["-delete"]},
                host_scope={"aliases": ["prod-*"]},
            )
        ]
    )
    decision = decide_command(
        tool="run_command",
        host="hw-253",
        command="find /opt/app -delete",
        mode="auto",
        unattended=False,
        snapshot=snapshot,
    )
    assert decision.effect == "allow"


def test_observe_mode_records_user_rule_but_allows() -> None:
    snapshot = _snapshot(
        [_rule(matcher={"executables": ["find"], "flags_any": ["-delete"]})],
        enforcement="observe",
    )
    decision = decide_with_observe(
        tool="run_command",
        host="hw-253",
        command="find /opt/app -delete",
        mode="auto",
        unattended=False,
        snapshot=snapshot,
    )
    assert decision.effect == "allow"
    assert decision.code == "observe_user_rule"
    assert decision.metadata["observed_effect"] == "deny"


def test_observe_mode_does_not_downgrade_system_rules() -> None:
    decision = decide_with_observe(
        tool="run_command",
        host="hw-253",
        command="cat /opt/app/.env",
        mode="auto",
        unattended=False,
        snapshot=_snapshot(enforcement="observe"),
    )
    assert decision.effect == "ask"


def test_unresolved_path_is_ignored_without_path_rules() -> None:
    decision = decide_command(
        tool="run_command",
        host="hw-253",
        command='cat "$HOME/app.log"',
        mode="auto",
        unattended=False,
        snapshot=_snapshot(),
    )
    assert decision.effect == "allow"


def test_unresolved_path_escalates_when_path_rule_is_relevant() -> None:
    snapshot = _snapshot(
        [_rule(matcher={"executables": ["cat"], "path_prefixes": ["/opt/app"]})]
    )
    decision = decide_command(
        tool="run_command",
        host="hw-253",
        command='cat "$HOME/app.log"',
        mode="auto",
        unattended=False,
        snapshot=snapshot,
    )
    assert decision.effect == "ask"
    assert decision.code == "policy_unresolved"


def test_strict_mode_denies_unresolved_paths() -> None:
    snapshot = _snapshot(
        [_rule(matcher={"executables": ["cat"], "path_prefixes": ["/opt/app"]})],
        strict=True,
    )
    decision = decide_command(
        tool="run_command",
        host="hw-253",
        command='cat "$HOME/app.log"',
        mode="auto",
        unattended=False,
        snapshot=snapshot,
    )
    assert decision.effect == "deny"
    assert decision.code == "policy_unresolved_strict"


def test_matcher_validation_rejects_unsupported_fields_and_syntax() -> None:
    with pytest.raises(ValueError):
        validate_matcher({"regex": ".*"})
    with pytest.raises(ValueError):
        validate_matcher({"subcommands": ["rm"]})
    with pytest.raises(ValueError):
        validate_matcher({"executables": ["curl"], "flags_any": ["-X"]})
    with pytest.raises(ValueError):
        validate_matcher({"path_prefixes": ["/opt/../etc"]})
    cleaned = validate_matcher({"executables": ["/usr/bin/find"], "flags_any": ["-delete"]})
    assert cleaned["executables"] == ["find"]
    assert validate_rule_fields(
        name="x", effect="deny", matcher={"executables": ["find"]}, reason="y"
    )["matcher"]["executables"] == ["find"]


def test_fingerprint_is_stable_and_semantic() -> None:
    first = parse_command("find /opt/app -delete", tool="run_command")
    second = parse_command("find /opt/app -delete", tool="run_command")
    different = parse_command("find /opt/app -name x", tool="run_command")
    assert first.fingerprint == second.fingerprint
    assert first.fingerprint != different.fingerprint


def test_repository_revision_and_snapshot(tmp_path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    before = repo.get_command_policy_settings()["revision"]
    rule = repo.create_command_policy_rule(
        name="禁止删除",
        effect="deny",
        matcher={"executables": ["find"], "flags_any": ["-delete"]},
        reason="禁止批量删除",
    )
    after = repo.get_command_policy_settings()["revision"]
    assert after == before + 1
    snapshot = repo.get_command_policy_snapshot()
    assert snapshot["rules"][0]["id"] == rule.id

    repo.toggle_command_policy_rule(rule.id, enabled=False)
    assert repo.get_command_policy_snapshot()["rules"] == []
    assert repo.get_command_policy_settings()["revision"] == after + 1

    updated = repo.update_command_policy_rule(rule.id, reason="更新原因")
    assert updated.version == 3
    assert repo.delete_command_policy_rule(rule.id) is True
    assert repo.get_command_policy_settings()["revision"] == after + 3


def test_approval_revalidation_denies_after_rule_change() -> None:
    repo = FakeRepo()
    session = repo.create_session("策略恢复")
    run = repo.create_run(session.id, "查找删除")
    run.status = "running"
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="c1",
        tool_name="run_command",
        arguments={"host": "hw-253", "command": "find /opt/app -delete"},
        summary="测试",
        policy={"rules": [], "mode": "auto", "revision": 0},
    )
    approval.status = "approved"
    repo.command_policy = {
        "revision": 1,
        "enforcement": "enforce",
        "strict": False,
        "enabled": True,
        "rules": [
            _rule(matcher={"executables": ["find"], "flags_any": ["-delete"]})
        ],
    }
    tool = _command_tool()
    call = {
        "id": "c1",
        "function": {
            "name": "run_command",
            "arguments": '{"host": "hw-253", "command": "find /opt/app -delete"}',
        },
    }
    result = _execute_approved(
        call,
        tool,
        {"approval_id": approval.id},
        repo=repo,
        settings=_settings(),
        permission_mode="auto",
    )
    assert result.ok is False
    assert "策略已变化" in result.content
    assert repo.get_approval(approval.id).status == "failed"


def test_approval_revalidation_rejects_new_ask_rule() -> None:
    repo = FakeRepo()
    session = repo.create_session("策略恢复")
    run = repo.create_run(session.id, "读取日志")
    run.status = "running"
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="c1",
        tool_name="run_command",
        arguments={"host": "hw-253", "command": "cat /opt/app/app.log"},
        summary="测试",
        policy={"rules": [], "mode": "auto", "revision": 0},
    )
    approval.status = "approved"
    repo.command_policy = {
        "revision": 2,
        "enforcement": "enforce",
        "strict": False,
        "enabled": True,
        "rules": [
            _rule(
                effect="ask",
                matcher={"executables": ["cat"], "path_prefixes": ["/opt/app"]},
            )
        ],
    }
    call = {
        "id": "c1",
        "function": {
            "name": "run_command",
            "arguments": '{"host": "hw-253", "command": "cat /opt/app/app.log"}',
        },
    }
    result = _execute_approved(
        call,
        _command_tool(),
        {"approval_id": approval.id},
        repo=repo,
        settings=_settings(),
        permission_mode="auto",
    )
    assert result.ok is False
    assert "重新审批" in result.content


def test_command_policy_api_crud_and_test(tmp_path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    client = TestClient(create_app(repo=repo))

    payload = {
        "name": "禁止 find 删除",
        "effect": "deny",
        "matcher": {"executables": ["find"], "flags_any": ["-delete"]},
        "reason": "禁止批量删除",
    }
    created = client.post("/api/settings/command-policy/rules", json=payload)
    assert created.status_code == 201
    rule = created.json()
    assert rule["version"] == 1

    listing = client.get("/api/settings/command-policy").json()
    assert listing["parser_version"]
    assert listing["system_rules"]
    assert len(listing["rules"]) == 1

    tested = client.post(
        "/api/settings/command-policy/test",
        json={"host": "hw-253", "command": "find /opt/app -delete", "tool": "run_command"},
    )
    assert tested.status_code == 200
    body = tested.json()
    assert body["executed"] is False
    assert body["decision"]["decision"] == "deny"
    assert body["decision"]["matched_rules"][0]["rule_id"] == rule["id"]

    shell_test = client.post(
        "/api/settings/command-policy/test",
        json={"host": "hw-253", "command": "echo hi", "tool": "run_shell", "mode": "full"},
    )
    assert shell_test.status_code == 200
    assert shell_test.json()["decision"]["decision"] == "allow"

    toggled = client.post(
        f"/api/settings/command-policy/rules/{rule['id']}/toggle", params={"enabled": "false"}
    )
    assert toggled.status_code == 200
    assert toggled.json()["enabled"] is False

    bad = client.post(
        "/api/settings/command-policy/rules",
        json={
            "name": "非法",
            "effect": "deny",
            "matcher": {"subcommands": ["rm"]},
            "reason": "x",
        },
    )
    assert bad.status_code == 400

    changed = client.patch(
        "/api/settings/command-policy/enforcement",
        json={"enforcement": "observe", "strict": True},
    )
    assert changed.status_code == 200
    assert changed.json()["enforcement"] == "observe"

    deleted = client.delete(f"/api/settings/command-policy/rules/{rule['id']}")
    assert deleted.status_code == 200


def test_settings_with_policy_snapshot_can_be_cloned() -> None:
    settings = _settings()
    cloned = dataclasses.replace(settings, command_policy=None)
    assert cloned.command_policy is None


def test_approval_persists_policy_snapshot_and_redacts_on_finish(tmp_path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    session = repo.create_session("审批字段")
    run = repo.create_run(session.id, "查询数据库")
    arguments = {
        "host": "hw-253",
        "command": "mysql -h db -pSecret123 -e 'select 1'",
    }
    approval = repo.ensure_approval(
        run_id=run.id,
        call_id="c1",
        tool_name="run_command",
        arguments=arguments,
        summary="测试",
        policy={
            "revision": 7,
            "parser_version": "phase1-simple",
            "fingerprint": "abc",
            "normalized_command": "mysql -p***",
            "parser_status": "parsed",
            "rules": [{"rule_id": "r1", "effect": "ask"}],
            "decision": {"effect": "ask"},
            "target_address": "10.0.0.12",
            "mode": "auto",
            "lease_eligible": False,
        },
    )
    stored = repo.get_approval(approval.id)
    assert stored.policy_revision == 7
    assert stored.policy_parser_version == "phase1-simple"
    assert stored.command_fingerprint == "abc"
    assert stored.target_address == "10.0.0.12"
    assert stored.lease_eligible is False
    assert stored.arguments["command"].endswith("Secret123 -e 'select 1'")

    repo.finish_approval_execution(approval.id, ok=True, result_content="ok")
    scrubbed = repo.get_approval(approval.id)
    assert "Secret123" not in scrubbed.arguments["command"]


def test_run_event_records_policy_decision() -> None:
    from test_graph import make_client, run_executor, text_response, tool_call, tool_call_response

    from langgraph.checkpoint.memory import MemorySaver

    repo = FakeRepo()
    session = repo.create_session("策略事件")
    run = repo.create_run(session.id, "查看日志")
    run.status = "running"
    from dataclasses import replace

    tool = replace(
        _command_tool(),
        parameters={
            "type": "object",
            "properties": {"host": {"type": "string"}, "command": {"type": "string"}},
            "required": ["host", "command"],
        },
        runner=lambda arguments, settings: "log content",
    )
    client = make_client(
        tool_call_response(
            tool_call(
                "c1",
                "run_command",
                '{"host": "xinjiapo", "command": "cat /opt/app/app.log"}',
            )
        ),
        text_response("日志正常"),
    )
    run_executor(run, repo, client, {"run_command": tool}, MemorySaver())
    events = [event for event in repo.events[run.id] if event.kind == "policy_decision"]
    assert events
    assert events[0].payload["decision"] == "allow"
    assert events[0].payload["policy_revision"] == 0


def test_command_policy_observability_aggregates(tmp_path) -> None:
    _, repo = make_sqlite_repo(tmp_path)
    session = repo.create_session("策略看板")
    run = repo.create_run(session.id, "巡检")
    events = [
        {
            "tool": "run_shell",
            "host": "hw-253",
            "decision": "allow",
            "code": "observe_user_rule",
            "observed_effect": "deny",
            "command_preview": "find /opt/app -delete",
            "matched_rules": [
                {"rule_id": "r1", "rule_name": "禁止删除", "effect": "deny"}
            ],
        },
        {
            "tool": "run_shell",
            "host": "hw-253",
            "decision": "deny",
            "code": "user_rule_denied",
            "command_preview": "rm -rf /opt/app",
            "matched_rules": [
                {"rule_id": "r1", "rule_name": "禁止删除", "effect": "deny"}
            ],
        },
        {
            "tool": "run_command",
            "host": "hw-254",
            "decision": "ask",
            "code": "system_sensitive_read",
            "command_preview": "cat /opt/app/.env",
            "matched_rules": [],
        },
    ]
    for payload in events:
        repo.append_event(run.id, "policy_decision", payload)

    stats = repo.command_policy_observability(days=7)
    assert stats["decisions"] == 3
    assert stats["allow"] == 1
    assert stats["ask"] == 1
    assert stats["deny"] == 1
    assert stats["observed_hits"] == 1
    assert stats["observed_deny"] == 1
    assert stats["top_rules"][0]["rule_id"] == "r1"
    assert stats["top_rules"][0]["count"] == 2
    assert stats["by_host"][0]["host"] == "hw-253"

    client = TestClient(create_app(repo=repo))
    response = client.get("/api/settings/command-policy/observability?days=7")
    assert response.status_code == 200
    body = response.json()
    assert body["decisions"] == 3
    assert body["top_commands"][0]["count"] == 1
