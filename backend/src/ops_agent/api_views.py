"""API 响应序列化与附件文本提取。"""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
from typing import Any

from core.redaction import redact_payload, redact_text


MAX_ATTACHMENT_TEXT = 200_000
_TEXT_EXTENSIONS = {
    ".conf",
    ".csv",
    ".css",
    ".env",
    ".html",
    ".ini",
    ".js",
    ".json",
    ".log",
    ".md",
    ".py",
    ".sh",
    ".sql",
    ".toml",
    ".ts",
    ".txt",
    ".xml",
    ".yaml",
    ".yml",
}


def _attachment_text(filename: str, content_type: str | None, data: bytes) -> str | None:
    suffix = Path(filename).suffix.lower()
    is_text = (
        suffix in _TEXT_EXTENSIONS
        or (content_type or "").startswith("text/")
        or (content_type or "")
        in {
            "application/json",
            "application/xml",
            "application/x-yaml",
            "application/yaml",
        }
    )
    if not is_text:
        return None
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return None
    if "\x00" in text:
        return None
    return text[:MAX_ATTACHMENT_TEXT]



def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def _session_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "title": record.title,
        "model_provider_id": getattr(record, "model_provider_id", None),
        "model_entry_id": getattr(record, "model_entry_id", None),
        "workspace_id": getattr(record, "workspace_id", None),
        "project_alias": getattr(record, "project_alias", None),
        "project_aliases": list(
            getattr(record, "project_aliases", None)
            or ([getattr(record, "project_alias", None)] if getattr(record, "project_alias", None) else [])
        ),
        "skill_item_ids": list(getattr(record, "skill_item_ids", []) or []),
        "mcp_server_ids": (
            list(record.mcp_server_ids)
            if getattr(record, "mcp_server_ids", None) is not None
            else None
        ),
        "permission_mode": getattr(record, "permission_mode", "auto") or "auto",
        "plan_approval": bool(getattr(record, "plan_approval", False)),
        "goal_mode": bool(getattr(record, "goal_mode", False)),
        "goal_max_rounds": int(getattr(record, "goal_max_rounds", 10) or 10),
        "share_memory": bool(getattr(record, "share_memory", True)),
        "pinned": bool(getattr(record, "pinned", False)),
        "unread": bool(getattr(record, "unread", False)),
        "last_run_status": getattr(record, "last_run_status", None),
        "last_run_at": _iso(getattr(record, "last_run_at", None)),
        "created_at": _iso(record.created_at),
    }


def _attachment_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "session_id": record.session_id,
        "filename": record.filename,
        "content_type": record.content_type,
        "size": record.size,
        "has_text": bool(record.text_content),
        "created_at": _iso(record.created_at),
    }


def _feedback_dict(record: Any) -> dict[str, Any]:
    return {
        "rating": record.rating,
        "reasons": list(getattr(record, "reasons", None) or []),
        "comment": getattr(record, "comment", None),
        "updated_at": _iso(getattr(record, "updated_at", None)),
    }


def _message_dict(
    record: Any,
    attachments: list[dict[str, Any]] | None = None,
    *,
    run_id: str | None = None,
    usage: dict[str, Any] | None = None,
    feedback: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "id": record.id,
        "role": record.role,
        "content": record.content,
        "attachment_ids": list(getattr(record, "attachment_ids", None) or []),
        "attachments": attachments or [],
        "run_id": run_id,
        "usage": usage,
        "feedback": feedback,
        "created_at": _iso(record.created_at),
    }


def _audit_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "occurred_at": _iso(record.occurred_at),
        "recorded_at": _iso(record.recorded_at),
        "actor_type": record.actor_type,
        "actor_id": record.actor_id,
        "device_id": record.device_id,
        "category": record.category,
        "action": record.action,
        "outcome": record.outcome,
        "severity": record.severity,
        "session_id": record.session_id,
        "run_id": record.run_id,
        "resource_type": record.resource_type,
        "resource_id": record.resource_id,
        "request_id": record.request_id,
        "source": record.source,
        "summary": record.summary,
        "changes": record.changes_json or {},
        "metadata": record.metadata_json or {},
        "error_code": record.error_code,
    }


def _run_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "session_id": record.session_id,
        "status": record.status,
        "question": record.question,
        "question_message_id": getattr(record, "question_message_id", None),
        "answer": redact_text(record.answer) if record.answer else None,
        "error": redact_text(record.error) if record.error else None,
        "cancel_requested": record.cancel_requested,
        "agent_version_id": record.agent_version_id,
        "parent_run_id": getattr(record, "parent_run_id", None),
        "attachment_ids": list(getattr(record, "attachment_ids", None) or []),
        "created_at": _iso(record.created_at),
        "started_at": _iso(record.started_at),
        "finished_at": _iso(record.finished_at),
    }


