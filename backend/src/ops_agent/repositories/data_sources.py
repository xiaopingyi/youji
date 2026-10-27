"""数据库数据源与查询执行记录仓储。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select

from ops_agent.db.models import DataSourceRecord, QueryExecutionRecord
from ops_agent.repositories.base import _now


class DataSourceRepositoryMixin:
    def create_data_source(
        self,
        *,
        name: str,
        kind: str,
        endpoint: str,
        workspace_id: str,
        port: int | None = None,
        database: str | None = None,
        username: str | None = None,
        password_ciphertext: str | None = None,
        options: dict[str, Any] | None = None,
        server_id: str | None = None,
        enabled: bool = True,
        read_only: bool = True,
    ) -> DataSourceRecord:
        with self._sf() as session:
            record = DataSourceRecord(
                id=str(uuid.uuid4()),
                name=name,
                kind=kind,
                endpoint=endpoint,
                port=port,
                database=database,
                username=username,
                password_ciphertext=password_ciphertext,
                options=dict(options or {}),
                workspace_id=workspace_id,
                server_id=server_id,
                enabled=enabled,
                read_only=read_only,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def list_data_sources(
        self, *, workspace_id: str | None = None
    ) -> list[DataSourceRecord]:
        with self._sf() as session:
            statement = select(DataSourceRecord).order_by(
                DataSourceRecord.created_at, DataSourceRecord.id
            )
            if workspace_id:
                statement = statement.where(
                    DataSourceRecord.workspace_id == workspace_id
                )
            return list(session.scalars(statement))

    def get_data_source(self, source_id: str) -> DataSourceRecord | None:
        with self._sf() as session:
            return session.get(DataSourceRecord, source_id)

    def update_data_source(
        self, source_id: str, **fields: Any
    ) -> DataSourceRecord | None:
        with self._sf() as session:
            record = session.get(DataSourceRecord, source_id)
            if record is None:
                return None
            for key, value in fields.items():
                if hasattr(record, key):
                    setattr(record, key, value)
            record.updated_at = _now()
            session.commit()
            session.refresh(record)
            return record

    def delete_data_source(self, source_id: str) -> bool:
        with self._sf() as session:
            record = session.get(DataSourceRecord, source_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def mark_data_source(
        self,
        source_id: str,
        *,
        status: str,
        error: str | None = None,
    ) -> None:
        with self._sf() as session:
            record = session.get(DataSourceRecord, source_id)
            if record is None:
                return
            record.last_status = status
            record.last_error = error
            record.last_checked_at = _now()
            record.updated_at = _now()
            session.commit()

    def record_query_execution(
        self,
        *,
        data_source_id: str,
        workspace_id: str,
        kind: str,
        statement: str,
        status: str,
        actor_id: str,
        params_digest: str | None = None,
        row_count: int = 0,
        elapsed_ms: int = 0,
        truncated: bool = False,
        error: str | None = None,
    ) -> QueryExecutionRecord:
        with self._sf() as session:
            record = QueryExecutionRecord(
                id=str(uuid.uuid4()),
                data_source_id=data_source_id,
                workspace_id=workspace_id,
                kind=kind,
                statement=statement,
                params_digest=params_digest,
                status=status,
                row_count=row_count,
                elapsed_ms=elapsed_ms,
                truncated=truncated,
                error=error,
                actor_id=actor_id,
                created_at=_now(),
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def list_query_executions(
        self, data_source_id: str, *, limit: int = 50
    ) -> list[QueryExecutionRecord]:
        bounded = max(1, min(int(limit or 50), 200))
        with self._sf() as session:
            return list(
                session.scalars(
                    select(QueryExecutionRecord)
                    .where(QueryExecutionRecord.data_source_id == data_source_id)
                    .order_by(QueryExecutionRecord.created_at.desc())
                    .limit(bounded)
                )
            )

    def list_query_executions_since(
        self,
        data_source_id: str,
        *,
        since: Any,
        limit: int = 5000,
    ) -> list[QueryExecutionRecord]:
        """性能观测用：返回窗口内的执行记录（不保存结果）。"""
        bounded = max(1, min(int(limit or 5000), 20000))
        with self._sf() as session:
            return list(
                session.scalars(
                    select(QueryExecutionRecord)
                    .where(
                        QueryExecutionRecord.data_source_id == data_source_id,
                        QueryExecutionRecord.created_at >= since,
                    )
                    .order_by(QueryExecutionRecord.created_at)
                    .limit(bounded)
                )
            )

    def list_workspace_query_executions_since(
        self,
        workspace_id: str,
        *,
        since: Any,
        limit: int = 20000,
    ) -> list[QueryExecutionRecord]:
        bounded = max(1, min(int(limit or 20000), 50000))
        with self._sf() as session:
            return list(
                session.scalars(
                    select(QueryExecutionRecord)
                    .where(
                        QueryExecutionRecord.workspace_id == workspace_id,
                        QueryExecutionRecord.created_at >= since,
                    )
                    .order_by(QueryExecutionRecord.created_at)
                    .limit(bounded)
                )
            )
