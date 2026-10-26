"""知识库文档与向量检索。"""

from __future__ import annotations

import math
import uuid
from typing import Any

from sqlalchemy import or_, select

from core.db import DocumentChunkRecord, DocumentRecord
from ops_agent.repositories.base import _now, _search_terms


class KnowledgeRepositoryMixin:
    # ---------- knowledge ----------

    def create_document(
        self,
        *,
        title: str,
        content: str,
        visibility: str,
        chunks: list[tuple[str, list[float]]],
        workspace_id: str | None = None,
    ) -> DocumentRecord:
        with self._sf() as session:
            document = DocumentRecord(
                id=str(uuid.uuid4()),
                title=title,
                content=content,
                visibility=visibility,
                workspace_id=workspace_id,
                chunk_count=len(chunks),
            )
            session.add(document)
            session.flush()  # 先写入 documents，保证外键顺序
            for seq, (chunk_content, vector) in enumerate(chunks):
                session.add(
                    DocumentChunkRecord(
                        document_id=document.id,
                        seq=seq,
                        content=chunk_content,
                        embedding=vector,
                    )
                )
            session.commit()
        if workspace_id is None:
            self.bump_global_knowledge_revision()
        else:
            self.bump_workspace_revision(workspace_id)
        return document

    def list_documents(
        self, workspace_id: str | None = None, *, include_archived: bool = False
    ) -> list[DocumentRecord]:
        with self._sf() as session:
            stmt = select(DocumentRecord).order_by(DocumentRecord.created_at.desc())
            if not include_archived:
                stmt = stmt.where(DocumentRecord.archived_at.is_(None))
            if workspace_id is not None:
                stmt = stmt.where(DocumentRecord.workspace_id == workspace_id)
            return list(session.scalars(stmt))

    def get_document(self, document_id: str) -> DocumentRecord | None:
        with self._sf() as session:
            return session.get(DocumentRecord, document_id)

    def delete_document(self, document_id: str) -> bool:
        with self._sf() as session:
            document = session.get(DocumentRecord, document_id)
            if document is None:
                return False
            workspace_id = document.workspace_id
            session.delete(document)
            session.commit()
        if workspace_id is None:
            self.bump_global_knowledge_revision()
        else:
            self.bump_workspace_revision(workspace_id)
        return True

    def archive_document(self, document_id: str) -> DocumentRecord | None:
        with self._sf() as session:
            document = session.get(DocumentRecord, document_id)
            if document is None:
                return None
            workspace_id = document.workspace_id
            document.archived_at = _now()
            session.commit()
            session.refresh(document)
        if workspace_id is None:
            self.bump_global_knowledge_revision()
        else:
            self.bump_workspace_revision(workspace_id)
        return document

    def search_chunks(
        self,
        query_vector: list[float],
        *,
        visibility: str | None,
        top_k: int = 5,
        workspace_id: str | None = None,
    ) -> list[dict[str, Any]]:
        if self.dialect == "sqlite":
            return self._search_chunks_python(
                query_vector,
                visibility=visibility,
                top_k=top_k,
                workspace_id=workspace_id,
            )
        distance = DocumentChunkRecord.embedding.cosine_distance(query_vector)
        stmt = (
            select(
                DocumentChunkRecord.id,
                DocumentChunkRecord.content,
                DocumentChunkRecord.seq,
                DocumentRecord.id,
                DocumentRecord.title,
                DocumentRecord.workspace_id,
                distance.label("distance"),
            )
            .join(DocumentRecord, DocumentChunkRecord.document_id == DocumentRecord.id)
            .order_by(distance)
            .limit(top_k)
        )
        if visibility is not None:
            stmt = stmt.where(DocumentRecord.visibility == visibility)
        stmt = stmt.where(
            self._scope_filter(workspace_id),
            DocumentRecord.archived_at.is_(None),
        )
        with self._sf() as session:
            rows = session.execute(stmt).all()
        return [
            {
                "chunk_id": row[0],
                "content": row[1],
                "seq": row[2],
                "document_id": row[3],
                "title": row[4],
                "workspace_id": row[5],
                "score": round(1.0 - float(row[6]), 6),
            }
            for row in rows
        ]

    @staticmethod
    def _scope_filter(workspace_id: str | None):
        if workspace_id is None:
            return DocumentRecord.workspace_id.is_(None)
        return or_(
            DocumentRecord.workspace_id.is_(None),
            DocumentRecord.workspace_id == workspace_id,
        )

    def get_chunk(
        self, chunk_id: int
    ) -> tuple[DocumentChunkRecord, DocumentRecord] | None:
        with self._sf() as session:
            chunk = session.get(DocumentChunkRecord, chunk_id)
            if chunk is None:
                return None
            document = session.get(DocumentRecord, chunk.document_id)
            if document is None:
                return None
            return chunk, document

    def search_chunks_keyword(
        self,
        query: str,
        *,
        visibility: str | None,
        top_k: int = 5,
        workspace_id: str | None = None,
    ) -> list[dict[str, Any]]:
        terms = _search_terms(query)
        if not terms:
            return []
        clauses = [
            DocumentChunkRecord.content.ilike(
                f"%{term.replace('%', '').replace('_', '')}%"
            )
            for term in terms
        ]
        stmt = (
            select(
                DocumentChunkRecord.id,
                DocumentChunkRecord.content,
                DocumentChunkRecord.seq,
                DocumentRecord.id,
                DocumentRecord.title,
                DocumentRecord.workspace_id,
            )
            .join(DocumentRecord, DocumentChunkRecord.document_id == DocumentRecord.id)
            .where(
                self._scope_filter(workspace_id),
                DocumentRecord.archived_at.is_(None),
                or_(*clauses),
            )
            .limit(2000)
        )
        if visibility is not None:
            stmt = stmt.where(DocumentRecord.visibility == visibility)
        with self._sf() as session:
            rows = session.execute(stmt).all()
        scored: list[tuple[int, Any]] = []
        for row in rows:
            lowered = str(row[1] or "").lower()
            score = sum(lowered.count(term) for term in terms)
            if score:
                scored.append((score, row))
        scored.sort(key=lambda item: (-item[0], item[1][0]))
        return [
            {
                "chunk_id": row[0],
                "content": row[1],
                "seq": row[2],
                "document_id": row[3],
                "title": row[4],
                "workspace_id": row[5],
                "score": round(float(score), 6),
            }
            for score, row in scored[: max(1, min(top_k, 20))]
        ]

    def _search_chunks_python(
        self,
        query_vector: list[float],
        *,
        visibility: str | None,
        top_k: int,
        workspace_id: str | None = None,
    ) -> list[dict[str, Any]]:
        stmt = select(
            DocumentChunkRecord,
            DocumentRecord.title,
            DocumentRecord.workspace_id,
        ).join(DocumentRecord, DocumentChunkRecord.document_id == DocumentRecord.id)
        if visibility is not None:
            stmt = stmt.where(DocumentRecord.visibility == visibility)
        stmt = stmt.where(
            self._scope_filter(workspace_id),
            DocumentRecord.archived_at.is_(None),
        )
        with self._sf() as session:
            rows = session.execute(stmt).all()
        query_norm = math.sqrt(sum(value * value for value in query_vector)) or 1.0
        scored: list[dict[str, Any]] = []
        for chunk, title, alias in rows:
            vector = chunk.embedding or []
            norm = math.sqrt(sum(value * value for value in vector)) or 1.0
            dot = sum(left * right for left, right in zip(query_vector, vector))
            scored.append(
                {
                    "chunk_id": chunk.id,
                    "content": chunk.content,
                    "seq": chunk.seq,
                    "document_id": chunk.document_id,
                    "title": title,
                    "workspace_id": alias,
                    "score": round(dot / (query_norm * norm), 6),
                }
            )
        scored.sort(key=lambda item: item["score"], reverse=True)
        return scored[:top_k]

