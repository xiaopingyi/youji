"""Server Wiki 页面、版本与备注仓储。"""

from __future__ import annotations

import hashlib
import uuid
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from ops_agent.db.models import WikiNoteRecord, WikiPageRecord, WikiVersionRecord
from ops_agent.repositories.base import _now


def _hash(content: str) -> str:
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


class WikiRepositoryMixin:
    def get_wiki_page(
        self,
        workspace_id: str,
        scope_type: str,
        scope_id: str,
        category: str,
    ) -> WikiPageRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(WikiPageRecord).where(
                    WikiPageRecord.workspace_id == workspace_id,
                    WikiPageRecord.scope_type == scope_type,
                    WikiPageRecord.scope_id == scope_id,
                    WikiPageRecord.category == category,
                )
            )

    def get_wiki_page_by_id(self, page_id: str) -> WikiPageRecord | None:
        with self._sf() as session:
            return session.get(WikiPageRecord, page_id)

    def list_wiki_pages(
        self,
        workspace_id: str,
        *,
        scope_type: str | None = None,
        scope_id: str | None = None,
    ) -> list[WikiPageRecord]:
        with self._sf() as session:
            query = select(WikiPageRecord).where(
                WikiPageRecord.workspace_id == workspace_id
            )
            if scope_type is not None:
                query = query.where(WikiPageRecord.scope_type == scope_type)
            if scope_id is not None:
                query = query.where(WikiPageRecord.scope_id == scope_id)
            return list(
                session.scalars(
                    query.order_by(
                        WikiPageRecord.scope_type,
                        WikiPageRecord.scope_id,
                        WikiPageRecord.category,
                    )
                )
            )

    def upsert_wiki_page(
        self,
        *,
        workspace_id: str,
        scope_type: str,
        scope_id: str,
        category: str,
        title: str,
        content_md: str,
        content_json: dict[str, Any] | None = None,
        freshness_at: Any = None,
    ) -> tuple[WikiPageRecord, bool]:
        content_hash = _hash(content_md)
        with self._sf() as session:
            page = session.scalar(
                select(WikiPageRecord).where(
                    WikiPageRecord.workspace_id == workspace_id,
                    WikiPageRecord.scope_type == scope_type,
                    WikiPageRecord.scope_id == scope_id,
                    WikiPageRecord.category == category,
                )
            )
            changed = page is None or page.content_hash != content_hash
            if page is None:
                page = WikiPageRecord(
                    id=str(uuid.uuid4()),
                    workspace_id=workspace_id,
                    scope_type=scope_type,
                    scope_id=scope_id,
                    category=category,
                    title=title,
                    content_md=content_md,
                    content_json=dict(content_json or {}),
                    content_hash=content_hash,
                    current_version=1,
                    freshness_at=freshness_at,
                )
                session.add(page)
                session.flush()
                session.add(
                    WikiVersionRecord(
                        id=str(uuid.uuid4()),
                        page_id=page.id,
                        version=1,
                        content_md=content_md,
                        content_hash=content_hash,
                        change_kind="initial",
                    )
                )
            else:
                page.title = title
                page.freshness_at = freshness_at
                if changed:
                    page.content_md = content_md
                    page.content_json = dict(content_json or {})
                    page.content_hash = content_hash
                    page.current_version += 1
                    session.add(
                        WikiVersionRecord(
                            id=str(uuid.uuid4()),
                            page_id=page.id,
                            version=page.current_version,
                            content_md=content_md,
                            content_hash=content_hash,
                            change_kind="refresh",
                        )
                    )
            try:
                session.commit()
            except IntegrityError:
                session.rollback()
                page = session.scalar(
                    select(WikiPageRecord).where(
                        WikiPageRecord.workspace_id == workspace_id,
                        WikiPageRecord.scope_type == scope_type,
                        WikiPageRecord.scope_id == scope_id,
                        WikiPageRecord.category == category,
                    )
                )
                return page, False
            session.refresh(page)
            return page, changed

    def list_wiki_versions(
        self, page_id: str, *, limit: int = 20
    ) -> list[WikiVersionRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(WikiVersionRecord)
                    .where(WikiVersionRecord.page_id == page_id)
                    .order_by(WikiVersionRecord.version.desc())
                    .limit(limit)
                )
            )

    def get_wiki_version(
        self, page_id: str, version: int
    ) -> WikiVersionRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(WikiVersionRecord).where(
                    WikiVersionRecord.page_id == page_id,
                    WikiVersionRecord.version == version,
                )
            )

    def rollback_wiki_page(
        self, page_id: str, version: int
    ) -> WikiPageRecord | None:
        with self._sf() as session:
            page = session.get(WikiPageRecord, page_id)
            target = session.scalar(
                select(WikiVersionRecord).where(
                    WikiVersionRecord.page_id == page_id,
                    WikiVersionRecord.version == version,
                )
            )
            if page is None or target is None:
                return None
            if page.content_hash != target.content_hash:
                page.content_md = target.content_md
                page.content_hash = target.content_hash
                page.current_version += 1
                session.add(
                    WikiVersionRecord(
                        id=str(uuid.uuid4()),
                        page_id=page.id,
                        version=page.current_version,
                        content_md=target.content_md,
                        content_hash=target.content_hash,
                        change_kind="rollback",
                    )
                )
                page.updated_at = _now()
                session.commit()
            session.refresh(page)
            return page

    def set_wiki_version_pinned(
        self, page_id: str, version: int, pinned: bool
    ) -> WikiVersionRecord | None:
        with self._sf() as session:
            record = session.scalar(
                select(WikiVersionRecord).where(
                    WikiVersionRecord.page_id == page_id,
                    WikiVersionRecord.version == version,
                )
            )
            if record is None:
                return None
            record.pinned = bool(pinned)
            session.commit()
            session.refresh(record)
            return record

    def get_wiki_note(self, page_id: str) -> WikiNoteRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(WikiNoteRecord).where(WikiNoteRecord.page_id == page_id)
            )

    def upsert_wiki_note(
        self, page_id: str, content_md: str, *, updated_by: str = "local-user"
    ) -> WikiNoteRecord:
        with self._sf() as session:
            note = session.scalar(
                select(WikiNoteRecord).where(WikiNoteRecord.page_id == page_id)
            )
            if note is None:
                note = WikiNoteRecord(
                    id=str(uuid.uuid4()),
                    page_id=page_id,
                    content_md=content_md,
                    updated_by=updated_by,
                )
                session.add(note)
            else:
                note.content_md = content_md
                note.updated_by = updated_by
                note.updated_at = _now()
            session.commit()
            session.refresh(note)
            return note

    def search_wiki_pages(
        self, workspace_id: str, query: str, *, limit: int = 20
    ) -> list[WikiPageRecord]:
        term = f"%{query.strip()}%"
        with self._sf() as session:
            return list(
                session.scalars(
                    select(WikiPageRecord)
                    .where(
                        WikiPageRecord.workspace_id == workspace_id,
                        (WikiPageRecord.title.like(term))
                        | (WikiPageRecord.content_md.like(term)),
                    )
                    .order_by(WikiPageRecord.updated_at.desc())
                    .limit(limit)
                )
            )

    def count_wiki_pages(self, workspace_id: str) -> int:
        with self._sf() as session:
            return int(
                session.scalar(
                    select(func.count()).select_from(WikiPageRecord).where(
                        WikiPageRecord.workspace_id == workspace_id
                    )
                )
                or 0
            )
