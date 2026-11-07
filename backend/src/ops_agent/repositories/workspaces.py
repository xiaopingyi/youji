"""本地工作区：文件夹集合、说明与生命周期。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import func, select, update

from core.db import (
    DocumentRecord,
    ScheduledTaskRecord,
    SessionRecord,
    WorkspaceRecord,
)
from ops_agent.repositories.base import _now


class WorkspaceRepositoryMixin:
    def create_workspace(
        self,
        *,
        name: str,
        description: str | None,
        folders: list[str],
        instructions: str | None,
        enabled: bool = True,
        icon: str | None = None,
        color: str | None = None,
        index_enabled: bool = True,
    ) -> WorkspaceRecord:
        with self._sf() as session:
            next_order = int(
                session.scalar(select(func.max(WorkspaceRecord.sort_order))) or 0
            )
            record = WorkspaceRecord(
                id=str(uuid.uuid4()),
                name=name,
                description=description,
                folders=list(folders),
                instructions=instructions,
                icon=icon,
                color=color,
                index_enabled=index_enabled,
                enabled=enabled,
                sort_order=next_order + 1,
            )
            session.add(record)
            session.commit()
            return record

    def list_workspaces(self) -> list[WorkspaceRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(WorkspaceRecord).order_by(
                        WorkspaceRecord.sort_order,
                        WorkspaceRecord.created_at,
                    )
                )
            )

    def reorder_workspaces(self, ids: list[str]) -> list[WorkspaceRecord]:
        with self._sf() as session:
            records = {
                record.id: record
                for record in session.scalars(
                    select(WorkspaceRecord).where(WorkspaceRecord.id.in_(ids))
                )
            }
            for position, workspace_id in enumerate(ids):
                record = records.get(workspace_id)
                if record is not None:
                    record.sort_order = position
            session.commit()
            return list(
                session.scalars(
                    select(WorkspaceRecord).order_by(
                        WorkspaceRecord.sort_order,
                        WorkspaceRecord.created_at,
                    )
                )
            )

    def get_workspace(self, workspace_id: str) -> WorkspaceRecord | None:
        with self._sf() as session:
            return session.get(WorkspaceRecord, workspace_id)

    def update_workspace(
        self, workspace_id: str, **fields: Any
    ) -> WorkspaceRecord | None:
        with self._sf() as session:
            record = session.get(WorkspaceRecord, workspace_id)
            if record is None:
                return None
            affected = "enabled" in fields or "archived_at" in fields
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
            if affected:
                record.retrieval_revision = int(record.retrieval_revision or 0) + 1
            session.commit()
            session.refresh(record)
            return record

    def archive_workspace(self, workspace_id: str) -> WorkspaceRecord | None:
        record = self.update_workspace(
            workspace_id, enabled=False, archived_at=_now()
        )
        return record

    def restore_workspace(self, workspace_id: str) -> WorkspaceRecord | None:
        return self.update_workspace(
            workspace_id, enabled=True, archived_at=None
        )

    def count_sessions_for_workspace(self, workspace_id: str) -> int:
        with self._sf() as session:
            return int(
                session.scalar(
                    select(func.count(SessionRecord.id)).where(
                        SessionRecord.workspace_id == workspace_id
                    )
                )
                or 0
            )

    def delete_workspace(self, workspace_id: str) -> bool:
        """删除工作区但保留会话与文档：它们会回到未归属/全局状态。"""
        with self._sf() as session:
            record = session.get(WorkspaceRecord, workspace_id)
            if record is None:
                return False
            session.execute(
                update(SessionRecord)
                .where(SessionRecord.workspace_id == workspace_id)
                .values(workspace_id=None)
            )
            session.execute(
                update(DocumentRecord)
                .where(DocumentRecord.workspace_id == workspace_id)
                .values(workspace_id=None)
            )
            session.execute(
                update(ScheduledTaskRecord)
                .where(ScheduledTaskRecord.workspace_id == workspace_id)
                .values(workspace_id=None)
            )
            session.delete(record)
            session.commit()
            return True
