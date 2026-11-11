"""运维领域增量迁移：服务器、连接、OTP 与命令策略。

表名与数据保持不变；这些表由 ops 扩展在 ``init_db`` 前注册，
迁移也只由启用了 ops 的应用执行。
"""

from __future__ import annotations

import json

from sqlalchemy import inspect, select, text
from sqlalchemy.engine import Engine

from core.db import ExtensionContextRecord
from core.db.migrations import _ensure_column


def _columns(engine: Engine, table: str) -> set[str]:
    inspector = inspect(engine)
    if table not in inspector.get_table_names():
        return set()
    return {item["name"] for item in inspector.get_columns(table)}


def _drop_columns(engine: Engine, table: str, columns: set[str]) -> None:
    for column in sorted(columns):
        try:
            with engine.begin() as conn:
                conn.execute(text(f"ALTER TABLE {table} DROP COLUMN {column}"))
        except Exception:
            # SQLite 旧版本或列被索引引用时保留旧列；数据已在新表中。
            pass


def _upsert_context(
    engine: Engine,
    owner_table: str,
    owner_id: str,
    namespace: str,
    payload: dict,
) -> None:
    if not payload:
        return
    with engine.begin() as conn:
        existing = conn.execute(
            select(ExtensionContextRecord).where(
                ExtensionContextRecord.owner_table == owner_table,
                ExtensionContextRecord.owner_id == str(owner_id),
                ExtensionContextRecord.namespace == namespace,
            )
        ).first()
        if existing is None:
            conn.execute(
                ExtensionContextRecord.__table__.insert().values(
                    owner_table=owner_table,
                    owner_id=str(owner_id),
                    namespace=namespace,
                    payload=payload,
                )
            )


def _json_value(value):
    if isinstance(value, str):
        try:
            return json.loads(value)
        except Exception:
            return value
    return value


def _migrate_sessions_resource(engine: Engine) -> None:
    columns = _columns(engine, "sessions")
    if "project_alias" not in columns:
        return
    with engine.begin() as conn:
        rows = list(
            conn.execute(
                text(
                    "SELECT id, project_alias FROM sessions "
                    "WHERE project_alias IS NOT NULL AND project_alias <> ''"
                )
            ).mappings()
        )
    for row in rows:
        _upsert_context(
            engine,
            "sessions",
            row["id"],
            "ops.session_resource",
            {"project_alias": row["project_alias"]},
        )
    _drop_columns(engine, "sessions", {"project_alias"})


def _migrate_approvals_policy(engine: Engine) -> None:
    needed = {
        "policy_revision",
        "policy_parser_version",
        "command_fingerprint",
        "normalized_command",
        "parser_status",
        "policy_rules",
        "policy_decision",
        "risk_review",
        "target_address",
        "mode_at_creation",
        "lease_eligible",
    }
    columns = _columns(engine, "approvals")
    if not needed <= columns:
        return
    with engine.begin() as conn:
        rows = list(
            conn.execute(
                text(
                    "SELECT id, policy_revision, policy_parser_version, "
                    "command_fingerprint, normalized_command, parser_status, "
                    "policy_rules, policy_decision, risk_review, target_address, "
                    "mode_at_creation, lease_eligible FROM approvals"
                )
            ).mappings()
        )
    for row in rows:
        payload = {
            "policy_revision": row["policy_revision"],
            "policy_parser_version": row["policy_parser_version"],
            "command_fingerprint": row["command_fingerprint"],
            "normalized_command": row["normalized_command"],
            "parser_status": row["parser_status"],
            "policy_rules": _json_value(row["policy_rules"]),
            "policy_decision": _json_value(row["policy_decision"]),
            "risk_review": _json_value(row["risk_review"]),
            "target_address": row["target_address"],
            "mode_at_creation": row["mode_at_creation"],
            "lease_eligible": (
                None if row["lease_eligible"] is None else bool(row["lease_eligible"])
            ),
        }
        if not any(value is not None for value in payload.values()):
            continue
        _upsert_context(
            engine, "approvals", row["id"], "ops.approval_policy", payload
        )
    _drop_columns(engine, "approvals", needed)


def _migrate_app_settings_policy(engine: Engine) -> None:
    needed = {
        "command_policy_revision",
        "command_policy_enforcement",
        "command_policy_strict",
        "command_policy_enabled",
    }
    columns = _columns(engine, "app_settings")
    if not needed <= columns:
        return
    with engine.begin() as conn:
        row = conn.execute(
            text(
                "SELECT command_policy_revision, command_policy_enforcement, "
                "command_policy_strict, command_policy_enabled "
                "FROM app_settings WHERE id = 'default'"
            )
        ).mappings().first()
    if row is not None:
        _upsert_context(
            engine,
            "app_settings",
            "default",
            "ops.command_policy",
            {
                "revision": int(row["command_policy_revision"] or 0),
                "enforcement": row["command_policy_enforcement"] or "enforce",
                "strict": bool(row["command_policy_strict"]),
                "enabled": bool(row["command_policy_enabled"]),
            },
        )
    _drop_columns(engine, "app_settings", needed)


