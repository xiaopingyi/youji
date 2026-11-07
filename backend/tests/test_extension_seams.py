"""扩展接缝测试：上下文、资源、设置命名空间与领域归属。"""

from __future__ import annotations

import importlib
from types import SimpleNamespace

from core.context.registry import compose
from core.extensions.registry import unregister
from core.resources.registry import memory_environments, validate_binding
from core.settings.namespaces import namespaced_settings

from ops_agent.api import create_app
from ops_agent.config import Settings
from core.db.base import Base
from ops_agent.extensions import register_default_extensions
from ops_agent.extensions.ops import OpsExtension
from agent_ext_workspace.tools import workspace_prompt

from tests.fakes import FakeRepo

SETTINGS = Settings(
    base_url="https://llm.example/v1",
    api_key="secret-key",
    model="qwen3:4b",
    target_hosts=("web-1", "db-1"),
    command_allowed_roots=("/var/log",),
    run_max_total_tokens=12345,
)


def test_context_composes_workspace_then_ops() -> None:
    workspace = SimpleNamespace(folders=["/tmp/demo"], name="demo", instructions=None)
    workspace_text = workspace_prompt(workspace)
    ops_text = (
        "\n\n当前授权的服务器别名：web-1、db-1。"
        "调用服务器工具时必须使用这些别名，不要猜测主机名。"
        "run_command 允许访问的目录：/var/log；其他路径会进入人工审批。"
    )
    assert compose(SETTINGS, workspace=workspace, max_priority=20) == workspace_text
    assert compose(SETTINGS, min_priority=21) == ops_text
    assert compose(SETTINGS, workspace=workspace) == workspace_text + ops_text


def test_resource_binding_and_memory_scope() -> None:
    assert validate_binding(SETTINGS, {"host": "web-1"}) is None
    assert validate_binding(SETTINGS, {"host": "unknown"}) == (
        "host_not_allowed",
        "主机 unknown 不在授权列表",
    )
    session = SimpleNamespace(project_alias="db-1")
    assert memory_environments(SETTINGS, session) == ["web-1", "db-1"]


def test_settings_namespaces_separate_core_and_ops() -> None:
    views = namespaced_settings(SETTINGS)
    assert views["core"]["run_max_total_tokens"] == 12345
    assert "api_key" not in views["core"]
    assert views["ops"]["target_hosts"] == ("web-1", "db-1")
    assert views["ops"]["command_allowed_roots"] == ("/var/log",)
    assert "api_key" not in views["ops"]


def test_settings_service_namespaces_without_configured_model() -> None:
    from ops_agent.settings.service import SettingsService

    views = SettingsService(FakeRepo()).namespaces(
        Settings(target_hosts=("web-1",), run_max_total_tokens=42)
    )
    assert views["ops"]["target_hosts"] == ("web-1",)
    assert views["core"]["run_max_total_tokens"] == 42


def test_extensions_endpoint_lists_packs() -> None:
    from fastapi.testclient import TestClient

    client = TestClient(create_app(repo=FakeRepo()))
    payload = client.get("/api/extensions").json()
    by_id = {item["id"]: item for item in payload["extensions"]}
    assert {"ops", "workspace"} <= set(by_id)
    assert by_id["ops"]["display_name"] == "运维领域包"
    assert "/api/settings/servers" in by_id["ops"]["owned_routes"]
    assert "api_key" not in str(payload)


def test_owned_routes_exist_in_app() -> None:
    app = create_app(repo=FakeRepo())
    paths = list(app.openapi().get("paths", {}))
    for prefix in OpsExtension().owned_routes():
        assert any(
            path == prefix or path.startswith(prefix + "/") for path in paths
        ), f"缺少运维路由：{prefix}"
    assert any(path.startswith("/api/settings/otp-credentials") for path in paths)


def test_declared_repository_modules_and_tables_exist() -> None:
    from core.extensions.registry import schema_modules

    extension = OpsExtension()
    for module in extension.repository_modules():
        importlib.import_module(module)
    for module in schema_modules():
        importlib.import_module(module)
    for table in extension.migration_tables():
        assert table in Base.metadata.tables, f"迁移表未声明：{table}"


def test_ops_tables_are_created_by_extension() -> None:
    from sqlalchemy import create_engine, inspect

    from core.db import init_db

    engine = create_engine("sqlite:///:memory:")
    init_db(engine)
    tables = set(inspect(engine).get_table_names())
    assert {
        "server_targets",
        "access_nodes",
        "interaction_profiles",
        "connection_links",
        "command_policy_rules",
        "otp_credentials",
        "extension_contexts",
    } <= tables


def test_core_without_extensions_has_no_domain_context() -> None:
    unregister("ops")
    unregister("workspace")
    try:
        assert compose(SETTINGS) == ""
        assert validate_binding(SETTINGS, {"host": "unknown"}) is None
        assert memory_environments(SETTINGS, None) == []
        views = namespaced_settings(SETTINGS)
        assert set(views) == {"core"}
    finally:
        register_default_extensions()
