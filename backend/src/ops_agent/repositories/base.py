"""仓储基础设施：共享常量、时间/搜索辅助与运行事件序号。"""

from __future__ import annotations

import logging
import re
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from core.audit import (
    command_fingerprint,
    command_preview,
    make_audit_record,
)
from core.db import (
    CUMULATIVE_EVENT_KINDS,
    SNAPSHOT_NEUTRAL_KINDS,
    ApprovalRecord,
    RunEventRecord,
    RunRecord,
    SessionRecord,
)
from core.event_bus import mark_run_event
from core.redaction import redact_payload, redact_text

logger = logging.getLogger(__name__)

TERMINAL_STATUSES = ("succeeded", "failed", "cancelled")
ACTIVE_STATUSES = ("running", "waiting_approval", "waiting_client_tool")
APPROVAL_TTL_MINUTES = 30
_SESSION_UNSET = object()
_EVENT_REDACTION_EXEMPT = {
    "client_tool_required",
    "assistant_delta",
    "assistant_thinking",
}


def _redact_event_payload(kind: str, payload: dict[str, Any]) -> dict[str, Any]:
    if kind in _EVENT_REDACTION_EXEMPT:
        return payload
    return redact_payload(payload)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _search_terms(query: str) -> list[str]:
    lowered = query.lower().strip()
    terms = [item for item in re.split(r"[\s,，;；:：]+", lowered) if item]
    for segment in re.findall(r"[\u4e00-\u9fff]{2,}", lowered):
        # 整段中文用于精确短语命中，二元组用于避免分词依赖
        terms.append(segment)
        terms.extend(segment[index : index + 2] for index in range(len(segment) - 1))
    unique: list[str] = []
    for term in terms:
        if len(term) >= 2 and term not in unique:
            unique.append(term)
    return unique[:16]


