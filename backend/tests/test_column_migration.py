"""旧库列级迁移：运维列搬进 extension_contexts 后删除。"""

from __future__ import annotations

import json

from sqlalchemy import create_engine, inspect, text

from core.db import Base, ExtensionContextRecord
from ops_agent.db.migrations import migrate


def _old_schema(engine) -> None:
    ExtensionContextRecord.__table__.create(engine)
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE app_settings ("
                "id VARCHAR(36) PRIMARY KEY, "
                "command_policy_revision INTEGER, "
                "command_policy_enforcement VARCHAR(16), "
                "command_policy_strict BOOLEAN, "
                "command_policy_enabled BOOLEAN)"
            )
        )
        conn.execute(
            text(
                "CREATE TABLE sessions ("
                "id VARCHAR(36) PRIMARY KEY, project_alias VARCHAR(64))"
            )
        )
        conn.execute(
            text(
                "CREATE TABLE approvals ("
                "id VARCHAR(36) PRIMARY KEY, "
                "policy_revision INTEGER, policy_parser_version VARCHAR(16), "
                "command_fingerprint VARCHAR(64), normalized_command TEXT, "
                "parser_status VARCHAR(16), policy_rules JSON, "
                "policy_decision JSON, risk_review JSON, target_address VARCHAR(255), "
                "mode_at_creation VARCHAR(16), lease_eligible BOOLEAN)"
            )
        )
        conn.execute(
            text(
                "INSERT INTO app_settings VALUES ('default', 7, 'observe', 1, 0)"
            )
        )
        conn.execute(
            text("INSERT INTO sessions VALUES ('s1', 'web-1')")
        )
        conn.execute(
            text(
                "INSERT INTO approvals VALUES ("
                "'a1', 7, 'phase1-simple', 'fp-1', 'cat /var/log/app.log', "
                "'parsed', :rules, :decision, :risk, '10.0.0.1', 'auto', 1)"
            ),
            {
                "rules": json.dumps([{"rule_id": "r1"}], ensure_ascii=False),
                "decision": json.dumps({"decision": "ask"}, ensure_ascii=False),
                "risk": json.dumps({"risk": "low"}, ensure_ascii=False),
            },
        )


def _payloads(engine) -> dict[tuple[str, str, str], dict]:
    with engine.begin() as conn:
        rows = conn.execute(
            text(
                "SELECT owner_table, owner_id, namespace, payload "
                "FROM extension_contexts"
            )
        ).mappings()
        result = {}
        for row in rows:
            payload = row["payload"]
            if isinstance(payload, str):
                payload = json.loads(payload)
            result[(row["owner_table"], row["owner_id"], row["namespace"])] = payload
        return result


def test_old_ops_columns_are_migrated_and_dropped() -> None:
    engine = create_engine("sqlite:///:memory:")
    _old_schema(engine)

    migrate(engine)
    migrate(engine)  # 幂等

    payloads = _payloads(engine)
    policy = payloads[("app_settings", "default", "ops.command_policy")]
    assert policy == {
        "revision": 7,
        "enforcement": "observe",
        "strict": True,
        "enabled": False,
    }

    session_payload = payloads[("sessions", "s1", "ops.session_resource")]
    assert session_payload == {"project_alias": "web-1"}

    approval = payloads[("approvals", "a1", "ops.approval_policy")]
    assert approval["policy_revision"] == 7
    assert approval["command_fingerprint"] == "fp-1"
    assert approval["policy_rules"] == [{"rule_id": "r1"}]
    assert approval["policy_decision"] == {"decision": "ask"}
    assert approval["risk_review"] == {"risk": "low"}
    assert approval["lease_eligible"] is True

    inspector = inspect(engine)
    assert "project_alias" not in {
        item["name"] for item in inspector.get_columns("sessions")
    }
    assert "command_policy_revision" not in {
        item["name"] for item in inspector.get_columns("app_settings")
    }
    assert "policy_revision" not in {
        item["name"] for item in inspector.get_columns("approvals")
    }
