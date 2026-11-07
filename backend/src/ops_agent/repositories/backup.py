"""文件备份规则、版本、操作与配额预留仓储。"""

from __future__ import annotations

import fnmatch
import uuid
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import func, select, update

from ops_agent.db.models import (
    BackupReservationRecord,
    BackupRuleRecord,
    FileBackupRecord,
    FileOperationRecord,
)
from ops_agent.repositories.base import _now


class BackupRepositoryMixin:
    # ---------- rules ----------

    def list_backup_rules(self, *, enabled_only: bool = True) -> list[BackupRuleRecord]:
        with self._sf() as session:
            query = select(BackupRuleRecord).order_by(
                BackupRuleRecord.priority, BackupRuleRecord.created_at
            )
            if enabled_only:
                query = query.where(BackupRuleRecord.enabled.is_(True))
            return list(session.scalars(query))

    def create_backup_rule(self, **fields: Any) -> BackupRuleRecord:
        with self._sf() as session:
            record = BackupRuleRecord(id=str(uuid.uuid4()), **fields)
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def update_backup_rule(self, rule_id: str, **fields: Any) -> BackupRuleRecord | None:
        with self._sf() as session:
            record = session.get(BackupRuleRecord, rule_id)
            if record is None:
                return None
            for key, value in fields.items():
                if hasattr(record, key):
                    setattr(record, key, value)
            session.commit()
            session.refresh(record)
            return record

    def get_backup_rule(self, rule_id: str) -> BackupRuleRecord | None:
        with self._sf() as session:
            return session.get(BackupRuleRecord, rule_id)

    def delete_backup_rule(self, rule_id: str) -> bool:
        with self._sf() as session:
            record = session.get(BackupRuleRecord, rule_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def select_backup_rule(
        self,
        *,
        workspace_id: str,
        server_id: str,
        path: str,
        kind: str,
        size_bytes: int,
    ) -> BackupRuleRecord | None:
        rules = self.list_backup_rules()
        matches: list[BackupRuleRecord] = []
        for rule in rules:
            if rule.workspace_id and rule.workspace_id != workspace_id:
                continue
            if rule.server_id and rule.server_id != server_id:
                continue
            if rule.path_glob and not fnmatch.fnmatch(path, rule.path_glob):
                continue
            if rule.kind not in {"auto", kind}:
                continue
            if rule.max_size_bytes and size_bytes > rule.max_size_bytes:
                continue
            matches.append(rule)
        if not matches:
            return None
        scope_rank = {"path": 0, "project": 1, "global": 2}
        matches.sort(
            key=lambda item: (
                scope_rank.get(item.scope, 9),
                item.priority,
                item.created_at,
            )
        )
        return matches[0]

    # ---------- backups ----------

    def next_backup_version(self, server_id: str, source_path: str) -> int:
        with self._sf() as session:
            current = session.scalar(
                select(func.max(FileBackupRecord.version)).where(
                    FileBackupRecord.server_id == server_id,
                    FileBackupRecord.source_path == source_path,
                )
            )
            return int(current or 0) + 1

    def create_file_backup(
        self,
        *,
        workspace_id: str,
        server_id: str,
        source_path: str,
        backup_path: str,
        kind: str,
        destination: str,
        size_bytes: int,
        sha256: str,
        rule_id: str | None,
        version: int,
        expires_at: datetime | None,
        run_id: str | None = None,
        operation_id: str | None = None,
    ) -> FileBackupRecord:
        with self._sf() as session:
            record = FileBackupRecord(
                id=str(uuid.uuid4()),
                workspace_id=workspace_id,
                server_id=server_id,
                source_path=source_path,
                backup_path=backup_path,
                kind=kind,
                destination=destination,
                size_bytes=size_bytes,
                sha256=sha256,
                rule_id=rule_id,
                version=version,
                expires_at=expires_at,
                run_id=run_id,
                operation_id=operation_id,
                status="verified",
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def list_file_backups(
        self,
        *,
        workspace_id: str,
        server_id: str,
        source_path: str,
        include_unpinned_only: bool = False,
    ) -> list[FileBackupRecord]:
        with self._sf() as session:
            query = select(FileBackupRecord).where(
                FileBackupRecord.workspace_id == workspace_id,
                FileBackupRecord.server_id == server_id,
                FileBackupRecord.source_path == source_path,
            )
            if include_unpinned_only:
                query = query.where(FileBackupRecord.pinned.is_(False))
            return list(
                session.scalars(query.order_by(FileBackupRecord.version.desc()))
            )

    def list_file_backups_by_run(
        self, *, workspace_id: str, run_id: str
    ) -> list[FileBackupRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(FileBackupRecord)
                    .where(
                        FileBackupRecord.workspace_id == workspace_id,
                        FileBackupRecord.run_id == run_id,
                    )
                    .order_by(FileBackupRecord.created_at.desc())
                )
            )

    def list_file_operations_by_approvals(
        self, approval_ids: list[str]
    ) -> list[FileOperationRecord]:
        if not approval_ids:
            return []
        with self._sf() as session:
            return list(
                session.scalars(
                    select(FileOperationRecord)
                    .where(FileOperationRecord.approval_id.in_(approval_ids))
                    .order_by(FileOperationRecord.created_at.desc())
                )
            )

    def list_file_backup_sources(
        self, *, workspace_id: str | None = None
    ) -> list[tuple[str, str, str]]:
        """返回 (workspace_id, server_id, source_path) 去重列表。"""
        with self._sf() as session:
            query = select(
                FileBackupRecord.workspace_id,
                FileBackupRecord.server_id,
                FileBackupRecord.source_path,
            ).distinct()
            if workspace_id is not None:
                query = query.where(FileBackupRecord.workspace_id == workspace_id)
            query = query.order_by(
                FileBackupRecord.workspace_id,
                FileBackupRecord.server_id,
                FileBackupRecord.source_path,
            )
            return [tuple(row) for row in session.execute(query)]

    def get_file_backup(self, backup_id: str) -> FileBackupRecord | None:
        with self._sf() as session:
            return session.get(FileBackupRecord, backup_id)

    def set_backup_pinned(self, backup_id: str, pinned: bool) -> bool:
        with self._sf() as session:
            record = session.get(FileBackupRecord, backup_id)
            if record is None:
                return False
            record.pinned = bool(pinned)
            session.commit()
            return True

    def delete_file_backup(self, backup_id: str) -> None:
        with self._sf() as session:
            record = session.get(FileBackupRecord, backup_id)
            if record is not None:
                session.delete(record)
                session.commit()

    def backup_usage_bytes(self, server_id: str) -> int:
        with self._sf() as session:
            return int(
                session.scalar(
                    select(func.coalesce(func.sum(FileBackupRecord.size_bytes), 0)).where(
                        FileBackupRecord.server_id == server_id
                    )
                )
                or 0
            )

    # ---------- operations ----------

    def create_file_operation(
        self,
        *,
        workspace_id: str,
        server_id: str,
        path: str,
        operation: str,
        before_hash: str | None = None,
        backup_id: str | None = None,
        approval_id: str | None = None,
    ) -> FileOperationRecord:
        with self._sf() as session:
            record = FileOperationRecord(
                id=str(uuid.uuid4()),
                workspace_id=workspace_id,
                server_id=server_id,
                path=path,
                operation=operation,
                before_hash=before_hash,
                backup_id=backup_id,
                approval_id=approval_id,
                status="pending",
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def finish_file_operation(
        self,
        operation_id: str,
        *,
        status: str,
        after_hash: str | None = None,
        error: str | None = None,
    ) -> None:
        with self._sf() as session:
            session.execute(
                update(FileOperationRecord)
                .where(FileOperationRecord.id == operation_id)
                .values(
                    status=status,
                    after_hash=after_hash,
                    error=error,
                    finished_at=_now(),
                )
            )
            session.commit()

    # ---------- reservations ----------

    def reserve_backup_space(
        self,
        *,
        server_id: str,
        path: str,
        reserved_bytes: int,
        owner: str,
        ttl_seconds: int = 300,
    ) -> BackupReservationRecord:
        with self._sf() as session:
            record = BackupReservationRecord(
                id=str(uuid.uuid4()),
                server_id=server_id,
                path=path,
                reserved_bytes=max(0, int(reserved_bytes)),
                owner=owner,
                expires_at=_now().replace(microsecond=0)
                + timedelta(seconds=ttl_seconds),
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def active_reserved_bytes(self, server_id: str) -> int:
        with self._sf() as session:
            return int(
                session.scalar(
                    select(
                        func.coalesce(func.sum(BackupReservationRecord.reserved_bytes), 0)
                    ).where(
                        BackupReservationRecord.server_id == server_id,
                        BackupReservationRecord.expires_at > _now(),
                    )
                )
                or 0
            )

    def release_backup_reservation(self, reservation_id: str) -> None:
        with self._sf() as session:
            record = session.get(BackupReservationRecord, reservation_id)
            if record is not None:
                session.delete(record)
                session.commit()
