"""工作区文件检查点仓储。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select

from core.db import FileCheckpointRecord


class FileCheckpointRepositoryMixin:
    def create_file_checkpoint(
        self,
        *,
        session_id: str,
        run_id: str | None,
        workspace_id: str | None,
        path: str,
        operation: str,
        before_exists: bool,
        before_content: str | None,
        before_mode: int | None,
        before_sha256: str | None,
        size_bytes: int = 0,
    ) -> FileCheckpointRecord:
        with self._sf() as session:
            record = FileCheckpointRecord(
                id=str(uuid.uuid4()),
                session_id=session_id,
                run_id=run_id,
                workspace_id=workspace_id,
                path=path,
                operation=operation,
                before_exists=before_exists,
                before_content=before_content,
                before_mode=before_mode,
                before_sha256=before_sha256,
                size_bytes=size_bytes,
                status="available",
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def finalize_file_checkpoint(
        self, checkpoint_id: str, *, after_sha256: str | None
    ) -> FileCheckpointRecord | None:
        with self._sf() as session:
            record = session.get(FileCheckpointRecord, checkpoint_id)
            if record is None:
                return None
            record.after_sha256 = after_sha256
            session.commit()
            session.refresh(record)
            return record

    def get_file_checkpoint(self, checkpoint_id: str) -> FileCheckpointRecord | None:
        with self._sf() as session:
            return session.get(FileCheckpointRecord, checkpoint_id)

    def list_file_checkpoints(self, session_id: str) -> list[FileCheckpointRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(FileCheckpointRecord)
                    .where(FileCheckpointRecord.session_id == session_id)
                    .order_by(FileCheckpointRecord.created_at.desc())
                )
            )

    def mark_file_checkpoint_restored(
        self, checkpoint_id: str
    ) -> FileCheckpointRecord | None:
        from ops_agent.repositories.base import _now

        with self._sf() as session:
            record = session.get(FileCheckpointRecord, checkpoint_id)
            if record is None:
                return None
            record.status = "restored"
            record.restored_at = _now()
            session.commit()
            session.refresh(record)
            return record

    def checkpoint_dict(self, record: Any) -> dict[str, Any]:
        return {
            "id": record.id,
            "session_id": record.session_id,
            "run_id": record.run_id,
            "workspace_id": record.workspace_id,
            "path": record.path,
            "operation": record.operation,
            "before_exists": record.before_exists,
            "before_sha256": record.before_sha256,
            "after_sha256": record.after_sha256,
            "size_bytes": record.size_bytes,
            "status": record.status,
            "created_at": (
                record.created_at.isoformat() if record.created_at else None
            ),
            "restored_at": (
                record.restored_at.isoformat() if record.restored_at else None
            ),
        }
