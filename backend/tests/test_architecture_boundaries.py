"""架构边界：内核不得依赖任何垂直领域包。

P5 之后 ``core`` 已是物理目录，这个测试直接扫描目录；
新增反向依赖会立即失败，没有例外表。
"""

from __future__ import annotations

import ast
import os
import subprocess
import sys
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"
CORE = SRC / "core"
WORKSPACE_PACK = SRC / "agent_ext_workspace"
DOMAIN_ROOTS = ("ops_agent", "agent_ext_workspace")


def _imports(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    found: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module:
            found.add(node.module)
        elif isinstance(node, ast.Import):
            found.update(alias.name for alias in node.names)
    return found


def _violations(root: Path, forbidden: tuple[str, ...]) -> dict[str, set[str]]:
    violations: dict[str, set[str]] = {}
    for path in root.rglob("*.py"):
        blocked = {
            name
            for name in _imports(path)
            if any(name == item or name.startswith(item + ".") for item in forbidden)
        }
        if blocked:
            violations[str(path.relative_to(SRC))] = blocked
    return violations


def test_core_does_not_import_domains() -> None:
    violations = _violations(CORE, DOMAIN_ROOTS)
    assert not violations, (
        "core 依赖了垂直领域包：\n"
        + "\n".join(
            f"- {module}: {', '.join(sorted(deps))}"
            for module, deps in sorted(violations.items())
        )
    )


def test_core_schema_has_no_ops_tables() -> None:
    code = (
        "from core.db.base import Base\n"
        "import core.db.models\n"
        "ops = {'server_targets','access_nodes','interaction_profiles',"
        "'connection_links','command_policy_rules','otp_credentials'}\n"
        "actual = ops & set(Base.metadata.tables)\n"
        "assert not actual, sorted(actual)\n"
        "reserved = {\n"
        "  'app_settings': {'command_policy_revision','command_policy_enforcement',"
        "'command_policy_strict','command_policy_enabled'},\n"
        "  'sessions': {'project_alias'},\n"
        "  'approvals': {'policy_revision','policy_parser_version',"
        "'command_fingerprint','normalized_command','parser_status','policy_rules',"
        "'policy_decision','risk_review','target_address','mode_at_creation',"
        "'lease_eligible'},\n"
        "}\n"
        "for table, columns in reserved.items():\n"
        "  leaked = columns & set(Base.metadata.tables[table].columns.keys())\n"
        "  assert not leaked, (table, sorted(leaked))\n"
    )
    env = {**os.environ, "PYTHONPATH": str(SRC)}
    subprocess.run(
        [sys.executable, "-c", code],
        check=True,
        env=env,
        cwd=SRC.parent,
        capture_output=True,
        text=True,
    )


def test_workspace_pack_does_not_import_ops() -> None:
    violations = _violations(WORKSPACE_PACK, ("ops_agent",))
    assert not violations, (
        "工作区包依赖了运维/应用层：\n"
        + "\n".join(
            f"- {module}: {', '.join(sorted(deps))}"
            for module, deps in sorted(violations.items())
        )
    )
