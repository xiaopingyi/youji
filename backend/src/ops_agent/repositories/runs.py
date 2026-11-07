"""运行、审批、客户端工具与运行事件。"""

from __future__ import annotations

import json
import time
import uuid
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import func, or_, select, text, update
from sqlalchemy.exc import IntegrityError, OperationalError

from core.db import (
    ApprovalRecord,
    CapabilityLeaseRecord,
    ClientToolCallRecord,
    MessageRecord,
    RunEventRecord,
    RunInjectionRecord,
    RunRecord,
    SessionEventRecord,
    SessionRecord,
)
from core.leases import (
    LEASE_DEFAULT_MINUTES,
    LEASE_MAX_MINUTES,
    lease_matches,
)
from core.policy.risk import approval_risk_fields
from core.redaction import redact_payload, redact_text
from ops_agent.repositories.extension_context import load_payload, save_payload
from ops_agent.repositories.base import (
    ACTIVE_STATUSES,
    APPROVAL_TTL_MINUTES,
    TERMINAL_STATUSES,
    _now,
    _redact_event_payload,
)

_APPROVAL_NAMESPACE = "ops.approval_policy"
_APPROVAL_FIELDS = (
    "policy_revision",
    "policy_parser_version",
    "command_fingerprint",
    "normalized_command",
    "parser_status",
    "policy_rules",
    "policy_decision",
    "risk_review",
    "risk_level",
    "risk_label",
    "risk_source",
    "risk_guidance",
    "dangerous",
    "tool_policy",
    "target_address",
    "mode_at_creation",
    "lease_eligible",
)


def _approval_payload(
    policy: dict[str, Any], risk_review: dict[str, Any] | None
) -> dict[str, Any]:
    decision = policy.get("decision")
    if not isinstance(decision, dict):
        decision = {}
    effect = str(policy.get("effect") or decision.get("decision") or "ask")
    risk_fields = approval_risk_fields(
        effect=effect,
        code=str(decision.get("code") or policy.get("code") or ""),
        dangerous=bool(policy.get("dangerous")),
        parser_status=str(policy.get("parser_status") or ""),
        risk_review=risk_review,
    )
    return {
        "policy_revision": policy.get("revision"),
        "policy_parser_version": policy.get("parser_version"),
        "command_fingerprint": policy.get("fingerprint"),
        "normalized_command": policy.get("normalized_command"),
        "parser_status": policy.get("parser_status"),
        "policy_rules": policy.get("rules"),
        "policy_decision": policy.get("decision"),
        "risk_review": dict(risk_review) if risk_review else None,
        **risk_fields,
        "dangerous": bool(policy.get("dangerous")),
        "tool_policy": policy.get("tool_policy"),
        "target_address": policy.get("target_address"),
        "mode_at_creation": policy.get("mode"),
        "lease_eligible": policy.get("lease_eligible"),
    }


def _apply_approval_payload(record: Any, payload: dict[str, Any]) -> Any:
    for field in _APPROVAL_FIELDS:
        setattr(record, field, payload.get(field))
    return record


def _hydrate_approval(session: Any, record: Any) -> Any:
    if record is None:
        return None
    return _apply_approval_payload(
        record,
        load_payload(
            session,
            "approvals",
            record.id,
            _APPROVAL_NAMESPACE,
        ),
    )


# 认领下一条可执行的运行：同一会话内已有 running/waiting_approval 时跳过，
# 保证同一会话串行、不同会话可并发；多 Worker 场景由 SKIP LOCKED 互斥。
_CLAIM_SQL = text(
    """
    WITH candidate AS (
        SELECT r.id
        FROM runs r
        WHERE r.status = 'queued'
          AND NOT EXISTS (
              SELECT 1 FROM runs active
              WHERE active.session_id = r.session_id
                AND active.status IN ('running', 'waiting_approval', 'waiting_client_tool')
          )
        ORDER BY r.created_at, r.id
        FOR UPDATE SKIP LOCKED
        LIMIT 1
    )
    UPDATE runs
    SET status = 'running', started_at = now()
    WHERE id IN (SELECT id FROM candidate)
    RETURNING id
    """
)


