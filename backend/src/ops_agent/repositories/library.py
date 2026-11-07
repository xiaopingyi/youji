"""资源库、智能体与评测记录。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import func, select

from core.db import (
    AgentRecord,
    AgentVersionRecord,
    EvalResultRecord,
    EvalRunRecord,
    LibraryItemRecord,
    LibraryVersionRecord,
)
from ops_agent.repositories.base import _now


class LibraryRepositoryMixin:
    # ---------- library ----------

    def create_library_item(
        self,
        *,
        kind: str,
        name: str,
        description: str | None,
        content: str,
        catalog_key: str | None = None,
        permissions: dict[str, Any] | None = None,
    ) -> LibraryItemRecord:
        with self._sf() as session:
            record = LibraryItemRecord(
                id=str(uuid.uuid4()),
                kind=kind,
                name=name,
                description=description,
                draft_content=content,
                catalog_key=catalog_key,
                permissions=dict(permissions or {}),
            )
            session.add(record)
            session.commit()
            return record

    def get_library_item_by_catalog(
        self, kind: str, catalog_key: str
    ) -> LibraryItemRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(LibraryItemRecord)
                .where(
                    LibraryItemRecord.kind == kind,
                    LibraryItemRecord.catalog_key == catalog_key,
                )
                .limit(1)
            )

    def list_library_items(self, kind: str | None = None) -> list[LibraryItemRecord]:
        with self._sf() as session:
            stmt = select(LibraryItemRecord).order_by(LibraryItemRecord.created_at.desc())
            if kind is not None:
                stmt = stmt.where(LibraryItemRecord.kind == kind)
            return list(session.scalars(stmt))

    def get_library_item(self, item_id: str) -> LibraryItemRecord | None:
        with self._sf() as session:
            return session.get(LibraryItemRecord, item_id)

    def update_library_item(
        self,
        item_id: str,
        *,
        name: str | None = None,
        description: str | None = None,
        content: str | None = None,
        permissions: dict[str, Any] | None = None,
    ) -> LibraryItemRecord | None:
        with self._sf() as session:
            record = session.get(LibraryItemRecord, item_id)
            if record is None:
                return None
            if name is not None:
                record.name = name
            if description is not None:
                record.description = description
            if content is not None:
                record.draft_content = content
            if permissions is not None:
                record.permissions = dict(permissions)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_library_item(self, item_id: str) -> bool:
        with self._sf() as session:
            record = session.get(LibraryItemRecord, item_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def publish_library_item(self, item_id: str) -> LibraryVersionRecord | None:
        with self._sf() as session:
            item = session.get(LibraryItemRecord, item_id)
            if item is None:
                return None
            current = session.scalar(
                select(func.coalesce(func.max(LibraryVersionRecord.version), 0)).where(
                    LibraryVersionRecord.item_id == item_id
                )
            )
            record = LibraryVersionRecord(
                id=str(uuid.uuid4()),
                item_id=item_id,
                version=int(current or 0) + 1,
                content=item.draft_content,
            )
            session.add(record)
            session.commit()
            return record

    def list_library_versions(self, item_id: str) -> list[LibraryVersionRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(LibraryVersionRecord)
                    .where(LibraryVersionRecord.item_id == item_id)
                    .order_by(LibraryVersionRecord.version.desc())
                )
            )

    def latest_library_version(self, item_id: str) -> LibraryVersionRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(LibraryVersionRecord)
                .where(LibraryVersionRecord.item_id == item_id)
                .order_by(LibraryVersionRecord.version.desc())
                .limit(1)
            )

    def get_library_version(self, version_id: str) -> LibraryVersionRecord | None:
        with self._sf() as session:
            return session.get(LibraryVersionRecord, version_id)

    # ---------- agents ----------

    def create_agent(
        self, *, name: str, description: str | None, draft_config: dict[str, Any]
    ) -> AgentRecord:
        with self._sf() as session:
            record = AgentRecord(
                id=str(uuid.uuid4()),
                name=name,
                description=description,
                draft_config=dict(draft_config),
            )
            session.add(record)
            session.commit()
            return record

    def list_agents(self) -> list[AgentRecord]:
        with self._sf() as session:
            return list(session.scalars(select(AgentRecord).order_by(AgentRecord.created_at.desc())))

    def get_agent(self, agent_id: str) -> AgentRecord | None:
        with self._sf() as session:
            return session.get(AgentRecord, agent_id)

    def update_agent(
        self,
        agent_id: str,
        *,
        name: str | None = None,
        description: str | None = None,
        draft_config: dict[str, Any] | None = None,
    ) -> AgentRecord | None:
        with self._sf() as session:
            record = session.get(AgentRecord, agent_id)
            if record is None:
                return None
            if name is not None:
                record.name = name
            if description is not None:
                record.description = description
            if draft_config is not None:
                record.draft_config = dict(draft_config)
            record.updated_at = _now()
            session.commit()
            return record

    def delete_agent(self, agent_id: str) -> bool:
        with self._sf() as session:
            record = session.get(AgentRecord, agent_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def publish_agent(self, agent_id: str, frozen_config: dict[str, Any]) -> AgentVersionRecord | None:
        with self._sf() as session:
            agent = session.get(AgentRecord, agent_id)
            if agent is None:
                return None
            current = session.scalar(
                select(func.coalesce(func.max(AgentVersionRecord.version), 0)).where(
                    AgentVersionRecord.agent_id == agent_id
                )
            )
            record = AgentVersionRecord(
                id=str(uuid.uuid4()),
                agent_id=agent_id,
                version=int(current or 0) + 1,
                config=dict(frozen_config),
            )
            session.add(record)
            session.flush()
            agent.published_version_id = record.id
            session.commit()
            return record

    def get_agent_version(self, version_id: str) -> AgentVersionRecord | None:
        with self._sf() as session:
            return session.get(AgentVersionRecord, version_id)

    def list_agent_versions(self, agent_id: str) -> list[AgentVersionRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(AgentVersionRecord)
                    .where(AgentVersionRecord.agent_id == agent_id)
                    .order_by(AgentVersionRecord.version.desc())
                )
            )

    # ---------- evaluations ----------

    def create_eval_run(self, *, name: str, variant_a: str, variant_b: str) -> EvalRunRecord:
        with self._sf() as session:
            record = EvalRunRecord(
                id=str(uuid.uuid4()),
                name=name,
                variant_a=variant_a,
                variant_b=variant_b,
                summary={},
            )
            session.add(record)
            session.commit()
            return record

    def finish_eval_run(self, eval_run_id: str, summary: dict[str, Any]) -> None:
        with self._sf() as session:
            record = session.get(EvalRunRecord, eval_run_id)
            if record is None:
                return
            record.summary = dict(summary)
            record.finished_at = _now()
            session.commit()

    def add_eval_result(
        self,
        *,
        eval_run_id: str,
        case_name: str,
        variant: str,
        answer: str | None,
        hit: bool,
        latency_ms: int,
        total_tokens: int,
        error: str | None = None,
    ) -> None:
        with self._sf() as session:
            session.add(
                EvalResultRecord(
                    eval_run_id=eval_run_id,
                    case_name=case_name,
                    variant=variant,
                    answer=answer,
                    hit=hit,
                    latency_ms=latency_ms,
                    total_tokens=total_tokens,
                    error=error,
                )
            )
            session.commit()

    def list_eval_runs(self) -> list[EvalRunRecord]:
        with self._sf() as session:
            return list(
                session.scalars(select(EvalRunRecord).order_by(EvalRunRecord.created_at.desc()))
            )

    def get_eval_run(self, eval_run_id: str) -> EvalRunRecord | None:
        with self._sf() as session:
            return session.get(EvalRunRecord, eval_run_id)

    def list_eval_results(self, eval_run_id: str) -> list[EvalResultRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(EvalResultRecord)
                    .where(EvalResultRecord.eval_run_id == eval_run_id)
                    .order_by(EvalResultRecord.id)
                )
            )

