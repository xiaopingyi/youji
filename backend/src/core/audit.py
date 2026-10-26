"""审计记录构建：统一 actor/device、摘要脱敏和命令指纹。"""

from __future__ import annotations

import hashlib
import json
import os
import socket
import uuid
from datetime import datetime, timezone
from typing import Any, Mapping

from core.db import AuditLogRecord
from core.redaction import redact_command, redact_text, redact_value


def audit_actor_id() -> str:
    return (os.getenv("OPS_AGENT_ACTOR_ID") or "local-user").strip() or "local-user"


def audit_device_id() -> str:
    configured = (os.getenv("OPS_AGENT_DEVICE_ID") or "").strip()
    if configured:
        return configured
    try:
        return socket.gethostname() or "local-device"
    except OSError:
        return "local-device"


def _arguments_mapping(arguments: Any) -> Mapping[str, Any] | None:
    if isinstance(arguments, Mapping):
        return arguments
    if isinstance(arguments, str):
        try:
            parsed = json.loads(arguments)
        except (TypeError, ValueError):
            return None
        if isinstance(parsed, Mapping):
            return parsed
    return None


def tool_command(arguments: Any) -> str | None:
    parsed = _arguments_mapping(arguments)
    if parsed is None:
        return None
    for key in ("command", "cmd", "script"):
        value = parsed.get(key)
        if isinstance(value, str) and value.strip():
            return value
    return None


def command_preview(arguments: Any, limit: int = 600) -> str:
    command = tool_command(arguments)
    if command:
        return redact_command(command)[:limit]
    parsed = _arguments_mapping(arguments)
    if parsed is not None:
        return redact_text(
            json.dumps(parsed, ensure_ascii=False, sort_keys=True)
        )[:limit]
    if isinstance(arguments, str):
        return redact_command(arguments)[:limit]
    return ""


def command_fingerprint(arguments: Any) -> str | None:
    command = tool_command(arguments)
    if not command:
        return None
    return hashlib.sha256(command.encode("utf-8")).hexdigest()


def make_audit_record(
    *,
    category: str,
    action: str,
    outcome: str,
    summary: str,
    severity: str = "info",
    session_id: str | None = None,
    run_id: str | None = None,
    resource_type: str | None = None,
    resource_id: str | None = None,
    request_id: str | None = None,
    source: str = "api",
    changes: Mapping[str, Any] | None = None,
    metadata: Mapping[str, Any] | None = None,
    error_code: str | None = None,
    actor_type: str = "local",
    actor_id: str | None = None,
    device_id: str | None = None,
    occurred_at: datetime | None = None,
) -> AuditLogRecord:
    now = datetime.now(timezone.utc)
    occurred = occurred_at or now
    return AuditLogRecord(
        id=str(uuid.uuid4()),
        occurred_at=occurred,
        recorded_at=now,
        actor_type=actor_type,
        actor_id=(actor_id or audit_actor_id())[:128],
        device_id=(device_id or audit_device_id())[:128],
        category=category[:24],
        action=action[:64],
        outcome=outcome[:24],
        severity=severity[:16],
        session_id=session_id,
        run_id=run_id,
        resource_type=resource_type[:32] if resource_type else None,
        resource_id=str(resource_id)[:128] if resource_id else None,
        request_id=request_id or str(uuid.uuid4()),
        source=source[:16],
        summary=redact_text(summary or "")[:2000],
        changes_json=redact_value(dict(changes or {})),
        metadata_json=redact_value(dict(metadata or {})),
        error_code=error_code[:64] if error_code else None,
    )
