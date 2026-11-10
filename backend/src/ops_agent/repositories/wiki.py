"""Server Wiki 页面、版本与备注仓储。"""

from __future__ import annotations

import hashlib
import logging
import uuid
from typing import Any

from sqlalchemy import delete, func, or_, select, text
from sqlalchemy.exc import IntegrityError

from ops_agent.db.models import (
    WikiChunkRecord,
    WikiNoteRecord,
    WikiPageRecord,
    WikiVersionRecord,
)
from ops_agent.repositories.base import _now, _search_terms
from ops_agent.wiki_index import chunk_wiki_markdown, cosine, fts_tokens

logger = logging.getLogger(__name__)

WIKI_VECTOR_MIN_SCORE = 0.45
# 真实 20 页/40 问：正确页最低 0.384、错误页最高 0.892；
# 0.45 只作弱相关下限，最终排序由 FTS + 向量 RRF 决定。
WIKI_EMBED_MAX_ATTEMPTS = 3
WIKI_EMBED_BATCH_SIZE = 4
WIKI_EMBED_TIMEOUT_SECONDS = 20.0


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

    def get_wiki_pages_by_ids(
        self, page_ids: list[str]
    ) -> dict[str, WikiPageRecord]:
        ids = [str(page_id) for page_id in page_ids if page_id]
        if not ids:
            return {}
        with self._sf() as session:
            pages = list(
                session.scalars(
                    select(WikiPageRecord).where(WikiPageRecord.id.in_(ids))
                )
            )
        return {page.id: page for page in pages}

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
            title_changed = False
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
                title_changed = page.title != title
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
            needs_rebuild = changed or title_changed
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
            if needs_rebuild:
                try:
                    self.rebuild_wiki_index(page)
                except Exception:
                    logger.warning(
                        "Wiki 页面写入后重建索引失败：page=%s",
                        page.id,
                        exc_info=True,
                    )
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
            changed = False
            if page.content_hash != target.content_hash:
                changed = True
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
            if changed:
                try:
                    self.rebuild_wiki_index(page)
                except Exception:
                    logger.warning(
                        "Wiki 回滚后重建索引失败：page=%s",
                        page.id,
                        exc_info=True,
                    )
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
            page = session.get(WikiPageRecord, page_id)
            if page is not None:
                try:
                    self.rebuild_wiki_index(page)
                except Exception:
                    logger.warning(
                        "Wiki 备注写入后重建索引失败：page=%s",
                        page_id,
                        exc_info=True,
                    )
            return note

    def search_wiki_pages(
        self, workspace_id: str, query: str, *, limit: int = 20
    ) -> list[WikiPageRecord]:
        raw = str(query or "").strip()
        if not raw:
            return []
        terms = _search_terms(raw)
        if not terms:
            # 单字等极短查询没有二元组，退回子串匹配
            terms = [raw.lower()]
        terms = [
            term.replace("%", "").replace("_", "").strip() for term in terms
        ]
        terms = list(dict.fromkeys(term for term in terms if term))
        if not terms:
            return []
        limit = max(1, min(int(limit), 50))
        clauses = []
        for term in terms:
            pattern = f"%{term}%"
            clauses.append(WikiPageRecord.title.ilike(pattern))
            clauses.append(WikiPageRecord.content_md.ilike(pattern))
        with self._sf() as session:
            rows = list(
                session.scalars(
                    select(WikiPageRecord)
                    .where(
                        WikiPageRecord.workspace_id == workspace_id,
                        or_(*clauses),
                    )
                    .order_by(WikiPageRecord.updated_at.desc())
                    .limit(min(max(limit * 20, 100), 500))
                )
            )
        scored: list[tuple[int, WikiPageRecord]] = []
        for page in rows:
            title = (page.title or "").lower()
            content = (page.content_md or "").lower()
            title_hits = sum(min(title.count(term), 5) for term in terms)
            content_hits = sum(min(content.count(term), 5) for term in terms)
            coverage = sum(1 for term in terms if term in title or term in content)
            scored.append((title_hits * 5 + content_hits + coverage * 2, page))
        scored.sort(key=lambda item: item[0], reverse=True)
        return [page for _, page in scored[:limit]]

    def _ensure_wiki_fts(self, session: Any) -> bool:
        bind = session.get_bind()
        if bind is None or bind.dialect.name != "sqlite":
            return False
        try:
            session.execute(
                text(
                    "CREATE VIRTUAL TABLE IF NOT EXISTS wiki_chunks_fts USING fts5("
                    "chunk_id UNINDEXED, page_id UNINDEXED, workspace_id UNINDEXED,"
                    " title, tokens, tokenize='unicode61')"
                )
            )
            return True
        except Exception as exc:  # FTS5 不可用时保留词项检索降级
            logger.warning("Wiki FTS5 不可用，降级为词项检索：%s", exc)
            return False

    def rebuild_wiki_index(self, page: WikiPageRecord) -> int:
        chunks = chunk_wiki_markdown(page.title, page.content_md or "")
        with self._sf() as session:
            note = session.scalar(
                select(WikiNoteRecord).where(WikiNoteRecord.page_id == page.id)
            )
            note_text = str(getattr(note, "content_md", "") or "").strip()
            if note_text:
                chunks.append(
                    {
                        "heading": "人工备注",
                        "content": f"人工备注\n{note_text}"[:1600],
                    }
                )
            fts_ok = self._ensure_wiki_fts(session)
            session.execute(
                delete(WikiChunkRecord).where(WikiChunkRecord.page_id == page.id)
            )
            if fts_ok:
                try:
                    session.execute(
                        text(
                            "DELETE FROM wiki_chunks_fts WHERE page_id = :page_id"
                        ),
                        {"page_id": page.id},
                    )
                except Exception:
                    fts_ok = False
            for seq, item in enumerate(chunks):
                chunk = WikiChunkRecord(
                    page_id=page.id,
                    workspace_id=page.workspace_id,
                    seq=seq,
                    heading=item["heading"],
                    content=item["content"],
                    content_hash=page.content_hash,
                    embedding_status="pending",
                )
                session.add(chunk)
                session.flush()
                if fts_ok:
                    session.execute(
                        text(
                            "INSERT INTO wiki_chunks_fts("
                            "chunk_id, page_id, workspace_id, title, tokens"
                            ") VALUES (:chunk_id, :page_id, :workspace_id, :title, :tokens)"
                        ),
                        {
                            "chunk_id": chunk.id,
                            "page_id": page.id,
                            "workspace_id": page.workspace_id,
                            "title": page.title,
                            "tokens": fts_tokens(
                                f"{page.title} {item['heading']} {item['content']}"
                            ),
                        },
                    )
            session.commit()
        try:
            self.bump_workspace_revision(page.workspace_id)
        except Exception:
            logger.warning("Wiki 索引更新后刷新项目版本失败", exc_info=True)
        return len(chunks)

    def backfill_wiki_index(self, workspace_id: str | None = None) -> int:
        with self._sf() as session:
            page_stmt = select(WikiPageRecord)
            if workspace_id:
                page_stmt = page_stmt.where(
                    WikiPageRecord.workspace_id == workspace_id
                )
            pages = list(session.scalars(page_stmt))
            rows = session.execute(
                select(WikiChunkRecord.page_id, WikiChunkRecord.content_hash)
            ).all()
        existing: dict[str, set[str]] = {}
        for page_id, content_hash in rows:
            existing.setdefault(str(page_id), set()).add(str(content_hash))
        rebuilt = 0
        for page in pages:
            if existing.get(page.id) == {page.content_hash}:
                continue
            self.rebuild_wiki_index(page)
            rebuilt += 1
        return rebuilt

    def ensure_wiki_embeddings(
        self,
        embedder: Any,
        *,
        workspace_id: str | None = None,
        limit: int = 32,
    ) -> int:
        if embedder is None:
            return 0
        model_key = str(getattr(embedder, "cache_key", "") or "")
        limit = max(1, min(int(limit), 128))
        with self._sf() as session:
            stmt = (
                select(WikiChunkRecord)
                .where(
                    or_(
                        WikiChunkRecord.embedding_status != "ready",
                        WikiChunkRecord.embedding_model_key.is_(None),
                        WikiChunkRecord.embedding_model_key != model_key,
                    )
                )
                .order_by(WikiChunkRecord.id)
                .limit(limit)
            )
            if workspace_id:
                stmt = stmt.where(WikiChunkRecord.workspace_id == workspace_id)
            chunks = list(session.scalars(stmt))
            pending = [
                chunk
                for chunk in chunks
                if not (
                    chunk.embedding_status == "error"
                    and chunk.embedding_model_key == model_key
                    and chunk.embedding_attempts >= WIKI_EMBED_MAX_ATTEMPTS
                )
            ]
            if not pending:
                return 0
            embedded = 0
            for start in range(0, len(pending), WIKI_EMBED_BATCH_SIZE):
                batch = pending[start : start + WIKI_EMBED_BATCH_SIZE]
                try:
                    vectors = embedder.embed(
                        [chunk.content for chunk in batch],
                        timeout_seconds=WIKI_EMBED_TIMEOUT_SECONDS,
                        attempts=1,
                    )
                    if len(vectors) != len(batch):
                        raise ValueError("嵌入数量与请求不一致")
                except Exception as exc:
                    logger.warning("Wiki 分块 embedding 批次失败：%s", exc)
                    for chunk in batch:
                        chunk.embedding_attempts = (
                            int(chunk.embedding_attempts or 0) + 1
                        )
                        chunk.embedding_status = "error"
                        chunk.embedding_model_key = model_key
                    session.commit()
                    break
                for chunk, vector in zip(batch, vectors):
                    chunk.embedding = list(vector)
                    chunk.embedding_model_key = model_key
                    chunk.embedding_status = "ready"
                    chunk.embedding_attempts = 0
                session.commit()
                embedded += len(batch)
        return embedded

    def search_wiki_chunks_fts(
        self, workspace_id: str, query: str, *, limit: int = 50
    ) -> list[int]:
        tokens = fts_tokens(query).split()
        if not tokens:
            return []
        match = " OR ".join(f'"{token}"' for token in tokens)
        with self._sf() as session:
            if not self._ensure_wiki_fts(session):
                return []
            try:
                rows = session.execute(
                    text(
                        "SELECT wiki_chunks_fts.chunk_id"
                        " FROM wiki_chunks_fts"
                        " JOIN wiki_chunks"
                        "   ON wiki_chunks.id = wiki_chunks_fts.chunk_id"
                        " WHERE wiki_chunks_fts MATCH :match"
                        "   AND wiki_chunks.workspace_id = :workspace"
                        " ORDER BY bm25(wiki_chunks_fts)"
                        " LIMIT :limit"
                    ),
                    {
                        "match": match,
                        "workspace": workspace_id,
                        "limit": max(1, min(int(limit), 200)),
                    },
                ).all()
            except Exception as exc:
                logger.warning("Wiki FTS 检索失败，降级词项检索：%s", exc)
                return []
        return [int(row[0]) for row in rows]

    def _search_wiki_vectors(
        self,
        workspace_id: str,
        query_vector: list[float] | None,
        *,
        limit: int = 50,
    ) -> list[tuple[float, int]]:
        if not query_vector:
            return []
        with self._sf() as session:
            rows = session.execute(
                select(WikiChunkRecord.id, WikiChunkRecord.embedding)
                .where(
                    WikiChunkRecord.workspace_id == workspace_id,
                    WikiChunkRecord.embedding.isnot(None),
                )
                .order_by(WikiChunkRecord.id.desc())
                .limit(2000)
            ).all()
        scored: list[tuple[float, int]] = []
        for chunk_id, embedding in rows:
            score = cosine(query_vector, embedding)
            if score >= WIKI_VECTOR_MIN_SCORE:
                scored.append((score, int(chunk_id)))
        scored.sort(key=lambda item: item[0], reverse=True)
        return scored[: max(1, min(int(limit), 200))]

    def _fallback_wiki_items(
        self, workspace_id: str, query: str, limit: int
    ) -> list[dict[str, Any]]:
        pages = self.search_wiki_pages(workspace_id, query, limit=limit)
        return [
            {
                "page_id": page.id,
                "title": page.title,
                "category": page.category,
                "scope_type": page.scope_type,
                "scope_id": page.scope_id,
                "workspace_id": page.workspace_id,
                "heading": "",
                "content": str(page.content_md or "")[:700],
                "freshness_at": page.freshness_at,
                "updated_at": page.updated_at,
                "score": None,
                "retrieval": "lexical",
            }
            for page in pages
        ]

    def search_wiki_hybrid(
        self,
        workspace_id: str,
        query: str,
        *,
        query_vector: list[float] | None = None,
        limit: int = 3,
    ) -> list[dict[str, Any]]:
        query = str(query or "").strip()
        limit = max(1, min(int(limit), 20))
        if not query:
            return []
        with self._sf() as session:
            chunk_count = int(
                session.scalar(
                    select(func.count())
                    .select_from(WikiChunkRecord)
                    .where(WikiChunkRecord.workspace_id == workspace_id)
                )
                or 0
            )
        if not chunk_count:
            self.backfill_wiki_index(workspace_id)

        fts_ids = self.search_wiki_chunks_fts(workspace_id, query, limit=50)
        vectors = self._search_wiki_vectors(
            workspace_id, query_vector, limit=50
        )
        fts_id_set = set(fts_ids)
        vector_id_set = {chunk_id for _, chunk_id in vectors}
        scores: dict[int, float] = {}
        for rank, chunk_id in enumerate(fts_ids, start=1):
            scores[chunk_id] = scores.get(chunk_id, 0.0) + 0.6 / (60 + rank)
        for rank, (_, chunk_id) in enumerate(vectors, start=1):
            scores[chunk_id] = scores.get(chunk_id, 0.0) + 0.4 / (60 + rank)
        if not scores:
            return self._fallback_wiki_items(workspace_id, query, limit)

        with self._sf() as session:
            rows = session.execute(
                select(WikiChunkRecord, WikiPageRecord)
                .join(
                    WikiPageRecord,
                    WikiChunkRecord.page_id == WikiPageRecord.id,
                )
                .where(
                    WikiChunkRecord.id.in_(list(scores)),
                    WikiPageRecord.workspace_id == workspace_id,
                )
            ).all()
        best: dict[str, tuple[float, WikiChunkRecord, WikiPageRecord]] = {}
        for chunk, page in rows:
            score = scores.get(int(chunk.id), 0.0)
            current = best.get(page.id)
            if current is None or score > current[0]:
                best[page.id] = (score, chunk, page)
        items: list[dict[str, Any]] = []
        for score, chunk, page in sorted(
            best.values(), key=lambda item: item[0], reverse=True
        )[:limit]:
            if chunk.id in fts_id_set and chunk.id in vector_id_set:
                retrieval = "hybrid"
            elif chunk.id in vector_id_set:
                retrieval = "vector"
            else:
                retrieval = "fts"
            items.append(
                {
                    "page_id": page.id,
                    "title": page.title,
                    "category": page.category,
                    "scope_type": page.scope_type,
                    "scope_id": page.scope_id,
                    "workspace_id": page.workspace_id,
                    "heading": chunk.heading,
                    "content": chunk.content[:700],
                    "freshness_at": page.freshness_at,
                    "updated_at": page.updated_at,
                    "score": round(score, 6),
                    "retrieval": retrieval,
                }
            )
        if not items:
            return self._fallback_wiki_items(workspace_id, query, limit)
        return items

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