class RunRepositoryMixin:
    # ---------- client-executed tools ----------
    def ensure_client_tool_call(
        self,
        *,
        run_id: str,
        call_id: str,
        tool_name: str,
        arguments: dict[str, Any],
    ) -> ClientToolCallRecord:
        with self._sf() as session:
            existing = session.scalar(
                select(ClientToolCallRecord).where(
                    ClientToolCallRecord.run_id == run_id,
                    ClientToolCallRecord.call_id == call_id,
                )
            )
            if existing is not None:
                return existing
            record = ClientToolCallRecord(
                id=str(uuid.uuid4()),
                run_id=run_id,
                call_id=call_id,
                tool_name=tool_name,
                arguments=dict(arguments),
                status="pending",
            )
            session.add(record)
            try:
                session.commit()
            except IntegrityError:
                session.rollback()
                return session.scalar(
                    select(ClientToolCallRecord).where(
                        ClientToolCallRecord.run_id == run_id,
                        ClientToolCallRecord.call_id == call_id,
                    )
                )
            session.refresh(record)
            return record

    def finish_client_tool_call(
        self,
        *,
        run_id: str,
        call_id: str,
        content: str,
        is_error: bool = False,
    ) -> ClientToolCallRecord | None:
        with self._sf() as session:
            record = session.scalar(
                select(ClientToolCallRecord).where(
                    ClientToolCallRecord.run_id == run_id,
                    ClientToolCallRecord.call_id == call_id,
                )
            )
            if record is None or record.status != "pending":
                return None
            record.status = "completed"
            record.result_content = content
            record.is_error = is_error
            session.commit()
            session.refresh(record)
            return record

    def claim_completed_client_tool(self, run_id: str) -> ClientToolCallRecord | None:
        with self._sf() as session:
            record = session.scalar(
                select(ClientToolCallRecord)
                .where(
                    ClientToolCallRecord.run_id == run_id,
                    ClientToolCallRecord.status == "completed",
                    ClientToolCallRecord.consumed_at.is_(None),
                )
                .order_by(ClientToolCallRecord.created_at)
            )
            if record is None:
                return None
            updated = session.execute(
                update(ClientToolCallRecord)
                .where(
                    ClientToolCallRecord.id == record.id,
                    ClientToolCallRecord.status == "completed",
                    ClientToolCallRecord.consumed_at.is_(None),
                )
                .values(consumed_at=_now())
            )
            if updated.rowcount == 0:
                session.rollback()
                return None
            session.commit()
            session.refresh(record)
            return record

    def list_client_tool_calls(self, run_id: str) -> list[ClientToolCallRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ClientToolCallRecord)
                    .where(ClientToolCallRecord.run_id == run_id)
                    .order_by(ClientToolCallRecord.created_at)
                )
            )


    # ---------- runs ----------

    def create_run(
        self,
        session_id: str,
        question: str,
        *,
        agent_version_id: str | None = None,
        parent_run_id: str | None = None,
        attachment_ids: list[str] | None = None,
        scheduled_task_id: str | None = None,
        auto_continue: bool = False,
        read_only: bool = False,
        record_user_message: bool = True,
    ) -> RunRecord:
        with self._sf() as session:
            message = None
            if record_user_message:
                message = MessageRecord(
                    session_id=session_id,
                    role="user",
                    content=question,
                    attachment_ids=list(attachment_ids or []),
                )
                session.add(message)
                session.flush()
            run = RunRecord(
                id=str(uuid.uuid4()),
                session_id=session_id,
                question=question,
                question_message_id=message.id if message is not None else None,
                agent_version_id=agent_version_id,
                parent_run_id=parent_run_id,
                scheduled_task_id=scheduled_task_id,
                attachment_ids=list(attachment_ids or []),
                status="queued",
                auto_continue=auto_continue,
                read_only=read_only,
            )
            session.add(run)
            session.flush()
            if record_user_message:
                self._append_session_event(
                    session,
                    session_id=session_id,
                    run_id=run.id,
                    kind="message",
                    role="user",
                    content=question,
                    payload={"message_id": message.id},
                )
            # 初始事件与 run 同事务提交，避免 Worker 先认领导致事件序号竞争
            self._append_event(session, run.id, "status", {"status": "queued"})
            self._mark_session_run(
                session, session_id, "queued", keep_active=True
            )
            session.commit()
            return run

    def get_run(self, run_id: str) -> RunRecord | None:
        with self._sf() as session:
            return session.get(RunRecord, run_id)

    def list_active_runs(self) -> list[RunRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(RunRecord)
                    .where(RunRecord.status.in_(ACTIVE_STATUSES))
                    .order_by(RunRecord.created_at)
                )
            )

    def list_child_runs(self, parent_run_id: str) -> list[RunRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(RunRecord)
                    .where(RunRecord.parent_run_id == parent_run_id)
                    .order_by(RunRecord.created_at)
                )
            )

    def list_runs_by_status(self, status: str) -> list[RunRecord]:
        with self._sf() as session:
            return list(
                session.scalars(select(RunRecord).where(RunRecord.status == status))
            )

    def list_runs(self, session_id: str) -> list[RunRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(RunRecord)
                    .where(RunRecord.session_id == session_id)
                    .order_by(RunRecord.created_at.desc())
                )
            )

    def claim_next_run(self) -> RunRecord | None:
        # 事件表唯一索引在并发插入时可能触发瞬时死锁，重试后即可恢复
        for attempt in range(3):
            try:
                return self._claim_next_run_once()
            except OperationalError:
                if attempt >= 2:
                    raise
                time.sleep(0.1 * (attempt + 1))
        return None

    def _claim_next_run_once(self) -> RunRecord | None:
        if self.dialect == "sqlite":
            return self._claim_next_run_sqlite()
        with self._sf() as session:
            row = session.execute(_CLAIM_SQL).first()
            if row is None:
                return None
            run = session.get(RunRecord, row[0])
            if run is None:
                return None
            self._append_event(session, run.id, "status", {"status": "running"})
            self._mark_session_run(session, run.session_id, "running")
            session.commit()
            return run

    def _claim_next_run_sqlite(self) -> RunRecord | None:
        with self._sf() as session:
            active_sessions = set(
                session.scalars(
                    select(RunRecord.session_id).where(
                        RunRecord.status.in_(
                            ("running", "waiting_approval", "waiting_client_tool")
                        )
                    )
                )
            )
            queued = session.scalars(
                select(RunRecord)
                .where(RunRecord.status == "queued")
                .order_by(RunRecord.created_at, RunRecord.id)
            )
            target = next(
                (run for run in queued if run.session_id not in active_sessions), None
            )
            if target is None:
                return None
            updated = session.execute(
                update(RunRecord)
                .where(RunRecord.id == target.id, RunRecord.status == "queued")
                .values(status="running", started_at=_now())
            )
            if updated.rowcount == 0:
                session.rollback()
                return None
            self._append_event(session, target.id, "status", {"status": "running"})
            self._mark_session_run(session, target.session_id, "running")
            session.commit()
            session.refresh(target)
            return target

    def finish_run(
        self,
        run_id: str,
        *,
        status: str,
        answer: str | None = None,
        error: str | None = None,
    ) -> None:
        with self._sf() as session:
            run = session.get(RunRecord, run_id)
            if run is None:
                return
            run.status = status
            run.answer = answer
            run.error = error
            run.finished_at = _now()
            self._append_event(session, run_id, "status", {"status": status})
            self._mark_session_run(
                session,
                run.session_id,
                status,
                unread=status in TERMINAL_STATUSES,
            )
            session.commit()

    def _cancel_descendants(self, session: Any, parent_run_id: str) -> list[str]:
        """父运行停止时，把仍在执行的子任务一并停掉。"""
        stopped: list[str] = []
        children = list(
            session.scalars(
                select(RunRecord).where(RunRecord.parent_run_id == parent_run_id)
            )
        )
        for child in children:
            if child.status in TERMINAL_STATUSES:
                continue
            if child.status == "running":
                child.cancel_requested = True
                self._append_event(session, child.id, "stop_requested", {})
            else:
                child.status = "cancelled"
                child.finished_at = _now()
                self._append_event(
                    session, child.id, "status", {"status": "cancelled"}
                )
                self._mark_session_run(
                    session, child.session_id, "cancelled", unread=True
                )
            stopped.append(child.id)
            stopped.extend(self._cancel_descendants(session, child.id))
        return stopped

    def request_cancel(self, run_id: str) -> str | None:
        with self._sf() as session:
            run = session.get(RunRecord, run_id)
            if run is None:
                return None
            if run.status == "queued":
                run.status = "cancelled"
                run.finished_at = _now()
                self._append_event(session, run_id, "status", {"status": "cancelled"})
                self._mark_session_run(
                    session, run.session_id, "cancelled", unread=True
                )
            elif run.status == "waiting_approval":
                # 取消等待中的审批：把尚未决策的审批一并置为拒绝，避免悬挂的审批卡片
                pending = session.scalars(
                    select(ApprovalRecord).where(
                        ApprovalRecord.run_id == run_id, ApprovalRecord.status == "pending"
                    )
                )
                for approval in pending:
                    approval.status = "rejected"
                    approval.decided_by = "system:run-cancelled"
                    approval.decided_at = _now()
                    self._append_event(
                        session,
                        run_id,
                        "approval_decided",
                        {
                            "approval_id": approval.id,
                            "decision": "rejected",
                            "decided_by": "system:run-cancelled",
                        },
                    )
                run.status = "cancelled"
                run.finished_at = _now()
                self._append_event(session, run_id, "status", {"status": "cancelled"})
                self._mark_session_run(
                    session, run.session_id, "cancelled", unread=True
                )
            elif run.status == "waiting_client_tool":
                pending = session.scalars(
                    select(ClientToolCallRecord).where(
                        ClientToolCallRecord.run_id == run_id,
                        ClientToolCallRecord.status == "pending",
                    )
                )
                for call in pending:
                    call.status = "cancelled"
                run.status = "cancelled"
                run.finished_at = _now()
                self._append_event(session, run_id, "status", {"status": "cancelled"})
                self._mark_session_run(
                    session, run.session_id, "cancelled", unread=True
                )
            elif run.status in ACTIVE_STATUSES:
                run.cancel_requested = True
            self._cancel_descendants(session, run_id)
            session.commit()
            return run.status

    def is_cancel_requested(self, run_id: str) -> bool:
        with self._sf() as session:
            value = session.scalar(
                select(RunRecord.cancel_requested).where(RunRecord.id == run_id)
            )
            return bool(value)

    def update_run_status(self, run_id: str, status: str) -> None:
        with self._sf() as session:
            run = session.get(RunRecord, run_id)
            if run is None:
                return
            run.status = status
            self._append_event(session, run_id, "status", {"status": status})
            self._mark_session_run(
                session,
                run.session_id,
                status,
                unread=status in TERMINAL_STATUSES,
            )
            session.commit()

    def fail_orphaned_runs(
        self, *, reason: str = "服务重启，运行已中断，请重新发起"
    ) -> int:
        """回收上一个进程遗留的 running 运行，避免会话永久停在执行中。"""
        with self._sf() as session:
            runs = list(
                session.scalars(
                    select(RunRecord).where(RunRecord.status == "running")
                )
            )
            for run in runs:
                run.status = "failed"
                run.error = reason
                run.finished_at = _now()
                self._append_event(session, run.id, "error", {"message": reason})
                self._append_event(
                    session, run.id, "status", {"status": "failed"}
                )
                self._mark_session_run(
                    session, run.session_id, "failed", unread=True
                )
            session.commit()
            return len(runs)

    def stop_session(self, session_id: str) -> dict[str, Any]:
        """停止会话：取消队列/待审批运行，并请求取消正在执行的运行。"""
        with self._sf() as session:
            runs = list(
                session.scalars(
                    select(RunRecord).where(RunRecord.session_id == session_id)
                )
            )
            stopped: list[str] = []
            running = False
            active_ids = {
                run.id
                for run in runs
                if run.status in ACTIVE_STATUSES or run.status == "interjected"
            }
            for run in runs:
                if run.status == "queued":
                    run.status = "cancelled"
                    run.finished_at = _now()
                    self._append_event(
                        session, run.id, "status", {"status": "cancelled"}
                    )
                    stopped.append(run.id)
                elif run.status == "waiting_approval":
                    pending = session.scalars(
                        select(ApprovalRecord).where(
                            ApprovalRecord.run_id == run.id,
                            ApprovalRecord.status == "pending",
                        )
                    )
                    for approval in pending:
                        approval.status = "rejected"
                        approval.decided_by = "system:session-stopped"
                        approval.decided_at = _now()
                        self._append_event(
                            session,
                            run.id,
                            "approval_decided",
                            {
                                "approval_id": approval.id,
                                "decision": "rejected",
                                "decided_by": "system:session-stopped",
                            },
                        )
                    run.status = "cancelled"
                    run.finished_at = _now()
                    self._append_event(
                        session, run.id, "status", {"status": "cancelled"}
                    )
                    stopped.append(run.id)
                elif run.status == "waiting_client_tool":
                    pending_calls = session.scalars(
                        select(ClientToolCallRecord).where(
                            ClientToolCallRecord.run_id == run.id,
                            ClientToolCallRecord.status == "pending",
                        )
                    )
                    for call in pending_calls:
                        call.status = "cancelled"
                    run.status = "cancelled"
                    run.finished_at = _now()
                    self._append_event(
                        session, run.id, "status", {"status": "cancelled"}
                    )
                    stopped.append(run.id)
                elif run.status == "running":
                    running = True
                    stopped.append(run.id)
                    if not run.cancel_requested:
                        run.cancel_requested = True
                        self._append_event(
                            session, run.id, "stop_requested", {}
                        )

            pending_injections = list(
                session.scalars(
                    select(RunInjectionRecord).where(
                        RunInjectionRecord.run_id.in_(active_ids),
                        RunInjectionRecord.status == "pending",
                    )
                )
            ) if active_ids else []
            for injection in pending_injections:
                source = (
                    session.get(RunRecord, injection.source_run_id)
                    if injection.source_run_id
                    else None
                )
                if source is not None and source.status == "interjected":
                    source.status = "cancelled"
                    source.finished_at = _now()
                    self._append_event(
                        session, source.id, "status", {"status": "cancelled"}
                    )
                    stopped.append(source.id)
                session.delete(injection)

            for stopped_id in stopped:
                self._cancel_descendants(session, stopped_id)
            record = session.get(SessionRecord, session_id)
            if record is not None and stopped and not running:
                record.last_run_status = "cancelled"
                record.last_run_at = _now()
                record.unread = False
            session.commit()
            return {"stopped_run_ids": stopped, "running": running}

    def interject_run(
        self, queued_run_id: str, active_run_id: str, content: str
    ) -> tuple[RunRecord, RunRecord] | None:
        with self._sf() as session:
            queued = session.get(RunRecord, queued_run_id)
            active = session.get(RunRecord, active_run_id)
            if (
                queued is None
                or active is None
                or queued.status != "queued"
                or active.status not in ACTIVE_STATUSES
                or queued.session_id != active.session_id
            ):
                return None
            session.add(
                RunInjectionRecord(
                    id=str(uuid.uuid4()),
                    run_id=active.id,
                    session_id=active.session_id,
                    source_run_id=queued.id,
                    content=content,
                    status="pending",
                )
            )
            queued.status = "interjected"
            queued.finished_at = _now()
            self._append_event(
                session, queued.id, "status", {"status": "interjected"}
            )
            self._append_event(
                session,
                queued.id,
                "interjected",
                {"into_run_id": active.id},
            )
            self._append_event(
                session,
                active.id,
                "injection_queued",
                {
                    "source_run_id": queued.id,
                    "preview": content[:200],
                },
            )
            session.commit()
            session.refresh(queued)
            session.refresh(active)
            return queued, active

    def claim_run_injections(self, run_id: str) -> list[RunInjectionRecord]:
        with self._sf() as session:
            records = list(
                session.scalars(
                    select(RunInjectionRecord)
                    .where(
                        RunInjectionRecord.run_id == run_id,
                        RunInjectionRecord.status == "pending",
                    )
                    .order_by(RunInjectionRecord.created_at)
                )
            )
            now = _now()
            for record in records:
                record.status = "delivered"
                record.delivered_at = now
            session.commit()
            return records

    def requeue_pending_injections(self, run_id: str) -> list[str]:
        with self._sf() as session:
            pending = list(
                session.scalars(
                    select(RunInjectionRecord).where(
                        RunInjectionRecord.run_id == run_id,
                        RunInjectionRecord.status == "pending",
                    )
                )
            )
            requeued: list[str] = []
            for injection in pending:
                source = (
                    session.get(RunRecord, injection.source_run_id)
                    if injection.source_run_id
                    else None
                )
                if source is not None and source.status == "interjected":
                    source.status = "queued"
                    source.finished_at = None
                    self._append_event(
                        session, source.id, "status", {"status": "queued"}
                    )
                    self._mark_session_run(session, source.session_id, "queued")
                    requeued.append(source.id)
                session.delete(injection)
            session.commit()
            return requeued

    def update_queued_question(
        self, run_id: str, content: str
    ) -> RunRecord | None:
        with self._sf() as session:
            run = session.get(RunRecord, run_id)
            if run is None or run.status != "queued":
                return None
            run.question = content
            if run.question_message_id:
                message = session.get(MessageRecord, run.question_message_id)
                if message is not None:
                    message.content = content
            events = session.scalars(
                select(SessionEventRecord).where(
                    SessionEventRecord.run_id == run.id,
                    SessionEventRecord.kind == "message",
                    SessionEventRecord.role == "user",
                )
            )
            for event in events:
                event.content = content
            self._append_event(
                session, run.id, "question_edited", {"content": content[:500]}
            )
            session.commit()
            session.refresh(run)
            return run

    def move_queued_run(
        self, run_id: str, direction: str
    ) -> list[RunRecord] | None:
        """调整同一会话内排队消息的顺序；只重排 created_at，不改消息归属。"""
        if direction not in ("up", "down"):
            return None
        with self._sf() as session:
            run = session.get(RunRecord, run_id)
            if run is None or run.status != "queued":
                return None
            queued = list(
                session.scalars(
                    select(RunRecord)
                    .where(
                        RunRecord.session_id == run.session_id,
                        RunRecord.status == "queued",
                    )
                    .order_by(RunRecord.created_at, RunRecord.id)
                )
            )
            index = next(
                (position for position, item in enumerate(queued) if item.id == run_id),
                None,
            )
            if index is None:
                return None
            target = index - 1 if direction == "up" else index + 1
            if target < 0 or target >= len(queued):
                return queued
            queued[index], queued[target] = queued[target], queued[index]
            base = min(
                (item.created_at for item in queued if item.created_at),
                default=_now(),
            )
            for offset, item in enumerate(queued):
                item.created_at = base + timedelta(milliseconds=offset)
            self._append_event(
                session,
                run_id,
                "queue_moved",
                {"direction": direction},
            )
            session.commit()
            return queued

    def delete_queued_run(self, run_id: str) -> bool:
        with self._sf() as session:
            run = session.get(RunRecord, run_id)
            if run is None or run.status != "queued":
                return False
            session_id = run.session_id
            events = list(
                session.scalars(
                    select(SessionEventRecord).where(
                        SessionEventRecord.run_id == run.id
                    )
                )
            )
            for event in events:
                session.delete(event)
            injections = list(
                session.scalars(
                    select(RunInjectionRecord).where(
                        or_(
                            RunInjectionRecord.run_id == run.id,
                            RunInjectionRecord.source_run_id == run.id,
                        )
                    )
                )
            )
            for injection in injections:
                session.delete(injection)
            if run.question_message_id:
                message = session.get(MessageRecord, run.question_message_id)
                if message is not None:
                    session.delete(message)
            session.delete(run)
            remaining = list(
                session.scalars(
                    select(RunRecord).where(RunRecord.session_id == session_id)
                )
            )
            record = session.get(SessionRecord, session_id)
            if record is not None:
                latest = max(
                    remaining, key=lambda item: item.created_at, default=None
                )
                record.last_run_status = latest.status if latest else None
                record.last_run_at = (
                    latest.finished_at or latest.created_at if latest else None
                )
            session.commit()
            return True

    # ---------- approvals ----------

    def ensure_approval(
        self,
        *,
        run_id: str,
        call_id: str,
        tool_name: str,
        arguments: dict[str, Any],
        summary: str,
        ttl_minutes: int = APPROVAL_TTL_MINUTES,
        lease_scope: dict[str, Any] | None = None,
        policy: dict[str, Any] | None = None,
        risk_review: dict[str, Any] | None = None,
    ) -> ApprovalRecord:
        with self._sf() as session:
            existing = session.scalar(
                select(ApprovalRecord).where(
                    ApprovalRecord.run_id == run_id, ApprovalRecord.call_id == call_id
                )
            )
            if existing is not None:
                return _hydrate_approval(session, existing)
            run = session.get(RunRecord, run_id)
            policy = dict(policy or {})
            payload = _approval_payload(policy, risk_review)
            record = ApprovalRecord(
                id=str(uuid.uuid4()),
                run_id=run_id,
                session_id=run.session_id if run is not None else "",
                call_id=call_id,
                tool_name=tool_name,
                arguments=dict(arguments),
                summary=redact_text(summary),
                lease_scope=dict(lease_scope) if lease_scope else None,
                status="pending",
                expires_at=_now() + timedelta(minutes=ttl_minutes),
            )
            session.add(record)
            session.flush()
            save_payload(
                session,
                "approvals",
                record.id,
                _APPROVAL_NAMESPACE,
                payload,
            )
            _apply_approval_payload(record, payload)
            try:
                session.commit()
            except IntegrityError:
                session.rollback()
                found = session.scalar(
                    select(ApprovalRecord).where(
                        ApprovalRecord.run_id == run_id, ApprovalRecord.call_id == call_id
                    )
                )
                if found is None:
                    raise
                return _hydrate_approval(session, found)
            return record

    def set_approval_risk_review(
        self, approval_id: str, risk_review: dict[str, Any]
    ) -> None:
        with self._sf() as session:
            record = session.get(ApprovalRecord, approval_id)
            if record is None:
                return
            payload = load_payload(
                session, "approvals", approval_id, _APPROVAL_NAMESPACE
            )
            payload["risk_review"] = dict(risk_review)
            refreshed = _approval_payload(
                {
                    "decision": payload.get("policy_decision"),
                    "parser_status": payload.get("parser_status"),
                    "dangerous": bool(payload.get("dangerous")),
                },
                risk_review,
            )
            for field in (
                "risk_level",
                "risk_label",
                "risk_source",
                "risk_guidance",
            ):
                payload[field] = refreshed.get(field)
            save_payload(
                session, "approvals", approval_id, _APPROVAL_NAMESPACE, payload
            )
            for field in (
                "risk_review",
                "risk_level",
                "risk_label",
                "risk_source",
                "risk_guidance",
            ):
                setattr(record, field, payload.get(field))
            session.commit()

    def get_approval(self, approval_id: str) -> ApprovalRecord | None:
        with self._sf() as session:
            return _hydrate_approval(
                session, session.get(ApprovalRecord, approval_id)
            )

    def find_approval(self, run_id: str, call_id: str) -> ApprovalRecord | None:
        with self._sf() as session:
            return _hydrate_approval(
                session,
                session.scalar(
                    select(ApprovalRecord).where(
                        ApprovalRecord.run_id == run_id,
                        ApprovalRecord.call_id == call_id,
                    )
                ),
            )

    def list_approvals(self, run_id: str) -> list[ApprovalRecord]:
        with self._sf() as session:
            records = list(
                session.scalars(
                    select(ApprovalRecord)
                    .where(ApprovalRecord.run_id == run_id)
                    .order_by(ApprovalRecord.created_at)
                )
            )
            return [_hydrate_approval(session, record) for record in records]

    def decide_approval(
        self,
        approval_id: str,
        *,
        decision: str,
        decided_by: str,
        lease_minutes: int = 0,
    ) -> tuple[str, ApprovalRecord | None]:
        """审批决策；返回 (结果, 记录)。

        结果：ok/already_same/conflict/expired/not_found/lease_not_supported。
        批准时可在同一事务内创建授权租约。
        """
        if decision not in ("approved", "rejected"):
            raise ValueError("decision 必须是 approved 或 rejected")
        if lease_minutes < 0 or lease_minutes > LEASE_MAX_MINUTES:
            raise ValueError(f"lease_minutes 必须在 0-{LEASE_MAX_MINUTES} 之间")
        with self._sf() as session:
            record = session.get(ApprovalRecord, approval_id)
            if record is None:
                return "not_found", None
            if record.status == decision:
                return "already_same", _hydrate_approval(session, record)
            if record.status != "pending":
                return "conflict", _hydrate_approval(session, record)
            if record.expires_at <= _now():
                record.status = "expired"
                run = session.get(RunRecord, record.run_id)
                if run is not None and run.status == "waiting_approval":
                    reason = "审批已过期，需要重新发起"
                    run.status = "failed"
                    run.error = reason
                    run.finished_at = _now()
                    self._append_event(
                        session, record.run_id, "error", {"message": reason}
                    )
                    self._append_event(
                        session, record.run_id, "status", {"status": "failed"}
                    )
                    self._mark_session_run(
                        session, run.session_id, "failed", unread=True
                    )
                session.commit()
                return "expired", _hydrate_approval(session, record)
            if decision == "approved" and lease_minutes > 0:
                scope = (
                    dict(record.lease_scope)
                    if isinstance(record.lease_scope, dict)
                    else None
                )
                if not scope:
                    return "lease_not_supported", _hydrate_approval(session, record)
                lease = CapabilityLeaseRecord(
                    id=str(uuid.uuid4()),
                    session_id=record.session_id,
                    run_id=record.run_id,
                    approval_id=record.id,
                    tool_name=record.tool_name,
                    source=str(scope.get("source") or "builtin"),
                    host=scope.get("host"),
                    resource=scope.get("resource"),
                    scope=scope,
                    label=str(scope.get("label") or record.tool_name)[:200],
                    created_by=decided_by,
                    expires_at=_now() + timedelta(minutes=lease_minutes),
                    use_count=0,
                )
                session.add(lease)
                self._append_event(
                    session,
                    record.run_id,
                    "lease_created",
                    {
                        "lease_id": lease.id,
                        "approval_id": record.id,
                        "tool": record.tool_name,
                        "label": lease.label,
                        "minutes": lease_minutes,
                        "expires_at": lease.expires_at.isoformat(),
                    },
                )
            record.status = decision
            record.decided_by = decided_by
            record.decided_at = _now()
            self._append_event(
                session,
                record.run_id,
                "approval_decided",
                {"approval_id": record.id, "decision": decision, "decided_by": decided_by},
            )
            run = session.get(RunRecord, record.run_id)
            if run is not None and run.status == "waiting_approval":
                run.status = "queued"
                self._append_event(session, record.run_id, "status", {"status": "queued"})
                self._mark_session_run(session, run.session_id, "queued")
            session.commit()
            return "ok", _hydrate_approval(session, record)

    # ---------- capability leases ----------

    def create_lease(
        self,
        *,
        session_id: str,
        run_id: str | None,
        approval_id: str | None,
        scope: dict[str, Any],
        created_by: str,
        minutes: int = LEASE_DEFAULT_MINUTES,
    ) -> CapabilityLeaseRecord:
        if minutes < 1 or minutes > LEASE_MAX_MINUTES:
            raise ValueError(f"minutes 必须在 1-{LEASE_MAX_MINUTES} 之间")
        with self._sf() as session:
            lease = CapabilityLeaseRecord(
                id=str(uuid.uuid4()),
                session_id=session_id,
                run_id=run_id,
                approval_id=approval_id,
                tool_name=str(scope.get("tool") or "")[:64],
                source=str(scope.get("source") or "builtin")[:32],
                host=scope.get("host"),
                resource=scope.get("resource"),
                scope=dict(scope),
                label=str(scope.get("label") or scope.get("tool") or "授权")[:200],
                created_by=created_by,
                expires_at=_now() + timedelta(minutes=minutes),
                use_count=0,
            )
            session.add(lease)
            session.commit()
            return lease

    def get_lease(self, lease_id: str) -> CapabilityLeaseRecord | None:
        with self._sf() as session:
            return session.get(CapabilityLeaseRecord, lease_id)

    def get_lease_by_approval(self, approval_id: str) -> CapabilityLeaseRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(CapabilityLeaseRecord)
                .where(CapabilityLeaseRecord.approval_id == approval_id)
                .order_by(CapabilityLeaseRecord.created_at.desc())
            )

    def list_leases(
        self, session_id: str, *, active_only: bool = True
    ) -> list[CapabilityLeaseRecord]:
        with self._sf() as session:
            query = select(CapabilityLeaseRecord).where(
                CapabilityLeaseRecord.session_id == session_id
            )
            if active_only:
                query = query.where(
                    CapabilityLeaseRecord.revoked_at.is_(None),
                    CapabilityLeaseRecord.expires_at > _now(),
                )
            return list(
                session.scalars(
                    query.order_by(CapabilityLeaseRecord.created_at.desc())
                )
            )

    def find_active_lease(
        self, session_id: str, scope: dict[str, Any]
    ) -> CapabilityLeaseRecord | None:
        for lease in self.list_leases(session_id, active_only=True):
            lease_scope = lease.scope if isinstance(lease.scope, dict) else {}
            if lease_matches(scope, lease_scope):
                return lease
        return None

    def touch_lease(self, lease_id: str) -> None:
        with self._sf() as session:
            session.execute(
                update(CapabilityLeaseRecord)
                .where(CapabilityLeaseRecord.id == lease_id)
                .values(
                    last_used_at=_now(),
                    use_count=CapabilityLeaseRecord.use_count + 1,
                )
            )
            session.commit()

    def revoke_lease(
        self, session_id: str, lease_id: str, *, revoked_by: str
    ) -> CapabilityLeaseRecord | None:
        with self._sf() as session:
            lease = session.get(CapabilityLeaseRecord, lease_id)
            if lease is None or lease.session_id != session_id:
                return None
            if lease.revoked_at is None:
                lease.revoked_at = _now()
                lease.revoked_by = revoked_by
                if lease.run_id:
                    self._append_event(
                        session,
                        lease.run_id,
                        "lease_revoked",
                        {
                            "lease_id": lease.id,
                            "label": lease.label,
                            "revoked_by": revoked_by,
                        },
                    )
                session.commit()
            return lease

    def expire_approval(self, approval_id: str) -> None:
        with self._sf() as session:
            session.execute(
                update(ApprovalRecord)
                .where(ApprovalRecord.id == approval_id, ApprovalRecord.status == "pending")
                .values(status="expired")
            )
            session.commit()

    def is_approval_expired(self, approval_id: str) -> bool:
        with self._sf() as session:
            record = session.get(ApprovalRecord, approval_id)
            if record is None:
                return True
            return record.expires_at <= _now()

    def take_resumable_approval(self, run_id: str) -> ApprovalRecord | None:
        """取出并标记"已决策待恢复"的审批（approved/rejected 且未消费）。"""
        with self._sf() as session:
            record = session.scalar(
                select(ApprovalRecord)
                .where(
                    ApprovalRecord.run_id == run_id,
                    ApprovalRecord.status.in_(("approved", "rejected")),
                    ApprovalRecord.consumed_at.is_(None),
                )
                .order_by(ApprovalRecord.created_at)
            )
            if record is None:
                return None
            record.consumed_at = _now()
            session.commit()
            return _hydrate_approval(session, record)

    def claim_approval_for_execution(self, approval_id: str) -> bool:
        """原子地把 approved 置为 executing；防止重复执行同一操作。"""
        with self._sf() as session:
            result = session.execute(
                update(ApprovalRecord)
                .where(ApprovalRecord.id == approval_id, ApprovalRecord.status == "approved")
                .values(status="executing")
            )
            session.commit()
            return result.rowcount == 1

    def fail_approval(self, approval_id: str, reason: str) -> None:
        """审批在恢复执行前被策略重新判定拒绝时调用。"""

        with self._sf() as session:
            record = session.get(ApprovalRecord, approval_id)
            if record is None:
                return
            record.status = "failed"
            record.result_content = redact_text(reason)[:4000]
            record.decided_by = "policy"
            record.decided_at = _now()
            if isinstance(record.arguments, dict):
                record.arguments = redact_payload(record.arguments)
            session.commit()

    def finish_approval_execution(
        self, approval_id: str, *, ok: bool, result_content: str
    ) -> None:
        with self._sf() as session:
            record = session.get(ApprovalRecord, approval_id)
            if record is None:
                return
            record.status = "executed" if ok else "failed"
            record.result_content = result_content[:4000]
            record.executed_at = _now()
            if isinstance(record.arguments, dict):
                record.arguments = redact_payload(record.arguments)
            session.commit()


    # ---------- events ----------

    def append_event(self, run_id: str, kind: str, payload: dict[str, Any]) -> int:
        payload = _redact_event_payload(kind, payload)
        with self._sf() as session:
            seq = self._append_event(session, run_id, kind, payload)
            session.commit()
            return seq

    def append_event_deduped(self, run_id: str, kind: str, payload: dict[str, Any]) -> int:
        """同 (run_id, kind, 调用 id) 只写一次；用于 LangGraph 节点重放时去重。"""
        payload = _redact_event_payload(kind, payload)
        call_id = payload.get("id") if isinstance(payload, dict) else None
        with self._sf() as session:
            if call_id is not None:
                exists = session.scalar(
                    select(func.count())
                    .select_from(RunEventRecord)
                    .where(
                        RunEventRecord.run_id == run_id,
                        RunEventRecord.kind == kind,
                        func.json_extract(RunEventRecord.payload, "$.id") == str(call_id),
                    )
                )
                if exists:
                    return 0
            seq = self._append_event(session, run_id, kind, payload)
            session.commit()
            return seq


    def recent_command_history(
        self,
        host: str | None,
        *,
        limit: int = 6,
        workspace_id: str | None = None,
    ) -> list[dict[str, Any]]:
        """返回同一主机最近的命令（由旧到新），用于 AI 风险审查上下文。

        只读运行事件中的 tool_call；命令与主机都先按不可信数据处理，
        调用方还会再次脱敏。历史不代表已批准或安全。传入 workspace_id
        时只回看同一工作区的会话，避免跨项目泄露命令。
        """
        bounded = max(1, min(int(limit or 6), 20))
        with self._sf() as session:
            statement = (
                select(RunEventRecord)
                .join(RunRecord, RunEventRecord.run_id == RunRecord.id)
                .join(
                    SessionRecord,
                    RunRecord.session_id == SessionRecord.id,
                )
                .where(RunEventRecord.kind == "tool_call")
            )
            if workspace_id:
                statement = statement.where(
                    SessionRecord.workspace_id == workspace_id
                )
            rows = list(
                session.scalars(
                    statement.order_by(RunEventRecord.id.desc()).limit(800)
                )
            )
        items: list[dict[str, Any]] = []
        for row in rows:
            payload = row.payload if isinstance(row.payload, dict) else {}
            raw_arguments = payload.get("arguments")
            if isinstance(raw_arguments, str):
                try:
                    raw_arguments = json.loads(raw_arguments)
                except (TypeError, ValueError):
                    raw_arguments = None
            if not isinstance(raw_arguments, dict):
                continue
            argument_host = str(raw_arguments.get("host") or "") or None
            if host and argument_host != host:
                continue
            command = None
            for key in ("command", "cmd", "script"):
                value = raw_arguments.get(key)
                if isinstance(value, str) and value.strip():
                    command = value
                    break
            if not command:
                continue
            items.append(
                {
                    "tool": str(payload.get("name") or ""),
                    "host": argument_host,
                    "command": redact_text(command)[:500],
                    "at": (
                        row.created_at.isoformat() if row.created_at else None
                    ),
                }
            )
            if len(items) >= bounded:
                break
        items.reverse()
        return items

    def latest_event_at(self, run_id: str) -> datetime | None:
        with self._sf() as session:
            return session.scalar(
                select(func.max(RunEventRecord.created_at)).where(
                    RunEventRecord.run_id == run_id
                )
            )

    def list_events(self, run_id: str, after_seq: int = 0) -> list[RunEventRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(RunEventRecord)
                    .where(RunEventRecord.run_id == run_id, RunEventRecord.seq > after_seq)
                    .order_by(RunEventRecord.seq)
                )
            )
