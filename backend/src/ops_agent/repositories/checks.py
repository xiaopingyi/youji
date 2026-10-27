"""巡检规则、检查结果、隐患与例外仓储。"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import delete, select

from ops_agent.db.models import (
    CheckResultRecord,
    CheckRuleRecord,
    FindingExceptionRecord,
    FindingInstanceRecord,
)
from ops_agent.repositories.base import _now

ACTIVE_FINDING_STATUSES = ("open", "acknowledged", "investigating")
CLOSED_FINDING_STATUSES = ("resolved", "suppressed")


class CheckRepositoryMixin:
    # ---------- rules ----------

    def list_check_rules(
        self,
        *,
        enabled_only: bool = False,
        workspace_id: str | None = None,
        category: str | None = None,
    ) -> list[CheckRuleRecord]:
        with self._sf() as session:
            query = select(CheckRuleRecord).order_by(
                CheckRuleRecord.category,
                CheckRuleRecord.created_at,
                CheckRuleRecord.id,
            )
            if enabled_only:
                query = query.where(CheckRuleRecord.enabled.is_(True))
            if workspace_id is not None:
                query = query.where(
                    (CheckRuleRecord.workspace_id.is_(None))
                    | (CheckRuleRecord.workspace_id == workspace_id)
                )
            if category:
                query = query.where(CheckRuleRecord.category == category)
            return list(session.scalars(query))

    def create_check_rule(self, **fields: Any) -> CheckRuleRecord:
        fields.setdefault("id", str(uuid.uuid4()))
        with self._sf() as session:
            record = CheckRuleRecord(**fields)
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def get_check_rule(self, rule_id: str) -> CheckRuleRecord | None:
        with self._sf() as session:
            return session.get(CheckRuleRecord, rule_id)

    def update_check_rule(
        self, rule_id: str, **fields: Any
    ) -> CheckRuleRecord | None:
        with self._sf() as session:
            record = session.get(CheckRuleRecord, rule_id)
            if record is None:
                return None
            for key, value in fields.items():
                if hasattr(record, key):
                    setattr(record, key, value)
            session.commit()
            session.refresh(record)
            return record

    def delete_check_rule(self, rule_id: str) -> bool:
        with self._sf() as session:
            record = session.get(CheckRuleRecord, rule_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def delete_check_rules(
        self, *, workspace_id: str | None, builtin: bool = False
    ) -> int:
        with self._sf() as session:
            query = delete(CheckRuleRecord).where(
                CheckRuleRecord.workspace_id == workspace_id
            )
            if builtin is False:
                query = query.where(CheckRuleRecord.builtin.is_(False))
            result = session.execute(query)
            session.commit()
            return max(0, int(result.rowcount or 0))

    # ---------- results ----------

    def add_check_result(self, **fields: Any) -> CheckResultRecord:
        fields.setdefault("id", str(uuid.uuid4()))
        with self._sf() as session:
            record = CheckResultRecord(**fields)
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def list_check_results(
        self,
        *,
        workspace_id: str,
        server_id: str | None = None,
        job_id: str | None = None,
        rule_id: str | None = None,
        limit: int = 200,
    ) -> list[CheckResultRecord]:
        with self._sf() as session:
            query = select(CheckResultRecord).where(
                CheckResultRecord.workspace_id == workspace_id
            )
            if server_id:
                query = query.where(CheckResultRecord.server_id == server_id)
            if job_id:
                query = query.where(CheckResultRecord.job_id == job_id)
            if rule_id:
                query = query.where(CheckResultRecord.rule_id == rule_id)
            query = query.order_by(CheckResultRecord.checked_at.desc()).limit(
                max(1, min(int(limit), 1000))
            )
            return list(session.scalars(query))

    def latest_check_results(
        self, *, workspace_id: str, server_id: str | None = None
    ) -> list[CheckResultRecord]:
        """每条规则/服务器只取最近一次结果，供覆盖率与页面展示。"""
        rows = self.list_check_results(
            workspace_id=workspace_id, server_id=server_id, limit=1000
        )
        seen: set[tuple[str, str]] = set()
        latest: list[CheckResultRecord] = []
        for row in rows:
            key = (row.server_id, row.rule_id)
            if key in seen:
                continue
            seen.add(key)
            latest.append(row)
        return latest

    # ---------- findings ----------

    def get_finding(self, finding_id: str) -> FindingInstanceRecord | None:
        with self._sf() as session:
            return session.get(FindingInstanceRecord, finding_id)

    def get_finding_by_key(
        self,
        *,
        workspace_id: str,
        server_id: str,
        rule_id: str,
        fingerprint: str,
    ) -> FindingInstanceRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(FindingInstanceRecord).where(
                    FindingInstanceRecord.workspace_id == workspace_id,
                    FindingInstanceRecord.server_id == server_id,
                    FindingInstanceRecord.rule_id == rule_id,
                    FindingInstanceRecord.fingerprint == fingerprint,
                )
            )

    def create_finding(self, **fields: Any) -> FindingInstanceRecord:
        fields.setdefault("id", str(uuid.uuid4()))
        with self._sf() as session:
            record = FindingInstanceRecord(**fields)
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def update_finding(
        self, finding_id: str, **fields: Any
    ) -> FindingInstanceRecord | None:
        with self._sf() as session:
            record = session.get(FindingInstanceRecord, finding_id)
            if record is None:
                return None
            for key, value in fields.items():
                if hasattr(record, key):
                    setattr(record, key, value)
            session.commit()
            session.refresh(record)
            return record

    def list_findings(
        self,
        *,
        workspace_id: str,
        server_id: str | None = None,
        status: str | None = None,
        severity: str | None = None,
        category: str | None = None,
        limit: int = 500,
    ) -> list[FindingInstanceRecord]:
        with self._sf() as session:
            query = select(FindingInstanceRecord).where(
                FindingInstanceRecord.workspace_id == workspace_id
            )
            if server_id:
                query = query.where(FindingInstanceRecord.server_id == server_id)
            if status:
                if status == "active":
                    query = query.where(
                        FindingInstanceRecord.status.in_(ACTIVE_FINDING_STATUSES)
                    )
                else:
                    query = query.where(FindingInstanceRecord.status == status)
            if severity:
                query = query.where(FindingInstanceRecord.severity == severity)
            if category:
                query = query.where(FindingInstanceRecord.category == category)
            query = query.order_by(
                FindingInstanceRecord.last_seen_at.desc(),
                FindingInstanceRecord.id,
            ).limit(max(1, min(int(limit), 2000)))
            return list(session.scalars(query))

    def count_findings(self, *, workspace_id: str) -> dict[str, int]:
        rows = self.list_findings(workspace_id=workspace_id, limit=2000)
        counts: dict[str, int] = {"open": 0, "acknowledged": 0, "investigating": 0}
        for row in rows:
            if row.status in counts:
                counts[row.status] += 1
        counts["active"] = sum(counts.values())
        return counts

    def resolve_missing_findings(
        self,
        *,
        workspace_id: str,
        server_id: str,
        rule_id: str,
        seen_fingerprints: set[str],
        now: datetime | None = None,
    ) -> int:
        """本轮未再命中的活动隐患自动转为已解决。"""
        when = now or _now()
        with self._sf() as session:
            query = select(FindingInstanceRecord).where(
                FindingInstanceRecord.workspace_id == workspace_id,
                FindingInstanceRecord.server_id == server_id,
                FindingInstanceRecord.rule_id == rule_id,
                FindingInstanceRecord.status.in_(ACTIVE_FINDING_STATUSES),
            )
            resolved = 0
            for record in session.scalars(query):
                if record.fingerprint in seen_fingerprints:
                    continue
                record.status = "resolved"
                record.resolved_at = when
                record.last_checked_at = when
                resolved += 1
            session.commit()
            return resolved

    # ---------- exceptions ----------

    def get_finding_exception(
        self,
        *,
        workspace_id: str,
        server_id: str,
        rule_id: str,
        fingerprint: str,
        now: datetime | None = None,
    ) -> FindingExceptionRecord | None:
        when = now or _now()
        with self._sf() as session:
            record = session.scalar(
                select(FindingExceptionRecord).where(
                    FindingExceptionRecord.workspace_id == workspace_id,
                    FindingExceptionRecord.server_id == server_id,
                    FindingExceptionRecord.rule_id == rule_id,
                    FindingExceptionRecord.fingerprint == fingerprint,
                )
            )
            if record is None:
                return None
            if record.expires_at is not None and record.expires_at <= when:
                session.delete(record)
                session.commit()
                return None
            return record

    def upsert_finding_exception(self, **fields: Any) -> FindingExceptionRecord:
        workspace_id = str(fields["workspace_id"])
        server_id = str(fields["server_id"])
        rule_id = str(fields["rule_id"])
        fingerprint = str(fields["fingerprint"])
        with self._sf() as session:
            record = session.scalar(
                select(FindingExceptionRecord).where(
                    FindingExceptionRecord.workspace_id == workspace_id,
                    FindingExceptionRecord.server_id == server_id,
                    FindingExceptionRecord.rule_id == rule_id,
                    FindingExceptionRecord.fingerprint == fingerprint,
                )
            )
            if record is None:
                fields.setdefault("id", str(uuid.uuid4()))
                record = FindingExceptionRecord(**fields)
                session.add(record)
            else:
                record.reason = str(fields.get("reason") or record.reason)
                record.created_by = str(
                    fields.get("created_by") or record.created_by
                )
                record.expires_at = fields.get("expires_at")
            session.commit()
            session.refresh(record)
            return record

    def list_finding_exceptions(
        self, *, workspace_id: str, server_id: str | None = None
    ) -> list[FindingExceptionRecord]:
        with self._sf() as session:
            query = select(FindingExceptionRecord).where(
                FindingExceptionRecord.workspace_id == workspace_id
            )
            if server_id:
                query = query.where(FindingExceptionRecord.server_id == server_id)
            query = query.order_by(FindingExceptionRecord.created_at.desc())
            return list(session.scalars(query))

    def get_finding_exception_by_id(
        self, exception_id: str
    ) -> FindingExceptionRecord | None:
        with self._sf() as session:
            return session.get(FindingExceptionRecord, exception_id)

    def delete_finding_exception(self, exception_id: str) -> bool:
        with self._sf() as session:
            record = session.get(FindingExceptionRecord, exception_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True
