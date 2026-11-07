"""服务器级可读目录、越界审批与临时放行。"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from core.policy.contracts import PolicyContext
from ops_agent.api_routers.runs import _remember_outside_roots
from ops_agent.command_policy import PolicySnapshot
from ops_agent.config import ServerTarget, Settings
from ops_agent.extensions.ops_policy import OpsPolicyProvider
from ops_agent.shell_policy import (
    command_outside_roots,
    command_roots,
    suggested_root,
    validate_command,
)
from ops_agent.worker import _approved_path_grants


def _snapshot() -> PolicySnapshot:
    return PolicySnapshot.from_dict(
        {
            "revision": 1,
            "enforcement": "enforce",
            "strict": False,
            "enabled": True,
            "rules": [],
        }
    )


def _settings(**overrides) -> Settings:
    values: dict = {
        "target_hosts": ("web-1", "web-2"),
        "command_policy": _snapshot(),
    }
    values.update(overrides)
    return Settings(**values)


def _tool() -> SimpleNamespace:
    return SimpleNamespace(name="run_command")


def test_server_roots_override_global_defaults() -> None:
    settings = _settings(
        server_targets=(ServerTarget(alias="web-1", read_roots=("/home/logs",)),)
    )
    assert command_roots(settings, "web-1") == ("/home/logs",)
    assert validate_command("tail -n 10 /home/logs/app.log", settings, "web-1")
    with pytest.raises(ValueError, match="不在允许目录"):
        validate_command("tail -n 10 /var/log/syslog", settings, "web-1")


def test_servers_without_roots_fall_back_to_global() -> None:
    settings = _settings()
    assert command_roots(settings, "web-1") == ("/opt", "/var/log", "/srv")
    assert validate_command("tail -n 10 /var/log/syslog", settings, "web-1")


def test_runtime_grants_are_host_scoped() -> None:
    settings = _settings(
        command_path_grants=(("web-1", "/home/logs"), ("", "/data"))
    )
    assert validate_command("tail -n 10 /home/logs/app.log", settings, "web-1")
    with pytest.raises(ValueError, match="不在允许目录"):
        validate_command("tail -n 10 /home/logs/app.log", settings, "web-2")


def test_outside_roots_and_suggested_root() -> None:
    settings = _settings(
        server_targets=(ServerTarget(alias="web-1", read_roots=("/opt",)),)
    )
    outside = command_outside_roots(
        "tail -n 10 /home/logs/app/app.log", settings, "web-1"
    )
    assert outside == ["/home/logs/app/app.log"]
    assert suggested_root("tail -n 10 /home/logs/app/app.log", outside[0]) == (
        "/home/logs/app"
    )
    assert suggested_root("ls /home/project/apps", "/home/project/apps") == (
        "/home/project/apps"
    )


def test_policy_escalates_outside_paths_to_approval() -> None:
    settings = _settings(
        server_targets=(ServerTarget(alias="web-1", read_roots=("/opt",)),)
    )
    provider = OpsPolicyProvider()
    verdict = provider.decide(
        _tool(),
        {"host": "web-1", "command": "tail -n 5 /home/logs/app.log"},
        PolicyContext(settings=settings, permission_mode="auto"),
    )
    assert verdict is not None
    assert verdict.effect == "ask"
    assert verdict.code == "path_outside_roots"
    assert verdict.metadata["outside_paths"] == ["/home/logs/app.log"]
    assert verdict.metadata["suggested_roots"] == ["/home/logs"]

    inside = provider.decide(
        _tool(),
        {"host": "web-1", "command": "tail -n 5 /opt/app.log"},
        PolicyContext(settings=settings, permission_mode="auto"),
    )
    assert inside is not None
    assert inside.effect == "allow"


def test_approved_approval_grants_only_current_run() -> None:
    settings = _settings(
        server_targets=(ServerTarget(alias="web-1", read_roots=("/opt",)),)
    )
    approved = SimpleNamespace(
        status="approved",
        tool_name="run_command",
        arguments={
            "host": "web-1",
            "command": "tail -n 5 /home/logs/app/app.log",
        },
    )
    pending = SimpleNamespace(
        status="pending",
        tool_name="run_command",
        arguments={"host": "web-1", "command": "cat /home/logs/other.log"},
    )

    class Repo:
        def list_approvals(self, run_id: str):
            return [approved, pending]

    grants = _approved_path_grants(Repo(), "run-1", settings)
    assert grants == (("web-1", "/home/logs/app"),)


def test_remember_roots_writes_back_to_server() -> None:
    record = SimpleNamespace(
        policy_decision={
            "target_host": "web-1",
            "suggested_roots": ["/home/logs/app", "/"],
        },
        arguments={"host": "web-1"},
    )
    target = SimpleNamespace(id="server-1", read_roots=["/opt"])
    updated: dict = {}

    class Repo:
        def get_server_target_by_alias(self, alias: str):
            assert alias == "web-1"
            return target

        def update_server_target(self, target_id: str, **fields):
            updated["id"] = target_id
            updated.update(fields)
            return target

    assert _remember_outside_roots(Repo(), record) == ["/home/logs/app"]
    assert updated == {"id": "server-1", "read_roots": ["/opt", "/home/logs/app"]}
