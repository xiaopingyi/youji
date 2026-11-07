"""配置计划：生成、密钥、执行与审批属性。"""

from __future__ import annotations

import pytest
from sqlalchemy import create_engine

from core.db import init_db, make_session_factory
from core.policy.gate import evaluate_tool_call
from core.secret_store import SecretBox
from ops_agent.config_plan_service import ConfigPlanError, ConfigPlanService
from ops_agent.config_tools import build_config_tools
from ops_agent.config import Settings
from ops_agent.repo import SqlRepository
from ops_agent.settings_service import SettingsService


def _repo() -> SqlRepository:
    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    return SqlRepository(make_session_factory(engine))


def _service(tmp_path) -> tuple[SqlRepository, ConfigPlanService]:
    repo = _repo()
    box = SecretBox(tmp_path / "settings.key")
    return repo, ConfigPlanService(repo, SettingsService(repo, box), box)


def test_create_workspace_server_and_bind(tmp_path) -> None:
    repo, service = _service(tmp_path)
    plan = service.create_plan(
        title="新增残联服务器",
        test=False,
        operations=[
            {"op": "create_workspace", "name": "残联", "folders": []},
            {
                "op": "create_server",
                "alias": "canlian-212",
                "name": "残联-212",
                "group_name": "残联",
                "config_alias": "canlian",
                "auth_method": "agent",
                "compat_mode": "native_tssh",
                "interaction_vars": {
                    "device_ip": "10.52.22.212",
                    "device_index": "2",
                },
            },
            {
                "op": "bind_server",
                "workspace": "残联",
                "server": "canlian-212",
            },
        ],
    )
    assert plan["status"] == "ready"
    assert plan["conflicts"] == []
    assert [step["op"] for step in plan["steps"]] == [
        "create_workspace",
        "create_server",
        "bind_server",
    ]
    result = service.apply_plan(plan["id"])
    assert result["status"] == "applied"
    workspace = next(
        item for item in repo.list_workspaces() if item.name == "残联"
    )
    target = repo.get_server_target_by_alias("canlian-212")
    assert target is not None
    resources = repo.list_project_resources(workspace.id)
    assert any(item.resource_id == "canlian-212" for item in resources)


def test_password_is_a_secret_request_not_plan_content(tmp_path) -> None:
    _repo_obj, service = _service(tmp_path)
    plan = service.create_plan(
        title="新增密码服务器",
        test=False,
        operations=[
            {
                "op": "create_server",
                "alias": "s1",
                "address": "10.0.0.1",
                "ssh_user": "root",
                "auth_method": "password",
            }
        ],
    )
    assert plan["status"] == "needs_secrets"
    assert plan["secret_requests"][0]["key"] == "op1:password"
    stored = service.get_plan(plan["id"])
    assert "s3cret" not in str(stored)
    with pytest.raises(ConfigPlanError):
        service.apply_plan(plan["id"])
    service.save_secrets(plan["id"], {"op1:password": "s3cret"})
    result = service.apply_plan(plan["id"])
    assert result["status"] == "applied"
    record = _repo_obj.get_server_target_by_alias("s1")
    assert record is not None and record.password_ciphertext


def test_duplicate_alias_is_a_conflict(tmp_path) -> None:
    _repo_obj, service = _service(tmp_path)
    first = service.create_plan(
        title="第一次",
        test=False,
        operations=[{"op": "create_workspace", "name": "残联"}],
    )
    service.apply_plan(first["id"])
    plan = service.create_plan(
        title="重复",
        test=False,
        operations=[{"op": "create_workspace", "name": "残联"}],
    )
    assert plan["status"] == "invalid"
    assert any("已存在" in item for item in plan["conflicts"])


def test_config_apply_is_always_ask_and_denied_unattended(tmp_path) -> None:
    repo, _service_obj = _service(tmp_path)
    tools = build_config_tools(repo)
    apply_tool = tools["config_apply"]
    assert apply_tool.requires_approval is True
    assert apply_tool.always_ask is True
    decision = evaluate_tool_call(
        apply_tool,
        {"plan_id": "abc"},
        permission_mode="full",
        settings=Settings(),
    )
    assert decision.effect == "ask"
    unattended = evaluate_tool_call(
        apply_tool,
        {"plan_id": "abc"},
        permission_mode="full",
        settings=Settings(),
        unattended=True,
    )
    assert unattended.effect == "deny"
    assert tools["config_plan"].read_only is True
    assert tools["config_list"].read_only is True


def test_profile_node_server_and_link_are_created_in_order(tmp_path) -> None:
    repo, service = _service(tmp_path)
    plan = service.create_plan(
        title="新增堡垒机链路",
        test=False,
        operations=[
            {"op": "create_workspace", "name": "残联"},
            {
                "op": "create_interaction_profile",
                "name": "设备网关",
                "steps": "选择要访问的设备 => 0\nSSH22 => 0",
            },
            {
                "op": "create_access_node",
                "name": "jump-1",
                "kind": "jump",
                "address": "10.0.0.1",
                "ssh_user": "root",
                "auth_method": "agent",
                "config_alias": "jump-1",
            },
            {
                "op": "create_server",
                "alias": "srv-1",
                "name": "srv-1",
                "auth_method": "agent",
                "config_alias": "srv-1",
                "interaction_profile_name": "设备网关",
                "interaction_vars": {
                    "device_ip": "10.0.0.2",
                    "device_index": "0",
                },
            },
            {
                "op": "create_connection_link",
                "name": "link-1",
                "target": "srv-1",
                "nodes": ["jump-1"],
                "resource_strategy": "match",
                "resource_value": "10.0.0.2",
                "expected_address": "10.0.0.2",
            },
            {
                "op": "bind_server",
                "workspace": "残联",
                "server": "srv-1",
            },
        ],
    )
    assert plan["status"] == "ready", plan
    result = service.apply_plan(plan["id"])
    assert result["status"] == "applied"
    profile = repo.get_interaction_profile_by_name("设备网关")
    node = repo.get_access_node_by_name("jump-1")
    target = repo.get_server_target_by_alias("srv-1")
    link = repo.get_connection_link_by_name("link-1")
    assert profile is not None and node is not None
    assert target is not None and link is not None
    assert target.interaction_profile_id == profile.id
    assert link.target_id == target.id
    assert link.node_ids == [node.id]
