"""扩展上下文的读写助手（领域仓储专用）。"""

from __future__ import annotations

from typing import Any

from core.db import ExtensionContextRecord


def load_payload(
    session: Any, owner_table: str, owner_id: str, namespace: str
) -> dict[str, Any]:
    record = session.get(
        ExtensionContextRecord, (owner_table, str(owner_id), namespace)
    )
    if record is None or not isinstance(record.payload, dict):
        return {}
    return dict(record.payload)


def save_payload(
    session: Any,
    owner_table: str,
    owner_id: str,
    namespace: str,
    payload: dict[str, Any],
) -> None:
    record = session.get(
        ExtensionContextRecord, (owner_table, str(owner_id), namespace)
    )
    if not payload:
        if record is not None:
            session.delete(record)
        return
    if record is None:
        record = ExtensionContextRecord(
            owner_table=owner_table,
            owner_id=str(owner_id),
            namespace=namespace,
            payload=dict(payload),
        )
        session.add(record)
        return
    record.payload = dict(payload)


def delete_payload(
    session: Any, owner_table: str, owner_id: str, namespace: str
) -> None:
    record = session.get(
        ExtensionContextRecord, (owner_table, str(owner_id), namespace)
    )
    if record is not None:
        session.delete(record)
