"""动态口令凭据仓储。"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select, update

from ops_agent.db.models import OtpCredentialRecord, ServerTargetRecord


class OtpRepositoryMixin:
    def list_otp_credentials(self) -> list[OtpCredentialRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(OtpCredentialRecord).order_by(
                        OtpCredentialRecord.created_at
                    )
                )
            )

    def get_otp_credential(self, credential_id: str) -> OtpCredentialRecord | None:
        with self._sf() as session:
            return session.get(OtpCredentialRecord, credential_id)

    def create_otp_credential(self, **fields: Any) -> OtpCredentialRecord:
        with self._sf() as session:
            record = OtpCredentialRecord(id=str(uuid.uuid4()), **fields)
            session.add(record)
            session.commit()
            return record

    def update_otp_credential(
        self, credential_id: str, **fields: Any
    ) -> OtpCredentialRecord | None:
        with self._sf() as session:
            record = session.get(OtpCredentialRecord, credential_id)
            if record is None:
                return None
            for key, value in fields.items():
                setattr(record, key, value)
            session.commit()
            return record

    def delete_otp_credential(self, credential_id: str) -> bool:
        with self._sf() as session:
            record = session.get(OtpCredentialRecord, credential_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def clear_otp_credential_links(self, credential_id: str) -> None:
        with self._sf() as session:
            session.execute(
                update(ServerTargetRecord)
                .where(ServerTargetRecord.otp_credential_id == credential_id)
                .values(otp_credential_id=None)
            )
            session.commit()
