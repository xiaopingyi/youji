"""项目共享记忆、事实版本与跨会话原文检索。"""

from __future__ import annotations

import math
import uuid
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import and_, func, or_, select

from core.db import (
    AppSettingsRecord,
    MemoryEntryRecord,
    MemoryJobRecord,
    MemoryRevisionRecord,
    MemorySourceRecord,
    MemorySuppressionRecord,
    SessionEventRecord,
    SessionRecord,
    WorkspaceRecord,
)
from ops_agent.repositories.base import _now, _search_terms, _snippet

PIPELINE_VERSION = "1"
EVENT_CANDIDATE_LIMIT = 8000
MEMORY_CANDIDATE_LIMIT = 2000
VECTOR_MIN_SIMILARITY = 0.22


def _normalize_identity(value: str | None) -> str:
    return " ".join(str(value or "").lower().split())[:200]


def _environment_key(alias: str | None) -> str:
    return _normalize_identity(alias)


def _escape_like(term: str) -> str:
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _cosine(left: list[float] | None, right: list[float] | None) -> float:
    if not left or not right:
        return 0.0
    left_norm = math.sqrt(sum(value * value for value in left)) or 1.0
    right_norm = math.sqrt(sum(value * value for value in right)) or 1.0
    dot = sum(a * b for a, b in zip(left, right))
    return max(-1.0, min(1.0, dot / (left_norm * right_norm)))