def migrate(engine: Engine) -> None:
    _ensure_column(
        engine,
        "server_targets",
        "auth_method",
        "auth_method VARCHAR(16) NOT NULL DEFAULT 'agent'",
    )
    _ensure_column(
        engine,
        "server_targets",
        "password_ciphertext",
        "password_ciphertext TEXT",
    )
    _ensure_column(
        engine,
        "server_targets",
        "otp_credential_id",
        "otp_credential_id VARCHAR(36)",
    )
    _ensure_column(
        engine,
        "server_targets",
        "otp_mode",
        "otp_mode VARCHAR(16) NOT NULL DEFAULT 'interactive'",
    )
    _ensure_column(
        engine,
        "server_targets",
        "jump_target_id",
        "jump_target_id VARCHAR(36)",
    )
    _ensure_column(
        engine,
        "server_targets",
        "jump_only",
        "jump_only BOOLEAN NOT NULL DEFAULT FALSE",
    )
    _ensure_column(
        engine,
        "server_targets",
        "compat_mode",
        "compat_mode VARCHAR(16) NOT NULL DEFAULT 'native'",
    )
    _ensure_column(
        engine,
        "server_targets",
        "compat_menu_pattern",
        "compat_menu_pattern VARCHAR(200) NOT NULL DEFAULT 'OTP'",
    )
    _ensure_column(
        engine,
        "server_targets",
        "compat_menu_choice",
        "compat_menu_choice VARCHAR(100) NOT NULL DEFAULT '1'",
    )
    _ensure_column(
        engine,
        "server_targets",
        "compat_otp_pattern",
        "compat_otp_pattern VARCHAR(200) NOT NULL DEFAULT 'OTP'",
    )
    _ensure_column(
        engine,
        "server_targets",
        "compat_tssh_path",
        "compat_tssh_path VARCHAR(500)",
    )
    _ensure_column(
        engine,
        "server_targets",
        "compat_post_steps",
        "compat_post_steps TEXT",
    )
    _ensure_column(
        engine,
        "server_targets",
        "compat_user",
        "compat_user VARCHAR(64)",
    )
    _ensure_column(
        engine,
        "server_targets",
        "compat_password_ciphertext",
        "compat_password_ciphertext TEXT",
    )
    _ensure_column(
        engine, "otp_credentials", "group_name", "group_name VARCHAR(100)"
    )
    _ensure_column(
        engine, "server_targets", "group_name", "group_name VARCHAR(100)"
    )
    _ensure_column(
        engine, "server_targets", "config_alias", "config_alias VARCHAR(64)"
    )
    _ensure_column(
        engine,
        "server_targets",
        "interaction_profile_id",
        "interaction_profile_id VARCHAR(36)",
    )
    _ensure_column(
        engine,
        "server_targets",
        "interaction_vars",
        "interaction_vars JSON",
    )
    _ensure_column(
        engine,
        "server_targets",
        "last_tested_at",
        "last_tested_at DATETIME",
    )
    _ensure_column(engine, "server_targets", "last_test_ok", "last_test_ok BOOLEAN")
    _ensure_column(
        engine,
        "server_targets",
        "last_test_error",
        "last_test_error VARCHAR(500)",
    )
    _ensure_column(engine, "server_targets", "read_roots", "read_roots JSON")
    _ensure_column(
        engine, "access_nodes", "config_alias", "config_alias VARCHAR(64)"
    )
    _ensure_column(
        engine, "access_nodes", "group_name", "group_name VARCHAR(100)"
    )
    _ensure_column(
        engine, "connection_links", "group_name", "group_name VARCHAR(100)"
    )
    _ensure_column(engine, "command_policy_rules", "tools", "tools JSON")
    _ensure_column(
        engine,
        "agent_jobs",
        "kind",
        "kind VARCHAR(16) NOT NULL DEFAULT 'command'",
    )
    _ensure_column(engine, "agent_jobs", "session_key", "session_key VARCHAR(64)")
    _ensure_column(engine, "agent_jobs", "partial_stdout", "partial_stdout TEXT")
    _ensure_column(engine, "agent_jobs", "payload", "payload JSON")
    _ensure_column(
        engine,
        "agent_jobs",
        "progress_bytes",
        "progress_bytes INTEGER NOT NULL DEFAULT 0",
    )
    _migrate_app_settings_policy(engine)
    _migrate_approvals_policy(engine)
    _migrate_sessions_resource(engine)

    tables = set(inspect(engine).get_table_names())
    if "command_policy_rules" in tables:
        with engine.begin() as conn:
            conn.execute(
                text(
                    "UPDATE command_policy_rules SET tools = '"
                    '["run_command", "run_shell"]'
                    "' WHERE tools IS NULL"
                )
            )
    if "server_targets" in tables:
        with engine.begin() as conn:
            conn.execute(
                text(
                    "UPDATE server_targets SET auth_method = 'key' "
                    "WHERE auth_method = 'agent' "
                    "AND identity_file IS NOT NULL AND identity_file <> ''"
                )
            )
