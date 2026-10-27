"""命令执行策略规则与全局开关。"""

from __future__ import annotations

import uuid
from collections import Counter
from datetime import timedelta
from typing import Any

from sqlalchemy import delete, select, update

from core.db import RunEventRecord
from ops_agent.db.models import CommandPolicyRuleRecord, ToolPolicyRecord
from ops_agent.repositories.base import _now
from ops_agent.repositories.extension_context import load_payload, save_payload

_POLICY_NAMESPACE = "ops.command_policy"
_POLICY_OWNER_TABLE = "app_settings"
_POLICY_OWNER_ID = "default"

_DEFAULT_POLICY_SETTINGS = {
    "revision": 0,
    "enforcement": "enforce",
    "strict": False,
    "enabled": True,
    "tool_policy_revision": 0,
}


def _normalize_settings(payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "revision": int(payload.get("revision", 0) or 0),
        "enforcement": str(payload.get("enforcement") or "enforce"),
        "strict": bool(payload.get("strict", False)),
        "enabled": bool(payload.get("enabled", True)),
        "tool_policy_revision": int(
            payload.get("tool_policy_revision", 0) or 0
        ),
    }


class CommandPolicyRepositoryMixin:
    def _load_settings(self, session) -> dict[str, Any]:
        return _normalize_settings(
            load_payload(
                session,
                _POLICY_OWNER_TABLE,
                _POLICY_OWNER_ID,
                _POLICY_NAMESPACE,
            )
        )

    def _save_settings(self, session, values: dict[str, Any]) -> None:
        save_payload(
            session,
            _POLICY_OWNER_TABLE,
            _POLICY_OWNER_ID,
            _POLICY_NAMESPACE,
            values,
        )

    def _bump_policy_revision(self, session) -> int:
        values = self._load_settings(session)
        values["revision"] = int(values.get("revision", 0)) + 1
        self._save_settings(session, values)
        return int(values["revision"])

    def get_command_policy_settings(self) -> dict[str, Any]:
        with self._sf() as session:
            return self._load_settings(session)

    def update_command_policy_settings(
        self,
        *,
        enforcement: str | None = None,
        strict: bool | None = None,
        enabled: bool | None = None,
    ) -> dict[str, Any]:
        with self._sf() as session:
            values = self._load_settings(session)
            if enforcement is not None:
                values["enforcement"] = enforcement
            if strict is not None:
                values["strict"] = bool(strict)
            if enabled is not None:
                values["enabled"] = bool(enabled)
            values["revision"] = int(values.get("revision", 0)) + 1
            self._save_settings(session, values)
            session.commit()
            return values

    def list_command_policy_rules(self, *, enabled_only: bool = False):
        with self._sf() as session:
            query = select(CommandPolicyRuleRecord).order_by(
                CommandPolicyRuleRecord.created_at,
                CommandPolicyRuleRecord.id,
            )
            if enabled_only:
                query = query.where(CommandPolicyRuleRecord.enabled.is_(True))
            return list(session.scalars(query))

    def get_command_policy_rule(self, rule_id: str):
        with self._sf() as session:
            return session.get(CommandPolicyRuleRecord, rule_id)

    def get_command_policy_snapshot(self) -> dict[str, Any]:
        settings = self.get_command_policy_settings()
        rules = [
            {
                "id": record.id,
                "name": record.name,
                "effect": record.effect,
                "tools": list(record.tools or ("run_command", "run_shell")),
                "host_scope": dict(record.host_scope or {}),
                "matcher": dict(record.matcher or {}),
                "reason": record.reason,
                "version": int(record.version or 1),
                "created_at": record.created_at,
            }
            for record in self.list_command_policy_rules(enabled_only=True)
        ]
        return {**settings, "rules": rules}

    def create_command_policy_rule(
        self,
        *,
        name: str,
        effect: str,
        matcher: dict[str, Any],
        reason: str,
        host_scope: dict[str, Any] | None = None,
        description: str | None = None,
        tools: list[str] | None = None,
        created_by: str = "local-user",
    ):
        with self._sf() as session:
            record = CommandPolicyRuleRecord(
                id=str(uuid.uuid4()),
                name=name,
                description=description,
                enabled=True,
                effect=effect,
                tools=list(tools or ["run_command", "run_shell"]),
                host_scope=dict(host_scope or {}),
                matcher=dict(matcher),
                reason=reason,
                version=1,
                created_by=created_by,
            )
            session.add(record)
            self._bump_policy_revision(session)
            session.commit()
            return record

    def update_command_policy_rule(
        self,
        rule_id: str,
        *,
        name: str | None = None,
        effect: str | None = None,
        matcher: dict[str, Any] | None = None,
        reason: str | None = None,
        host_scope: dict[str, Any] | None = None,
        description: str | None = None,
        tools: list[str] | None = None,
    ):
        with self._sf() as session:
            record = session.get(CommandPolicyRuleRecord, rule_id)
            if record is None:
                return None
            if name is not None:
                record.name = name
            if description is not None:
                record.description = description
            if effect is not None:
                record.effect = effect
            if tools is not None:
                record.tools = list(tools)
            if matcher is not None:
                record.matcher = dict(matcher)
            if reason is not None:
                record.reason = reason
            if host_scope is not None:
                record.host_scope = dict(host_scope)
            record.version = int(record.version or 1) + 1
            record.updated_at = _now()
            self._bump_policy_revision(session)
            session.commit()
            return record

    def toggle_command_policy_rule(self, rule_id: str, *, enabled: bool):
        with self._sf() as session:
            record = session.get(CommandPolicyRuleRecord, rule_id)
            if record is None:
                return None
            record.enabled = enabled
            record.version = int(record.version or 1) + 1
            record.updated_at = _now()
            self._bump_policy_revision(session)
            session.commit()
            return record

    def delete_command_policy_rule(self, rule_id: str) -> bool:
        with self._sf() as session:
            result = session.execute(
                delete(CommandPolicyRuleRecord).where(
                    CommandPolicyRuleRecord.id == rule_id
                )
            )
            if result.rowcount != 1:
                return False
            self._bump_policy_revision(session)
            session.commit()
            return True

    def _bump_tool_policy_revision(self, session) -> int:
        values = self._load_settings(session)
        values["tool_policy_revision"] = (
            int(values.get("tool_policy_revision", 0)) + 1
        )
        self._save_settings(session, values)
        return int(values["tool_policy_revision"])

    def list_tool_policies(self) -> list[ToolPolicyRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ToolPolicyRecord).order_by(ToolPolicyRecord.tool_name)
                )
            )

    def get_tool_policy(self, tool_name: str) -> ToolPolicyRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(ToolPolicyRecord).where(
                    ToolPolicyRecord.tool_name == tool_name
                )
            )

    def get_tool_policy_snapshot(self) -> dict[str, Any]:
        settings = self.get_command_policy_settings()
        policies = {
            record.tool_name: {
                "tool_name": record.tool_name,
                "effect": record.effect,
                "risk_threshold": record.risk_threshold,
                "enabled": bool(record.enabled),
                "note": record.note,
            }
            for record in self.list_tool_policies()
        }
        return {
            "revision": int(settings.get("tool_policy_revision", 0) or 0),
            "policies": policies,
        }

    def upsert_tool_policy(
        self,
        *,
        tool_name: str,
        effect: str,
        risk_threshold: str | None = None,
        enabled: bool = True,
        note: str | None = None,
    ) -> ToolPolicyRecord:
        with self._sf() as session:
            record = session.scalar(
                select(ToolPolicyRecord).where(
                    ToolPolicyRecord.tool_name == tool_name
                )
            )
            if record is None:
                record = ToolPolicyRecord(
                    id=str(uuid.uuid4()),
                    tool_name=tool_name,
                    effect=effect,
                    risk_threshold=risk_threshold,
                    enabled=bool(enabled),
                    note=note,
                )
                session.add(record)
            else:
                record.effect = effect
                record.risk_threshold = risk_threshold
                record.enabled = bool(enabled)
                record.note = note
                record.updated_at = _now()
            self._bump_tool_policy_revision(session)
            session.commit()
            session.refresh(record)
            return record

    def delete_tool_policy(self, tool_name: str) -> bool:
        with self._sf() as session:
            record = session.scalar(
                select(ToolPolicyRecord).where(
                    ToolPolicyRecord.tool_name == tool_name
                )
            )
            if record is None:
                return False
            session.delete(record)
            self._bump_tool_policy_revision(session)
            session.commit()
            return True

    def reset_tool_policies(self) -> int:
        with self._sf() as session:
            records = list(session.scalars(select(ToolPolicyRecord)))
            for record in records:
                session.delete(record)
            if records:
                self._bump_tool_policy_revision(session)
            session.commit()
            return len(records)

    def command_policy_observability(
        self, *, days: int = 7, limit: int = 5000
    ) -> dict[str, Any]:
        since = _now() - timedelta(days=days)
        with self._sf() as session:
            rows = list(
                session.execute(
                    select(RunEventRecord.payload, RunEventRecord.created_at)
                    .where(
                        RunEventRecord.kind == "policy_decision",
                        RunEventRecord.created_at >= since,
                    )
                    .order_by(RunEventRecord.created_at.desc())
                    .limit(limit)
                )
            )

        totals = {
            "decisions": 0,
            "allow": 0,
            "ask": 0,
            "deny": 0,
            "observed_hits": 0,
            "observed_ask": 0,
            "observed_deny": 0,
        }
        by_code: Counter[str] = Counter()
        by_tool: Counter[str] = Counter()
        by_host: Counter[str] = Counter()
        by_day: dict[str, dict[str, int]] = {}
        top_rules: Counter[tuple[str, str, str]] = Counter()
        top_commands: Counter[str] = Counter()

        for payload, created_at in rows:
            if not isinstance(payload, dict):
                continue
            decision = str(payload.get("decision") or "unknown")
            code = str(payload.get("code") or "")
            totals["decisions"] += 1
            if decision in {"allow", "ask", "deny"}:
                totals[decision] += 1
            by_code[code] += 1
            by_tool[str(payload.get("tool") or "")] += 1
            by_host[str(payload.get("host") or "")] += 1

            observed = code == "observe_user_rule" or "observed_effect" in payload
            if observed:
                totals["observed_hits"] += 1
                observed_effect = str(
                    payload.get("observed_effect") or payload.get("decision") or ""
                )
                if observed_effect == "ask":
                    totals["observed_ask"] += 1
                elif observed_effect == "deny":
                    totals["observed_deny"] += 1

            day = created_at.strftime("%Y-%m-%d") if created_at else ""
            if day:
                bucket = by_day.setdefault(
                    day,
                    {"decisions": 0, "allow": 0, "ask": 0, "deny": 0, "observed": 0},
                )
                bucket["decisions"] += 1
                if decision in {"allow", "ask", "deny"}:
                    bucket[decision] += 1
                if observed:
                    bucket["observed"] += 1

            for item in payload.get("matched_rules") or []:
                if not isinstance(item, dict):
                    continue
                top_rules[
                    (
                        str(item.get("rule_id") or ""),
                        str(item.get("rule_name") or ""),
                        str(item.get("effect") or ""),
                    )
                ] += 1

            preview = str(payload.get("command_preview") or "").strip()
            if preview:
                top_commands[preview[:160]] += 1

        return {
            "days": days,
            "truncated": len(rows) >= limit,
            **totals,
            "by_code": [
                {"code": code, "count": count}
                for code, count in by_code.most_common(12)
            ],
            "by_tool": [
                {"tool": tool or "未知", "count": count}
                for tool, count in by_tool.most_common()
            ],
            "by_host": [
                {"host": host or "未知", "count": count}
                for host, count in by_host.most_common(8)
            ],
            "by_day": [
                {"date": day, **values}
                for day, values in sorted(by_day.items())
            ],
            "top_rules": [
                {
                    "rule_id": rule_id,
                    "rule_name": name,
                    "effect": effect,
                    "count": count,
                }
                for (rule_id, name, effect), count in top_rules.most_common(8)
            ],
            "top_commands": [
                {"command": command, "count": count}
                for command, count in top_commands.most_common(8)
            ],
        }