def _snippet(content: str, terms: list[str], *, limit: int = 240) -> str:
    compact = " ".join(content.split())
    if not compact:
        return ""
    lowered = compact.lower()
    matches = [
        (lowered.count(term), len(term), lowered.find(term))
        for term in terms
        if term in lowered
    ]
    if not matches:
        return compact[:limit]
    # 优先用最长（最具体）的命中词定位片段，避免被高频短词带走
    _, _, position = max(matches, key=lambda item: (item[1], item[0], -item[2]))
    start = max(0, position - limit // 3)
    end = min(len(compact), start + limit)
    start = max(0, end - limit)
    snippet = compact[start:end]
    if start > 0:
        snippet = "…" + snippet
    if end < len(compact):
        snippet = snippet + "…"
    return snippet


class RepositoryBase:
    def __init__(self, session_factory) -> None:
        self._sf = session_factory
        bind = getattr(session_factory, "kw", {}).get("bind")
        self.dialect = getattr(getattr(bind, "dialect", None), "name", "sqlite")

    def _append_event(
        self, session: Session, run_id: str, kind: str, payload: dict[str, Any]
    ) -> int:
        current = session.scalar(
            select(func.coalesce(func.max(RunEventRecord.seq), 0)).where(
                RunEventRecord.run_id == run_id
            )
        )
        seq = int(current or 0) + 1
        session.add(
            RunEventRecord(run_id=run_id, seq=seq, kind=kind, payload=payload)
        )
        if kind in CUMULATIVE_EVENT_KINDS:
            self._drop_superseded_snapshots(session, run_id, kind, seq)
        if kind == "tool_result":
            call_id = payload.get("id")
            if call_id:
                # 结果已落库，运行中的输出预览不再需要
                session.execute(
                    delete(RunEventRecord).where(
                        RunEventRecord.run_id == run_id,
                        RunEventRecord.kind == "tool_output_delta",
                        func.json_extract(RunEventRecord.payload, "$.id") == str(call_id),
                    )
                )
        mark_run_event(session, run_id)
        try:
            self._audit_run_event(session, run_id, kind, payload)
        except Exception:
            logger.exception("写入运行事件审计失败：run=%s kind=%s", run_id, kind)
        return seq

    def _drop_superseded_snapshots(
        self, session: Session, run_id: str, kind: str, seq: int
    ) -> None:
        """累计快照每行都是前缀全文，同段只留刚写入的这条。

        seq 先按写入前的最大值 +1 取号，删旧行不会让 seq 回退，
        SSE 用 Last-Event-ID 续传时仍能拿到包含全文的最新一条。
        """
        boundary = session.scalar(
            select(func.coalesce(func.max(RunEventRecord.seq), 0)).where(
                RunEventRecord.run_id == run_id,
                RunEventRecord.seq < seq,
                RunEventRecord.kind.not_in(
                    CUMULATIVE_EVENT_KINDS | SNAPSHOT_NEUTRAL_KINDS
                ),
            )
        )
        session.execute(
            delete(RunEventRecord).where(
                RunEventRecord.run_id == run_id,
                RunEventRecord.kind == kind,
                RunEventRecord.seq > int(boundary or 0),
                RunEventRecord.seq < seq,
            )
        )

    def _audit_run_event(
        self, session: Session, run_id: str, kind: str, payload: dict[str, Any]
    ) -> None:
        if kind not in {
            "tool_call",
            "tool_result",
            "permission_decision",
            "approval_required",
            "approval_decided",
            "lease_created",
            "lease_revoked",
            "budget_exceeded",
        }:
            return
        run = session.get(RunRecord, run_id)
        session_id = run.session_id if run is not None else None
        record = None
        if kind == "tool_call":
            tool_name = str(payload.get("name") or "工具")
            command = command_preview(payload.get("arguments"))
            fingerprint = command_fingerprint(payload.get("arguments"))
            summary = f"调用工具 {tool_name}"
            if command:
                summary += f"：{command[:160]}"
            metadata = {
                "tool": tool_name,
                "call_id": payload.get("id"),
            }
            if command:
                metadata["arguments_preview"] = command
            if fingerprint:
                metadata["command_sha256"] = fingerprint
            record = make_audit_record(
                category="execution",
                action="tool.requested",
                outcome="requested",
                summary=summary,
                session_id=session_id,
                run_id=run_id,
                resource_type="tool",
                resource_id=tool_name,
                metadata=metadata,
                source="runtime",
            )
        elif kind == "tool_result":
            ok = payload.get("ok") is not False
            tool_name = str(
                payload.get("name") or payload.get("tool") or "工具"
            )
            preview = redact_text(str(payload.get("content") or ""))[:300]
            metadata = {
                "tool": tool_name,
                "call_id": payload.get("id"),
                "ok": ok,
                "ref": payload.get("ref"),
                "size_bytes": payload.get("size_bytes"),
            }
            if preview:
                metadata["result_preview"] = preview
            record = make_audit_record(
                category="execution",
                action="tool.completed" if ok else "tool.failed",
                outcome="succeeded" if ok else "failed",
                severity="info" if ok else "warning",
                summary=f"工具 {tool_name} 执行{'成功' if ok else '失败'}",
                session_id=session_id,
                run_id=run_id,
                resource_type="tool",
                resource_id=tool_name,
                metadata=metadata,
                source="runtime",
            )
        elif kind == "permission_decision":
            tool_name = str(payload.get("tool") or "工具")
            effect = str(payload.get("effect") or "")
            reason = str(payload.get("reason") or "")
            record = make_audit_record(
                category="execution",
                action=(
                    "permission.denied"
                    if effect == "deny"
                    else f"permission.{effect or 'unknown'}"
                ),
                outcome="denied" if effect == "deny" else effect or "unknown",
                severity="warning" if effect == "deny" else "info",
                summary=f"权限判定：{tool_name} {effect or 'unknown'} {reason}".strip(),
                session_id=session_id,
                run_id=run_id,
                resource_type="tool",
                resource_id=tool_name,
                metadata={
                    "tool": tool_name,
                    "call_id": payload.get("call_id"),
                    "effect": effect,
                    "code": payload.get("code"),
                    "reason": reason,
                    "source": payload.get("source"),
                    "read_only": payload.get("read_only"),
                    "destructive": payload.get("destructive"),
                    "arguments_preview": payload.get("arguments"),
                },
                source="runtime",
            )
        elif kind == "approval_required":
            approval_id = str(payload.get("approval_id") or "")
            tool_name = str(payload.get("tool") or "工具")
            record = make_audit_record(
                category="approval",
                action="approval.requested",
                outcome="requested",
                severity="warning",
                summary=f"请求审批：{tool_name}",
                session_id=session_id,
                run_id=run_id,
                resource_type="approval",
                resource_id=approval_id or None,
                metadata={
                    "approval_id": approval_id or None,
                    "tool": tool_name,
                    "call_id": payload.get("call_id"),
                    "dangerous": bool(payload.get("dangerous")),
                    "expires_at": payload.get("expires_at"),
                    "summary": redact_text(str(payload.get("summary") or ""))[:300],
                },
                source="runtime",
            )
        elif kind == "approval_decided":
            approval_id = str(payload.get("approval_id") or "")
            approval = (
                session.get(ApprovalRecord, approval_id)
                if approval_id
                else None
            )
            decision = str(payload.get("decision") or "")
            tool_name = getattr(approval, "tool_name", None) or "工具"
            if decision in ("approved", "rejected"):
                record = make_audit_record(
                    category="approval",
                    action=f"approval.{decision}",
                    outcome=decision,
                    severity="warning",
                    summary=(
                        f"审批{'通过' if decision == 'approved' else '拒绝'}："
                        f"{tool_name}"
                    ),
                    session_id=session_id,
                    run_id=run_id,
                    resource_type="approval",
                    resource_id=approval_id or None,
                    metadata={
                        "approval_id": approval_id or None,
                        "tool": tool_name,
                        "decision": decision,
                        "decided_by": payload.get("decided_by"),
                    },
                    source="runtime",
                )
        elif kind == "lease_created":
            lease_id = str(payload.get("lease_id") or "")
            label = str(payload.get("label") or "授权")
            record = make_audit_record(
                category="approval",
                action="lease.created",
                outcome="succeeded",
                severity="warning",
                summary=f"创建授权租约：{label}",
                session_id=session_id,
                run_id=run_id,
                resource_type="lease",
                resource_id=lease_id or None,
                metadata={
                    "lease_id": lease_id or None,
                    "approval_id": payload.get("approval_id"),
                    "tool": payload.get("tool"),
                    "label": label,
                    "minutes": payload.get("minutes"),
                    "expires_at": payload.get("expires_at"),
                },
                source="runtime",
            )
        elif kind == "lease_revoked":
            lease_id = str(payload.get("lease_id") or "")
            label = str(payload.get("label") or "授权")
            record = make_audit_record(
                category="approval",
                action="lease.revoked",
                outcome="succeeded",
                severity="warning",
                summary=f"撤销授权租约：{label}",
                session_id=session_id,
                run_id=run_id,
                resource_type="lease",
                resource_id=lease_id or None,
                metadata={
                    "lease_id": lease_id or None,
                    "label": label,
                    "revoked_by": payload.get("revoked_by"),
                },
                source="runtime",
            )
        elif kind == "budget_exceeded":
            reasons = payload.get("reasons") or []
            if not isinstance(reasons, list):
                reasons = [str(reasons)]
            record = make_audit_record(
                category="execution",
                action="run.budget_exceeded",
                outcome="failed",
                severity="warning",
                summary="运行达到预算上限：" + "；".join(
                    str(item) for item in reasons
                )[:300],
                session_id=session_id,
                run_id=run_id,
                resource_type="run",
                resource_id=run_id,
                metadata={"reasons": reasons},
                source="runtime",
            )
        if record is not None:
            session.add(record)

    def _mark_session_run(
        self,
        session: Session,
        session_id: str,
        status: str,
        *,
        unread: bool = False,
        keep_active: bool = False,
    ) -> None:
        record = session.get(SessionRecord, session_id)
        if record is None:
            return
        if keep_active and record.last_run_status in (
            "running",
            "waiting_approval",
            "waiting_client_tool",
        ):
            return
        record.last_run_status = status
        record.last_run_at = _now()
        if unread:
            record.unread = True
