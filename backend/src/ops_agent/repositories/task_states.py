"""任务状态仓储：TaskState 是事件流的可重建物化视图。"""

from __future__ import annotations

from typing import Any

from core.db import TaskStateRecord


class TaskStateRepositoryMixin:
    def get_task_state(self, session_id: str) -> TaskStateRecord | None:
        with self._sf() as session:
            return session.get(TaskStateRecord, session_id)

    def ensure_task_state(self, session_id: str) -> TaskStateRecord:
        with self._sf() as session:
            record = session.get(TaskStateRecord, session_id)
            if record is None:
                record = TaskStateRecord(session_id=session_id)
                session.add(record)
                session.commit()
                session.refresh(record)
            return record

    def save_task_state(
        self,
        session_id: str,
        *,
        expected_version: int | None = None,
        **fields: Any,
    ) -> TaskStateRecord | None:
        with self._sf() as session:
            record = session.get(TaskStateRecord, session_id)
            if record is None:
                record = TaskStateRecord(session_id=session_id)
                session.add(record)
            if expected_version is not None and record.version != expected_version:
                return None
            for key, value in fields.items():
                if hasattr(record, key):
                    setattr(record, key, value)
            record.version = int(record.version or 0) + 1
            session.commit()
            session.refresh(record)
            return record

    def delete_task_state(self, session_id: str) -> None:
        with self._sf() as session:
            record = session.get(TaskStateRecord, session_id)
            if record is not None:
                session.delete(record)
                session.commit()
