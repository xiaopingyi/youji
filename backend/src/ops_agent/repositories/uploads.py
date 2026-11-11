"""可续传上传任务仓储。"""

from __future__ import annotations

from typing import Any

from sqlalchemy import select
from ops_agent.db.models import UploadJobRecord
from ops_agent.repositories.base import _now


class UploadRepositoryMixin:
    def get_upload_job(self, job_id: str) -> UploadJobRecord | None:
        with self._sf() as session:
            return session.get(UploadJobRecord, job_id)

    def upsert_upload_job(self, **fields: Any) -> UploadJobRecord:
        job_id = str(fields["id"])
        with self._sf() as session:
            record = session.get(UploadJobRecord, job_id)
            if record is None:
                record = UploadJobRecord(**fields)
                session.add(record)
            else:
                for key, value in fields.items():
                    setattr(record, key, value)
                record.updated_at = _now()
            session.commit()
            session.refresh(record)
            return record

    def update_upload_job(
        self,
        job_id: str,
        *,
        offset_bytes: int | None = None,
        status: str | None = None,
        error: str | None = None,
    ) -> UploadJobRecord | None:
        with self._sf() as session:
            record = session.get(UploadJobRecord, job_id)
            if record is None:
                return None
            if offset_bytes is not None:
                record.offset_bytes = int(offset_bytes)
            if status is not None:
                record.status = status
            record.error = error
            record.updated_at = _now()
            session.commit()
            session.refresh(record)
            return record

    def delete_upload_job(self, job_id: str) -> bool:
        with self._sf() as session:
            record = session.get(UploadJobRecord, job_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def list_upload_jobs(self, status: str | None = None) -> list[UploadJobRecord]:
        with self._sf() as session:
            query = select(UploadJobRecord)
            if status:
                query = query.where(UploadJobRecord.status == status)
            return list(
                session.scalars(
                    query.order_by(UploadJobRecord.updated_at.desc())
                )
            )