def _approval_dict(record: Any) -> dict[str, Any]:
    scope = getattr(record, "lease_scope", None)
    return {
        "id": record.id,
        "run_id": record.run_id,
        "call_id": record.call_id,
        "tool_name": record.tool_name,
        "arguments": redact_payload(record.arguments),
        "summary": redact_text(record.summary),
        "risk_review": getattr(record, "risk_review", None),
        "risk_level": getattr(record, "risk_level", None),
        "risk_label": getattr(record, "risk_label", None),
        "risk_source": getattr(record, "risk_source", None),
        "risk_guidance": getattr(record, "risk_guidance", None),
        "dangerous": bool(getattr(record, "dangerous", False)),
        "tool_policy": getattr(record, "tool_policy", None),
        "status": record.status,
        "decided_by": record.decided_by,
        "lease": (
            {
                "eligible": True,
                "minutes": 30,
                "label": str(scope.get("label") or record.tool_name),
            }
            if isinstance(scope, dict) and scope
            else {"eligible": False, "minutes": 0, "label": ""}
        ),
        "created_at": _iso(record.created_at),
        "expires_at": _iso(record.expires_at),
        "decided_at": _iso(record.decided_at),
        "executed_at": _iso(record.executed_at),
    }


def _lease_dict(record: Any) -> dict[str, Any]:
    scope = record.scope if isinstance(record.scope, dict) else {}
    return {
        "id": record.id,
        "session_id": record.session_id,
        "run_id": record.run_id,
        "approval_id": record.approval_id,
        "tool_name": record.tool_name,
        "source": record.source,
        "host": record.host,
        "resource": record.resource,
        "label": redact_text(record.label),
        "digest": str(scope.get("digest") or "")[:16],
        "created_by": record.created_by,
        "created_at": _iso(record.created_at),
        "expires_at": _iso(record.expires_at),
        "revoked_at": _iso(record.revoked_at),
        "revoked_by": record.revoked_by,
        "last_used_at": _iso(record.last_used_at),
        "use_count": int(record.use_count or 0),
    }


def _client_tool_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "run_id": record.run_id,
        "call_id": record.call_id,
        "tool_name": record.tool_name,
        "arguments": record.arguments,
        "status": record.status,
        "is_error": bool(record.is_error),
        "result_content": redact_text(record.result_content)
        if record.result_content
        else None,
        "created_at": _iso(record.created_at),
        "updated_at": _iso(record.updated_at),
        "consumed_at": _iso(record.consumed_at),
    }


def _document_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "title": record.title,
        "visibility": record.visibility,
        "workspace_id": getattr(record, "workspace_id", None),
        "chunk_count": record.chunk_count,
        "archived_at": _iso(getattr(record, "archived_at", None)),
        "created_at": _iso(record.created_at),
    }


def _workspace_dict(record: Any, session_count: int | None = None) -> dict[str, Any]:
    return {
        "id": record.id,
        "name": record.name,
        "description": getattr(record, "description", None),
        "folders": list(getattr(record, "folders", None) or []),
        "instructions": getattr(record, "instructions", None),
        "icon": getattr(record, "icon", None),
        "color": getattr(record, "color", None),
        "index_enabled": bool(getattr(record, "index_enabled", True)),
        "enabled": bool(getattr(record, "enabled", True)),
        "sort_order": int(getattr(record, "sort_order", 0) or 0),
        "retrieval_revision": int(getattr(record, "retrieval_revision", 0) or 0),
        "archived_at": _iso(getattr(record, "archived_at", None)),
        "session_count": session_count,
        "created_at": _iso(record.created_at),
        "updated_at": _iso(record.updated_at),
    }


def _library_item_dict(record: Any, latest_version: int | None = None) -> dict[str, Any]:
    return {
        "id": record.id,
        "kind": record.kind,
        "name": record.name,
        "description": record.description,
        "draft_content": record.draft_content,
        "catalog_key": getattr(record, "catalog_key", None),
        "permissions": dict(getattr(record, "permissions", None) or {}),
        "latest_version": latest_version,
        "created_at": _iso(record.created_at),
        "updated_at": _iso(record.updated_at),
    }


def _library_version_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "item_id": record.item_id,
        "version": record.version,
        "content": record.content,
        "created_at": _iso(record.created_at),
    }


def _agent_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "name": record.name,
        "description": record.description,
        "draft_config": record.draft_config,
        "published_version_id": record.published_version_id,
        "created_at": _iso(record.created_at),
        "updated_at": _iso(record.updated_at),
    }


def _agent_version_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "agent_id": record.agent_id,
        "version": record.version,
        "config": record.config,
        "created_at": _iso(record.created_at),
    }


def _eval_run_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "name": record.name,
        "variant_a": record.variant_a,
        "variant_b": record.variant_b,
        "summary": record.summary,
        "created_at": _iso(record.created_at),
        "finished_at": _iso(record.finished_at),
    }


def _eval_result_dict(record: Any) -> dict[str, Any]:
    return {
        "id": record.id,
        "eval_run_id": record.eval_run_id,
        "case_name": record.case_name,
        "variant": record.variant,
        "answer": record.answer,
        "hit": record.hit,
        "latency_ms": record.latency_ms,
        "total_tokens": record.total_tokens,
        "error": record.error,
    }