class MemoryRepositoryMixin:
    # ---------- scope versions ----------

    def bump_workspace_revision(self, workspace_id: str) -> int:
        with self._sf() as session:
            record = session.get(WorkspaceRecord, workspace_id)
            if record is None:
                return 0
            record.retrieval_revision = int(record.retrieval_revision or 0) + 1
            session.commit()
            return int(record.retrieval_revision)

    def bump_global_knowledge_revision(self) -> int:
        with self._sf() as session:
            record = session.get(AppSettingsRecord, "default")
            if record is None:
                record = AppSettingsRecord(id="default")
                session.add(record)
            record.global_knowledge_revision = int(
                record.global_knowledge_revision or 0
            ) + 1
            session.commit()
            return int(record.global_knowledge_revision)

    def get_scope_versions(self, workspace_id: str | None) -> dict[str, int]:
        with self._sf() as session:
            workspace_revision = 0
            if workspace_id:
                workspace = session.get(WorkspaceRecord, workspace_id)
                workspace_revision = (
                    int(workspace.retrieval_revision or 0)
                    if workspace is not None
                    else 0
                )
            settings = session.get(AppSettingsRecord, "default")
            return {
                "workspace_revision": workspace_revision,
                "global_knowledge_revision": int(
                    getattr(settings, "global_knowledge_revision", 0) or 0
                ),
            }

    # ---------- memory identity / revisions ----------

    def find_memory_entry(
        self,
        workspace_id: str,
        *,
        environment_alias: str | None,
        entity: str,
        predicate: str,
    ) -> MemoryEntryRecord | None:
        key = _environment_key(environment_alias)
        with self._sf() as session:
            return session.scalar(
                select(MemoryEntryRecord).where(
                    MemoryEntryRecord.workspace_id == workspace_id,
                    MemoryEntryRecord.environment_key == key,
                    MemoryEntryRecord.entity == _normalize_identity(entity),
                    MemoryEntryRecord.predicate == _normalize_identity(predicate),
                )
            )

    def create_memory_entry(
        self,
        *,
        workspace_id: str,
        environment_alias: str | None,
        kind: str,
        entity: str,
        predicate: str,
        status: str = "active",
    ) -> MemoryEntryRecord:
        with self._sf() as session:
            record = MemoryEntryRecord(
                id=str(uuid.uuid4()),
                workspace_id=workspace_id,
                environment_alias=environment_alias,
                environment_key=_environment_key(environment_alias),
                kind=kind or "fact",
                entity=_normalize_identity(entity),
                predicate=_normalize_identity(predicate),
                status=status,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            self.bump_workspace_revision(workspace_id)
            return record

    def add_memory_revision(
        self,
        entry_id: str,
        *,
        content: str,
        content_hash: str,
        origin: str,
        embedding: list[float] | None,
        embedding_model_key: str,
        embedding_status: str,
        valid_from: datetime | None = None,
    ) -> MemoryRevisionRecord:
        with self._sf() as session:
            entry = session.get(MemoryEntryRecord, entry_id)
            if entry is None:
                raise ValueError("记忆条目不存在")
            revision_no = int(
                session.scalar(
                    select(func.coalesce(func.max(MemoryRevisionRecord.revision_no), 0)).where(
                        MemoryRevisionRecord.entry_id == entry_id
                    )
                )
                or 0
            ) + 1
            record = MemoryRevisionRecord(
                id=str(uuid.uuid4()),
                entry_id=entry_id,
                revision_no=revision_no,
                content=content.strip(),
                content_hash=content_hash,
                origin=origin,
                valid_from=valid_from or _now(),
                embedding=embedding,
                embedding_model_key=embedding_model_key,
                embedding_status=embedding_status,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            self.bump_workspace_revision(entry.workspace_id)
            return record

    def add_memory_source(
        self,
        revision_id: str,
        *,
        source_type: str,
        source_id: str,
        source_session_id: str | None = None,
        source_time: datetime | None = None,
        source_content_hash: str | None = None,
        readable: bool = True,
    ) -> MemorySourceRecord | None:
        with self._sf() as session:
            existing = session.scalar(
                select(MemorySourceRecord).where(
                    MemorySourceRecord.revision_id == revision_id,
                    MemorySourceRecord.source_type == source_type,
                    MemorySourceRecord.source_id == source_id,
                )
            )
            if existing is not None:
                if readable and not existing.readable:
                    existing.readable = True
                    session.commit()
                return existing
            record = MemorySourceRecord(
                revision_id=revision_id,
                source_type=source_type,
                source_id=source_id,
                source_session_id=source_session_id,
                source_time=source_time,
                source_content_hash=source_content_hash,
                readable=readable,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def get_memory_revision(self, revision_id: str) -> MemoryRevisionRecord | None:
        with self._sf() as session:
            return session.get(MemoryRevisionRecord, revision_id)

    def list_memory_revisions(self, entry_id: str) -> list[MemoryRevisionRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(MemoryRevisionRecord)
                    .where(MemoryRevisionRecord.entry_id == entry_id)
                    .order_by(MemoryRevisionRecord.revision_no.desc())
                )
            )

    def set_revision_embedding(
        self,
        revision_id: str,
        *,
        embedding: list[float] | None,
        embedding_model_key: str,
        embedding_status: str,
    ) -> MemoryRevisionRecord | None:
        with self._sf() as session:
            record = session.get(MemoryRevisionRecord, revision_id)
            if record is None:
                return None
            record.embedding = embedding
            record.embedding_model_key = embedding_model_key
            record.embedding_status = embedding_status
            session.commit()
            session.refresh(record)
            return record

    def list_session_memory_revisions(self, session_id: str) -> list[MemoryRevisionRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(MemoryRevisionRecord)
                    .join(
                        MemorySourceRecord,
                        MemorySourceRecord.revision_id == MemoryRevisionRecord.id,
                    )
                    .where(MemorySourceRecord.source_session_id == session_id)
                    .distinct()
                )
            )

    def revision_has_readable_sources(self, revision_id: str) -> bool:
        with self._sf() as session:
            return bool(
                session.scalar(
                    select(func.count(MemorySourceRecord.id)).where(
                        MemorySourceRecord.revision_id == revision_id,
                        MemorySourceRecord.readable.is_(True),
                    )
                )
            )

    def set_session_memory_sources_readable(
        self, session_id: str, readable: bool
    ) -> int:
        with self._sf() as session:
            records = list(
                session.scalars(
                    select(MemorySourceRecord).where(
                        MemorySourceRecord.source_session_id == session_id
                    )
                )
            )
            for record in records:
                record.readable = readable
            session.commit()
            return len(records)

    def list_memory_sources(self, revision_id: str) -> list[MemorySourceRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(MemorySourceRecord)
                    .where(MemorySourceRecord.revision_id == revision_id)
                    .order_by(MemorySourceRecord.id)
                )
            )

    def set_memory_current(
        self,
        entry_id: str,
        revision_id: str,
        *,
        status: str = "active",
    ) -> MemoryEntryRecord | None:
        with self._sf() as session:
            entry = session.get(MemoryEntryRecord, entry_id)
            revision = session.get(MemoryRevisionRecord, revision_id)
            if entry is None or revision is None or revision.entry_id != entry_id:
                return None
            now = _now()
            for item in session.scalars(
                select(MemoryRevisionRecord).where(
                    MemoryRevisionRecord.entry_id == entry_id,
                    MemoryRevisionRecord.id != revision_id,
                    MemoryRevisionRecord.valid_to.is_(None),
                )
            ):
                item.valid_to = now
            revision.valid_to = None
            if revision.embedding_status == "conflict":
                revision.embedding_status = "ready"
            entry.current_revision_id = revision_id
            entry.status = status
            entry.updated_at = now
            session.commit()
            session.refresh(entry)
            self.bump_workspace_revision(entry.workspace_id)
            return entry

    def set_memory_status(self, entry_id: str, status: str) -> MemoryEntryRecord | None:
        with self._sf() as session:
            record = session.get(MemoryEntryRecord, entry_id)
            if record is None:
                return None
            record.status = status
            record.updated_at = _now()
            session.commit()
            session.refresh(record)
            self.bump_workspace_revision(record.workspace_id)
            return record

    def get_memory_entry(
        self, entry_id: str, *, workspace_id: str | None = None
    ) -> MemoryEntryRecord | None:
        with self._sf() as session:
            record = session.get(MemoryEntryRecord, entry_id)
            if record is None:
                return None
            if workspace_id is not None and record.workspace_id != workspace_id:
                return None
            return record

    def list_memory_entries(
        self,
        workspace_id: str,
        *,
        statuses: tuple[str, ...] | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> list[MemoryEntryRecord]:
        with self._sf() as session:
            stmt = select(MemoryEntryRecord).where(
                MemoryEntryRecord.workspace_id == workspace_id
            )
            if statuses:
                stmt = stmt.where(MemoryEntryRecord.status.in_(statuses))
            return list(
                session.scalars(
                    stmt.order_by(MemoryEntryRecord.updated_at.desc())
                    .offset(max(0, offset))
                    .limit(max(1, min(limit, 500)))
                )
            )

    def memory_status_counts(self, workspace_id: str) -> dict[str, int]:
        with self._sf() as session:
            rows = session.execute(
                select(MemoryEntryRecord.status, func.count(MemoryEntryRecord.id))
                .where(MemoryEntryRecord.workspace_id == workspace_id)
                .group_by(MemoryEntryRecord.status)
            ).all()
            jobs = session.execute(
                select(MemoryJobRecord.state, func.count(MemoryJobRecord.id))
                .where(MemoryJobRecord.workspace_id == workspace_id)
                .group_by(MemoryJobRecord.state)
            ).all()
        counts = {str(status): int(count) for status, count in rows}
        return {
            "active": counts.get("active", 0),
            "conflict": counts.get("conflict", 0),
            "forgotten": counts.get("forgotten", 0),
            "jobs_pending": sum(
                int(count) for state, count in jobs if state in ("pending", "running")
            ),
            "jobs_failed": sum(
                int(count) for state, count in jobs if state == "failed"
            ),
        }

    # ---------- suppression ----------

    def add_memory_suppression(
        self,
        *,
        workspace_id: str,
        entry_id: str | None = None,
        source_type: str | None = None,
        source_id: str | None = None,
        reason: str | None = None,
    ) -> MemorySuppressionRecord:
        with self._sf() as session:
            record = MemorySuppressionRecord(
                workspace_id=workspace_id,
                entry_id=entry_id,
                source_type=source_type,
                source_id=source_id,
                reason=reason,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def clear_memory_suppression(
        self, workspace_id: str, entry_id: str
    ) -> int:
        with self._sf() as session:
            records = list(
                session.scalars(
                    select(MemorySuppressionRecord).where(
                        MemorySuppressionRecord.workspace_id == workspace_id,
                        MemorySuppressionRecord.entry_id == entry_id,
                    )
                )
            )
            for record in records:
                session.delete(record)
            session.commit()
            return len(records)

    def is_memory_suppressed(
        self,
        workspace_id: str,
        *,
        entry_id: str | None = None,
        source_type: str | None = None,
        source_id: str | None = None,
    ) -> bool:
        with self._sf() as session:
            clauses = []
            if entry_id:
                clauses.append(MemorySuppressionRecord.entry_id == entry_id)
            if source_type and source_id:
                clauses.append(
                    and_(
                        MemorySuppressionRecord.source_type == source_type,
                        MemorySuppressionRecord.source_id == source_id,
                    )
                )
            if not clauses:
                return False
            return (
                session.scalar(
                    select(func.count(MemorySuppressionRecord.id)).where(
                        MemorySuppressionRecord.workspace_id == workspace_id,
                        or_(*clauses),
                    )
                )
                or 0
            ) > 0

    # ---------- jobs ----------

    def enqueue_memory_job(self, *, workspace_id: str, run_id: str) -> MemoryJobRecord:
        now = _now()
        with self._sf() as session:
            existing = session.scalar(
                select(MemoryJobRecord).where(
                    MemoryJobRecord.workspace_id == workspace_id,
                    MemoryJobRecord.source_type == "run",
                    MemoryJobRecord.source_id == run_id,
                    MemoryJobRecord.pipeline_version == PIPELINE_VERSION,
                )
            )
            if existing is not None:
                return existing
            record = MemoryJobRecord(
                workspace_id=workspace_id,
                source_type="run",
                source_id=run_id,
                pipeline_version=PIPELINE_VERSION,
                state="pending",
                attempts=0,
                not_before=now,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def claim_next_memory_job(self) -> MemoryJobRecord | None:
        now = _now()
        with self._sf() as session:
            stmt = (
                select(MemoryJobRecord)
                .where(
                    MemoryJobRecord.state == "pending",
                    MemoryJobRecord.not_before <= now,
                )
                .order_by(MemoryJobRecord.id)
                .limit(1)
            )
            if self.dialect == "postgresql":
                stmt = stmt.with_for_update(skip_locked=True)
            record = session.scalar(stmt)
            if record is None:
                return None
            record.state = "running"
            record.attempts = int(record.attempts or 0) + 1
            session.commit()
            session.refresh(record)
            return record

    def finish_memory_job(self, job_id: int) -> None:
        with self._sf() as session:
            record = session.get(MemoryJobRecord, job_id)
            if record is not None:
                record.state = "ready"
                record.error_code = None
                session.commit()

    def fail_memory_job(
        self, job_id: int, *, error_code: str, retry_delay_seconds: int = 60
    ) -> None:
        with self._sf() as session:
            record = session.get(MemoryJobRecord, job_id)
            if record is None:
                return
            if int(record.attempts or 0) >= 3:
                record.state = "failed"
            else:
                record.state = "pending"
            record.error_code = error_code[:200]
            record.not_before = _now() + timedelta(
                seconds=max(5, retry_delay_seconds)
            )
            session.commit()

    def reset_stale_memory_jobs(self, *, older_than_minutes: int = 30) -> int:
        cutoff = _now() - timedelta(minutes=max(1, older_than_minutes))
        with self._sf() as session:
            records = list(
                session.scalars(
                    select(MemoryJobRecord).where(
                        MemoryJobRecord.state == "running",
                        MemoryJobRecord.updated_at <= cutoff,
                    )
                )
            )
            for record in records:
                record.state = "pending"
            session.commit()
            return len(records)

    # ---------- cross-session event search ----------

    def search_workspace_events(
        self,
        workspace_id: str,
        query: str,
        *,
        limit: int = 5,
        exclude_session_id: str | None = None,
        exclude_run_id: str | None = None,
        include_unshared_session_id: str | None = None,
    ) -> dict[str, Any]:
        terms = _search_terms(query)
        if not terms:
            return {"results": [], "degraded": False, "candidate_truncated": False}
        with self._sf() as session:
            session_stmt = select(SessionRecord.id).where(
                SessionRecord.workspace_id == workspace_id
            )
            session_ids = list(session.scalars(session_stmt))
            shared_ids = set(
                session.scalars(
                    select(SessionRecord.id).where(
                        SessionRecord.workspace_id == workspace_id,
                        SessionRecord.share_memory.is_(True),
                    )
                )
                or []
            )
            if exclude_session_id:
                shared_ids.discard(exclude_session_id)
                session_ids = [
                    item for item in session_ids if item != exclude_session_id
                ]
            if include_unshared_session_id and include_unshared_session_id in session_ids:
                shared_ids.add(include_unshared_session_id)
            if not shared_ids:
                return {"results": [], "degraded": False, "candidate_truncated": False}
            content_clause = or_(
                *[
                    SessionEventRecord.content.ilike(
                        f"%{_escape_like(term)}%", escape="\\"
                    )
                    for term in terms
                ]
            )
            suppressed_runs = set(
                session.scalars(
                    select(MemorySuppressionRecord.source_id).where(
                        MemorySuppressionRecord.workspace_id == workspace_id,
                        MemorySuppressionRecord.source_type == "run",
                    )
                )
                or []
            )
            stmt = (
                select(SessionEventRecord)
                .where(
                    SessionEventRecord.session_id.in_(shared_ids),
                    content_clause,
                )
                .order_by(SessionEventRecord.id.desc())
                .limit(EVENT_CANDIDATE_LIMIT + 1)
            )
            if suppressed_runs:
                stmt = stmt.where(
                    or_(
                        SessionEventRecord.run_id.is_(None),
                        SessionEventRecord.run_id.notin_(suppressed_runs),
                    )
                )
            records = list(session.scalars(stmt))
        truncated = len(records) > EVENT_CANDIDATE_LIMIT
        records = records[:EVENT_CANDIDATE_LIMIT]
        scored: list[tuple[int, SessionEventRecord]] = []
        for record in records:
            if record.kind == "compaction":
                continue
            if exclude_run_id is not None and record.run_id == exclude_run_id:
                continue
            payload = record.payload or {}
            if payload.get("retention_expired"):
                continue
            content = record.content or ""
            if not content.strip():
                continue
            lowered = content.lower()
            score = sum(lowered.count(term) for term in terms)
            if score:
                scored.append((score, record))
        scored.sort(key=lambda item: (-item[0], -item[1].id))
        results = []
        for score, record in scored[: max(1, min(limit, 20))]:
            results.append(
                {
                    "type": "history",
                    "event_id": record.id,
                    "run_id": record.run_id,
                    "session_id": record.session_id,
                    "kind": record.kind,
                    "role": record.role,
                    "tool_name": record.tool_name,
                    "ref": (record.payload or {}).get("ref"),
                    "score": score,
                    "snippet": _snippet(record.content or "", terms, limit=360),
                    "created_at": record.created_at.isoformat()
                    if record.created_at
                    else None,
                }
            )
        return {
            "results": results,
            "degraded": False,
            "candidate_truncated": truncated,
        }

    def get_workspace_event(
        self,
        event_id: int,
        *,
        workspace_id: str,
        allow_session_id: str | None = None,
    ) -> tuple[SessionEventRecord, SessionRecord] | None:
        with self._sf() as session:
            event = session.get(SessionEventRecord, event_id)
            if event is None:
                return None
            session_record = session.get(SessionRecord, event.session_id)
            if session_record is None or session_record.workspace_id != workspace_id:
                return None
            if not session_record.share_memory and session_record.id != allow_session_id:
                return None
            return event, session_record

    # ---------- memory search ----------

    def search_memories(
        self,
        workspace_id: str,
        query: str,
        *,
        query_vector: list[float] | None = None,
        environment_alias: str | None = None,
        top_k: int = 5,
    ) -> list[dict[str, Any]]:
        terms = _search_terms(query)
        environment_key = _environment_key(environment_alias)
        with self._sf() as session:
            stmt = (
                select(MemoryEntryRecord, MemoryRevisionRecord)
                .join(
                    MemoryRevisionRecord,
                    MemoryRevisionRecord.id == MemoryEntryRecord.current_revision_id,
                )
                .where(
                    MemoryEntryRecord.workspace_id == workspace_id,
                    MemoryEntryRecord.status == "active",
                )
                .limit(MEMORY_CANDIDATE_LIMIT)
            )
            if environment_key:
                stmt = stmt.where(
                    MemoryEntryRecord.environment_key.in_(["", environment_key])
                )
            else:
                stmt = stmt.where(MemoryEntryRecord.environment_key == "")
            rows = session.execute(stmt).all()
        scored: list[tuple[float, MemoryEntryRecord, MemoryRevisionRecord]] = []
        for entry, revision in rows:
            content = revision.content or ""
            lowered = content.lower()
            keyword_score = sum(lowered.count(term) for term in terms) if terms else 0
            similarity = _cosine(query_vector, revision.embedding)
            if keyword_score:
                score = 1.0 + min(keyword_score, 8) * 0.25 + max(0.0, similarity) * 0.6
            elif similarity >= VECTOR_MIN_SIMILARITY:
                score = similarity
            else:
                continue
            scored.append((score, entry, revision))
        scored.sort(key=lambda item: item[0], reverse=True)
        results: list[dict[str, Any]] = []
        for score, entry, revision in scored[: max(1, min(top_k, 20))]:
            sources = self.list_memory_sources(revision.id)
            readable_source = next((item for item in sources if item.readable), None)
            results.append(
                {
                    "type": "memory",
                    "memory_id": entry.id,
                    "revision_id": revision.id,
                    "kind": entry.kind,
                    "entity": entry.entity,
                    "predicate": entry.predicate,
                    "environment_alias": entry.environment_alias,
                    "content": revision.content,
                    "score": round(float(score), 6),
                    "valid_from": revision.valid_from.isoformat()
                    if revision.valid_from
                    else None,
                    "source_session_id": readable_source.source_session_id
                    if readable_source
                    else None,
                    "source_type": readable_source.source_type
                    if readable_source
                    else None,
                    "source_id": readable_source.source_id
                    if readable_source
                    else None,
                    "readable": valid_source_readable(sources),
                }
            )
        return results

    def list_workspace_sessions(self, workspace_id: str) -> list[SessionRecord]:
        return self.list_sessions(workspace_id=workspace_id)


def valid_source_readable(sources: list[MemorySourceRecord]) -> bool:
    return any(item.readable for item in sources)
