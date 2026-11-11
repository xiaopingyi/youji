"""测试用的内存版 Repository（与 SqlRepository 同构，供注入使用）。"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any

from core.db import EMBEDDING_DIM
from core.leases import lease_matches
from core.redaction import redact_payload


_EVENT_REDACTION_EXEMPT = {
    "client_tool_required",
    "assistant_delta",
    "assistant_thinking",
}


def _now() -> datetime:
    return datetime.now(timezone.utc)


_SESSION_UNSET = object()

def _cosine(left: list[float], right: list[float]) -> float:
    dot = sum(a * b for a, b in zip(left, right))
    norm_left = sum(a * a for a in left) ** 0.5
    norm_right = sum(b * b for b in right) ** 0.5
    if not norm_left or not norm_right:
        return 0.0
    return dot / (norm_left * norm_right)


class FakeRepo:
    def __init__(self) -> None:
        self.dialect = "sqlite"
        self.sessions: dict[str, SimpleNamespace] = {}
        self.task_states: dict[str, SimpleNamespace] = {}
        self.messages: dict[str, list[SimpleNamespace]] = {}
        self.runs: dict[str, SimpleNamespace] = {}
        self.events: dict[str, list[SimpleNamespace]] = {}
        self.run_injections: list[SimpleNamespace] = []
        self.approvals: dict[str, SimpleNamespace] = {}
        self.leases: dict[str, SimpleNamespace] = {}
        self.client_tool_calls: dict[tuple[str, str], SimpleNamespace] = {}
        self.attachments: dict[str, SimpleNamespace] = {}
        self.documents: dict[str, SimpleNamespace] = {}
        self.chunks: dict[str, list[tuple[int, str, list[float]]]] = {}
        self.library_items: dict[str, SimpleNamespace] = {}
        self.library_versions: dict[str, list[SimpleNamespace]] = {}
        self.agents: dict[str, SimpleNamespace] = {}
        self.agent_versions: dict[str, list[SimpleNamespace]] = {}
        self.usage_records: list[SimpleNamespace] = []
        self.audit_logs: list[SimpleNamespace] = []
        self.eval_runs: dict[str, SimpleNamespace] = {}
        self.eval_results: dict[str, list[SimpleNamespace]] = {}
        self.model_providers: dict[str, SimpleNamespace] = {}
        self.provider_models: dict[str, SimpleNamespace] = {}
        self.server_targets: dict[str, SimpleNamespace] = {}
        self.access_nodes: dict[str, SimpleNamespace] = {}
        self.connection_links: dict[str, SimpleNamespace] = {}
        self.interaction_profiles: dict[str, SimpleNamespace] = {}
        self.otp_credentials: dict[str, SimpleNamespace] = {}
        self.mcp_servers: dict[str, SimpleNamespace] = {}
        self.custom_tools: dict[str, SimpleNamespace] = {}
        self.app_settings: SimpleNamespace | None = None
        self.app_state: dict[str, Any] = {}
        self.upload_jobs: dict[str, SimpleNamespace] = {}
        self.secrets: dict[str, str] = {}
        self.tool_policies: dict[str, SimpleNamespace] = {}
        self.runtime_overrides: dict[str, Any] = {}
        self.session_events: list[SimpleNamespace] = []
        self.message_feedback: dict[int, SimpleNamespace] = {}
        self.context_refs: dict[str, SimpleNamespace] = {}
        self.notification_channels: dict[str, SimpleNamespace] = {}
        self.scheduled_tasks: dict[str, SimpleNamespace] = {}
        self.workspaces: dict[str, SimpleNamespace] = {}
        self.command_policy: dict[str, Any] = {
            "revision": 0,
            "enforcement": "enforce",
            "strict": False,
            "enabled": True,
            "rules": [],
        }
        self._msg_id = 0
        self._session_event_id = 0

    # ---------- sessions ----------

    def create_session(
        self,
        title: str | None = None,
        *,
        model_provider_id: str | None = None,
        model_entry_id: str | None = None,
        permission_mode: str = "auto",
        plan_approval: bool = False,
        goal_mode: bool = False,
        goal_max_rounds: int = 10,
        project_alias: str | None = None,
        project_aliases: list[str] | None = None,
        workspace_id: str | None = None,
        share_memory: bool = True,
    ) -> SimpleNamespace:
        sid = str(uuid.uuid4())
        record = SimpleNamespace(
            id=sid,
            title=title or "新的运维会话",
            model_provider_id=model_provider_id,
            model_entry_id=model_entry_id,
            workspace_id=workspace_id,
            project_alias=project_alias,
            project_aliases=list(project_aliases or ([project_alias] if project_alias else [])),
            permission_mode=permission_mode,
            plan_approval=plan_approval,
            goal_mode=goal_mode,
            goal_max_rounds=goal_max_rounds,
            share_memory=share_memory,
            pinned=False,
            unread=False,
            last_run_status=None,
            last_run_at=None,
            created_at=_now(),
        )
        self.sessions[sid] = record
        self.messages[sid] = []
        return record

    def auto_title_session(self, session_id, title):
        record = self.sessions.get(session_id)
        if record is None:
            return False
        if (getattr(record, "title", "") or "").strip() not in (
            "",
            "新的运维会话",
            "未命名会话",
            "新会话",
        ):
            return False
        cleaned = str(title or "").strip()
        if not cleaned:
            return False
        record.title = cleaned
        return True

    def update_session(
        self,
        session_id: str,
        *,
        title: Any = _SESSION_UNSET,
        model_provider_id: Any = _SESSION_UNSET,
        model_entry_id: Any = _SESSION_UNSET,
        permission_mode: Any = _SESSION_UNSET,
        plan_approval: Any = _SESSION_UNSET,
        goal_mode: Any = _SESSION_UNSET,
        goal_max_rounds: Any = _SESSION_UNSET,
        project_alias: Any = _SESSION_UNSET,
        project_aliases: Any = _SESSION_UNSET,
        workspace_id: Any = _SESSION_UNSET,
        pinned: Any = _SESSION_UNSET,
        share_memory: Any = _SESSION_UNSET,
    ) -> SimpleNamespace | None:
        record = self.sessions.get(session_id)
        if record is None:
            return None
        if title is not _SESSION_UNSET:
            record.title = str(title)
        if model_provider_id is not _SESSION_UNSET:
            record.model_provider_id = model_provider_id or None
        if model_entry_id is not _SESSION_UNSET:
            record.model_entry_id = model_entry_id or None
        if permission_mode is not _SESSION_UNSET:
            record.permission_mode = permission_mode
        if plan_approval is not _SESSION_UNSET:
            record.plan_approval = bool(plan_approval)
        if goal_mode is not _SESSION_UNSET:
            record.goal_mode = bool(goal_mode)
        if goal_max_rounds is not _SESSION_UNSET:
            record.goal_max_rounds = max(1, min(int(goal_max_rounds or 10), 100))
        if project_aliases is not _SESSION_UNSET:
            record.project_aliases = [str(item) for item in (project_aliases or [])]
            record.project_alias = record.project_aliases[0] if record.project_aliases else None
        elif project_alias is not _SESSION_UNSET:
            record.project_alias = project_alias or None
            record.project_aliases = [project_alias] if project_alias else []
        if workspace_id is not _SESSION_UNSET:
            record.workspace_id = workspace_id or None
        if pinned is not _SESSION_UNSET:
            record.pinned = bool(pinned)
        if share_memory is not _SESSION_UNSET:
            record.share_memory = bool(share_memory)
        return record

    def mark_session_read(self, session_id: str) -> SimpleNamespace | None:
        record = self.sessions.get(session_id)
        if record is not None:
            record.unread = False
        return record

    def _mark_session_run(
        self,
        session_id: str,
        status: str,
        *,
        unread: bool = False,
        keep_active: bool = False,
    ) -> None:
        record = self.sessions.get(session_id)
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

    def list_sessions(self, workspace_id=None):
        items = list(self.sessions.values())
        if workspace_id is not None:
            items = [
                item for item in items if item.workspace_id == workspace_id
            ]
        return sorted(
            items,
            key=lambda s: (bool(s.pinned), s.last_run_at or s.created_at),
            reverse=True,
        )

    def get_task_state(self, session_id: str) -> SimpleNamespace | None:
        return self.task_states.get(session_id)

    def save_task_state(
        self,
        session_id: str,
        *,
        expected_version: int | None = None,
        **fields: Any,
    ) -> SimpleNamespace | None:
        record = self.task_states.get(session_id)
        if record is None:
            record = SimpleNamespace(
                session_id=session_id,
                version=0,
                status="idle",
                goal=None,
                constraints=[],
                decisions=[],
                plan=[],
                plan_approved=False,
                goal_status="idle",
                goal_rounds=0,
                goal_max_rounds=10,
                open_questions=[],
                artifacts=[],
                summary=None,
                summary_covers_event_id=0,
                last_event_id=0,
                last_run_id=None,
                parent_session_id=None,
                forked_from_event_id=None,
            )
            self.task_states[session_id] = record
        if expected_version is not None and record.version != expected_version:
            return None
        for key, value in fields.items():
            setattr(record, key, value)
        record.version += 1
        return record

    def get_session(self, session_id: str) -> SimpleNamespace | None:
        return self.sessions.get(session_id)

    def delete_session(self, session_id: str) -> bool:
        self.messages.pop(session_id, None)
        self.session_events = [
            event for event in self.session_events if event.session_id != session_id
        ]
        for ref_id, record in list(self.context_refs.items()):
            if record.session_id == session_id:
                self.context_refs.pop(ref_id, None)
        for run_id in [r.id for r in self.runs.values() if r.session_id == session_id]:
            self.runs.pop(run_id, None)
            self.events.pop(run_id, None)
        for approval_id in [
            a.id for a in self.approvals.values() if a.session_id == session_id
        ]:
            self.approvals.pop(approval_id, None)
        return self.sessions.pop(session_id, None) is not None

    # ---------- messages ----------

    def add_message(
        self,
        session_id: str,
        role: str,
        content: str,
        attachment_ids: list[str] | None = None,
        *,
        run_id: str | None = None,
    ) -> SimpleNamespace:
        self._msg_id += 1
        record = SimpleNamespace(
            id=self._msg_id,
            session_id=session_id,
            role=role,
            content=content,
            attachment_ids=list(attachment_ids or []),
            created_at=_now(),
        )
        self.messages[session_id].append(record)
        self.append_session_event(
            session_id,
            kind="message",
            role=role,
            content=content,
            run_id=run_id,
            payload={"message_id": record.id},
        )
        return record

    def list_messages(self, session_id: str) -> list[SimpleNamespace]:
        return list(self.messages.get(session_id, []))

    def list_messages_before(
        self, session_id: str, message_id: int | None
    ) -> list[SimpleNamespace]:
        return [
            m
            for m in self.messages.get(session_id, [])
            if message_id is None or m.id < message_id
        ]

    def get_message(self, session_id: str, message_id: int):
        return next(
            (
                message
                for message in self.messages.get(session_id, [])
                if message.id == message_id
            ),
            None,
        )

    def assistant_message_run_ids(self, session_id: str) -> dict[int, str]:
        result: dict[int, str] = {}
        for event in self.session_events:
            if (
                event.session_id != session_id
                or event.kind != "message"
                or event.role != "assistant"
                or not event.run_id
            ):
                continue
            raw_id = (event.payload or {}).get("message_id")
            try:
                result[int(raw_id)] = str(event.run_id)
            except (TypeError, ValueError):
                continue
        return result

    def list_message_feedback(self, session_id: str):
        return [
            record
            for record in self.message_feedback.values()
            if record.session_id == session_id
        ]

    def upsert_message_feedback(
        self,
        *,
        session_id: str,
        message_id: int,
        run_id: str | None,
        rating: str,
        reasons: list[str],
        comment: str | None,
    ):
        record = self.message_feedback.get(message_id)
        if record is None:
            record = SimpleNamespace(
                id=len(self.message_feedback) + 1,
                session_id=session_id,
                message_id=message_id,
                run_id=run_id,
                rating=rating,
                reasons=list(reasons),
                comment=comment,
                created_at=_now(),
                updated_at=_now(),
            )
            self.message_feedback[message_id] = record
        else:
            record.run_id = run_id
            record.rating = rating
            record.reasons = list(reasons)
            record.comment = comment
            record.updated_at = _now()
        return record

    def delete_message_feedback(self, session_id: str, message_id: int) -> bool:
        record = self.message_feedback.get(message_id)
        if record is None or record.session_id != session_id:
            return False
        self.message_feedback.pop(message_id, None)
        return True

    # ---------- session events ----------

    def append_session_event(
        self,
        session_id: str,
        *,
        kind: str,
        role: str,
        content: str = "",
        run_id: str | None = None,
        call_id: str | None = None,
        tool_name: str | None = None,
        payload: dict[str, Any] | None = None,
    ) -> SimpleNamespace:
        if call_id is not None and run_id is not None:
            existing = next(
                (
                    event
                    for event in self.session_events
                    if event.run_id == run_id
                    and event.kind == kind
                    and event.call_id == call_id
                ),
                None,
            )
            if existing is not None:
                return existing
        self._session_event_id += 1
        record = SimpleNamespace(
            id=self._session_event_id,
            session_id=session_id,
            run_id=run_id,
            kind=kind,
            role=role,
            content=content,
            call_id=call_id,
            tool_name=tool_name,
            payload=dict(payload or {}),
            created_at=_now(),
        )
        self.session_events.append(record)
        return record

    def list_session_events(
        self,
        session_id: str,
        *,
        before_run_id: str | None = None,
        after_id: int | None = None,
        limit: int | None = None,
    ) -> list[SimpleNamespace]:
        records = [
            event
            for event in self.session_events
            if event.session_id == session_id
            and (before_run_id is None or event.run_id != before_run_id)
            and (after_id is None or event.id > after_id)
        ]
        records.sort(key=lambda event: event.id)
        if limit is not None:
            records = records[-limit:]
        return records

    def latest_compaction_event(self, session_id: str) -> SimpleNamespace | None:
        records = [
            event
            for event in self.session_events
            if event.session_id == session_id and event.kind == "compaction"
        ]
        return records[-1] if records else None

    def search_session_events(
        self,
        session_id: str,
        query: str,
        *,
        limit: int = 5,
        exclude_run_id: str | None = None,
    ) -> list[dict[str, Any]]:
        terms = [term for term in query.lower().split() if len(term) >= 2]
        if not terms:
            return []
        matches = []
        for event in self.list_session_events(session_id):
            if event.kind == "compaction":
                continue
            if exclude_run_id is not None and event.run_id == exclude_run_id:
                continue
            lowered = (event.content or "").lower()
            score = sum(lowered.count(term) for term in terms)
            if score:
                matches.append((score, event))
        matches.sort(key=lambda item: (-item[0], -item[1].id))
        return [
            {
                "event_id": event.id,
                "run_id": event.run_id,
                "kind": event.kind,
                "role": event.role,
                "tool_name": event.tool_name,
                "ref": (event.payload or {}).get("ref"),
                "score": score,
                "snippet": " ".join((event.content or "").split())[:240],
                "created_at": event.created_at.isoformat(),
            }
            for score, event in matches[:limit]
        ]

    # ---------- context refs ----------

    def create_context_ref(
        self,
        *,
        ref_id: str,
        session_id: str,
        run_id: str | None,
        kind: str,
        label: str | None,
        preview: str,
        size_bytes: int,
        stored_bytes: int,
        storage_path: str,
        expires_at: datetime | None,
    ) -> SimpleNamespace:
        record = self.context_refs.get(ref_id)
        if record is None:
            record = SimpleNamespace(
                id=ref_id, session_id=session_id, created_at=_now()
            )
            self.context_refs[ref_id] = record
        record.run_id = run_id
        record.kind = kind
        record.label = label
        record.preview = preview
        record.size_bytes = size_bytes
        record.stored_bytes = stored_bytes
        record.storage_path = storage_path
        record.expires_at = expires_at
        return record

    def get_context_ref(self, ref_id: str) -> SimpleNamespace | None:
        return self.context_refs.get(ref_id)

    def list_session_context_refs(self, session_id: str) -> list[SimpleNamespace]:
        return [item for item in self.context_refs.values() if item.session_id == session_id]

    def list_expired_context_refs(
        self, *, now: datetime | None = None, limit: int = 500
    ) -> list[SimpleNamespace]:
        threshold = now or _now()
        expired = [
            item
            for item in self.context_refs.values()
            if item.expires_at is not None and item.expires_at <= threshold
        ]
        expired.sort(key=lambda item: item.expires_at)
        return expired[:limit]

    def context_ref_total_bytes(self) -> int:
        return sum(int(item.size_bytes or 0) for item in self.context_refs.values())

    def list_oldest_context_refs(self, *, limit: int = 200) -> list[SimpleNamespace]:
        records = sorted(
            self.context_refs.values(), key=lambda item: item.created_at
        )
        return records[:limit]

    def delete_context_ref(self, ref_id: str) -> bool:
        return self.context_refs.pop(ref_id, None) is not None

    def redact_expired_tool_results(
        self, *, cutoff: datetime, limit: int = 500
    ) -> int:
        redacted = 0
        for event in self.session_events:
            if event.kind != "tool_result" or event.created_at > cutoff:
                continue
            if (event.payload or {}).get("retention_expired"):
                continue
            event.payload = {
                **(event.payload or {}),
                "retention_expired": True,
                "ref": None,
            }
            event.content = "[工具结果原文已超过保留期并被清理]"
            redacted += 1
            if redacted >= limit:
                break
        return redacted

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
    ) -> SimpleNamespace:
        rid = str(uuid.uuid4())
        message = None
        if record_user_message:
            self._msg_id += 1
            message = SimpleNamespace(
                id=self._msg_id,
                session_id=session_id,
                role="user",
                content=question,
                attachment_ids=list(attachment_ids or []),
                created_at=_now(),
            )
            self.messages[session_id].append(message)
        run = SimpleNamespace(
            id=rid,
            session_id=session_id,
            question_message_id=message.id if message is not None else None,
            attachment_ids=list(attachment_ids or []),
            agent_version_id=agent_version_id,
            parent_run_id=parent_run_id,
            scheduled_task_id=scheduled_task_id,
            status="queued",
            cancel_requested=False,
            auto_continue=auto_continue,
            read_only=read_only,
            question=question,
            answer=None,
            error=None,
            created_at=_now(),
            started_at=None,
            finished_at=None,
        )
        self.runs[rid] = run
        self.events[rid] = []
        if record_user_message:
            self.append_session_event(
                session_id,
                kind="message",
                role="user",
                content=question,
                run_id=rid,
                payload={"message_id": message.id},
            )
        self._append(rid, "status", {"status": "queued"})
        self._mark_session_run(session_id, "queued", keep_active=True)
        return run

    def get_run(self, run_id: str) -> SimpleNamespace | None:
        return self.runs.get(run_id)

    def list_runs(self, session_id: str) -> list[SimpleNamespace]:
        return [r for r in self.runs.values() if r.session_id == session_id]

    def list_child_runs(self, parent_run_id: str) -> list[SimpleNamespace]:
        return [
            run
            for run in self.runs.values()
            if getattr(run, "parent_run_id", None) == parent_run_id
        ]

    def list_active_runs(self) -> list[SimpleNamespace]:
        return [
            run
            for run in self.runs.values()
            if run.status in ("running", "waiting_approval", "waiting_client_tool")
        ]

    def move_queued_run(
        self, run_id: str, direction: str
    ) -> list[SimpleNamespace] | None:
        if direction not in ("up", "down"):
            return None
        run = self.runs.get(run_id)
        if run is None or run.status != "queued":
            return None
        queued = sorted(
            (
                item
                for item in self.runs.values()
                if item.session_id == run.session_id and item.status == "queued"
            ),
            key=lambda item: (item.created_at, item.id),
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
        base = min((item.created_at for item in queued), default=_now())
        for offset, item in enumerate(queued):
            item.created_at = base + timedelta(milliseconds=offset)
        self._append(run_id, "queue_moved", {"direction": direction})
        return queued

    def claim_next_run(self) -> SimpleNamespace | None:
        queued = [r for r in self.runs.values() if r.status == "queued"]
        if not queued:
            return None
        run = sorted(queued, key=lambda r: r.created_at)[0]
        run.status = "running"
        run.started_at = _now()
        self._append(run.id, "status", {"status": "running"})
        self._mark_session_run(run.session_id, "running")
        return run

    def finish_run(
        self,
        run_id: str,
        *,
        status: str,
        answer: str | None = None,
        error: str | None = None,
    ) -> None:
        run = self.runs.get(run_id)
        if run is None:
            return
        run.status = status
        run.answer = answer
        run.error = error
        run.finished_at = _now()
        self._append(run_id, "status", {"status": status})
        self._mark_session_run(
            run.session_id, status, unread=status in ("succeeded", "failed", "cancelled")
        )

    def request_cancel(self, run_id: str) -> str | None:
        run = self.runs.get(run_id)
        if run is None:
            return None
        if run.status == "queued":
            self.finish_run(run_id, status="cancelled")
        elif run.status == "waiting_approval":
            for approval in self.approvals.values():
                if approval.run_id == run_id and approval.status == "pending":
                    approval.status = "rejected"
                    approval.decided_by = "system:run-cancelled"
                    approval.decided_at = _now()
                    self._append(
                        run_id,
                        "approval_decided",
                        {
                            "approval_id": approval.id,
                            "decision": "rejected",
                            "decided_by": "system:run-cancelled",
                        },
                    )
            self.finish_run(run_id, status="cancelled")
        elif run.status == "running":
            run.cancel_requested = True
        return run.status

    def is_cancel_requested(self, run_id: str) -> bool:
        run = self.runs.get(run_id)
        return bool(run and run.cancel_requested)

    def update_run_status(self, run_id: str, status: str) -> None:
        run = self.runs.get(run_id)
        if run is None:
            return
        run.status = status
        self._append(run_id, "status", {"status": status})
        self._mark_session_run(
            run.session_id, status, unread=status in ("succeeded", "failed", "cancelled")
        )

    def stop_session(self, session_id: str) -> dict[str, Any]:
        stopped: list[str] = []
        running = False
        for run in list(self.runs.values()):
            if run.session_id != session_id:
                continue
            if run.status == "queued":
                self.finish_run(run.id, status="cancelled")
                stopped.append(run.id)
            elif run.status in ("waiting_approval", "waiting_client_tool"):
                self.finish_run(run.id, status="cancelled")
                stopped.append(run.id)
            elif run.status == "running":
                run.cancel_requested = True
                running = True
                stopped.append(run.id)
        record = self.sessions.get(session_id)
        if record is not None and stopped and not running:
            record.last_run_status = "cancelled"
            record.last_run_at = _now()
            record.unread = False
        return {"stopped_run_ids": stopped, "running": running}

    def interject_run(
        self, queued_run_id: str, active_run_id: str, content: str
    ) -> tuple[SimpleNamespace, SimpleNamespace] | None:
        queued = self.runs.get(queued_run_id)
        active = self.runs.get(active_run_id)
        if (
            queued is None
            or active is None
            or queued.status != "queued"
            or active.status
            not in ("running", "waiting_approval", "waiting_client_tool")
        ):
            return None
        queued.status = "interjected"
        queued.finished_at = _now()
        self._append(queued.id, "status", {"status": "interjected"})
        self._append(queued.id, "interjected", {"into_run_id": active.id})
        self._append(
            active.id,
            "injection_queued",
            {"source_run_id": queued.id, "preview": content[:200]},
        )
        self.run_injections.append(
            SimpleNamespace(
                id=str(uuid.uuid4()),
                run_id=active.id,
                session_id=active.session_id,
                source_run_id=queued.id,
                content=content,
                status="pending",
                created_at=_now(),
                delivered_at=None,
            )
        )
        return queued, active

    def claim_run_injections(self, run_id: str) -> list[SimpleNamespace]:
        records = [
            injection
            for injection in self.run_injections
            if injection.run_id == run_id and injection.status == "pending"
        ]
        for record in records:
            record.status = "delivered"
            record.delivered_at = _now()
        return records

    def update_queued_question(
        self, run_id: str, content: str
    ) -> SimpleNamespace | None:
        run = self.runs.get(run_id)
        if run is None or run.status != "queued":
            return None
        run.question = content
        if run.question_message_id:
            message = next(
                (
                    item
                    for item in self.messages.get(run.session_id, [])
                    if item.id == run.question_message_id
                ),
                None,
            )
            if message is not None:
                message.content = content
        for event in self.session_events:
            if (
                event.run_id == run_id
                and event.kind == "message"
                and event.role == "user"
            ):
                event.content = content
        self._append(run_id, "question_edited", {"content": content[:500]})
        return run

    def delete_queued_run(self, run_id: str) -> bool:
        run = self.runs.get(run_id)
        if run is None or run.status != "queued":
            return False
        self.session_events = [
            event for event in self.session_events if event.run_id != run_id
        ]
        self.messages[run.session_id] = [
            message
            for message in self.messages.get(run.session_id, [])
            if message.id != run.question_message_id
        ]
        self.runs.pop(run_id, None)
        self.events.pop(run_id, None)
        remaining = [
            item
            for item in self.runs.values()
            if item.session_id == run.session_id
        ]
        record = self.sessions.get(run.session_id)
        if record is not None:
            latest = max(remaining, key=lambda item: item.created_at, default=None)
            record.last_run_status = latest.status if latest else None
            record.last_run_at = (
                (latest.finished_at or latest.created_at) if latest else None
            )
        return True

    def requeue_pending_injections(self, run_id: str) -> list[str]:
        pending = [
            injection
            for injection in self.run_injections
            if injection.run_id == run_id and injection.status == "pending"
        ]
        requeued: list[str] = []
        for injection in pending:
            source = self.runs.get(injection.source_run_id or "")
            if source is not None and source.status == "interjected":
                source.status = "queued"
                source.finished_at = None
                self._append(source.id, "status", {"status": "queued"})
                self._mark_session_run(source.session_id, "queued")
                requeued.append(source.id)
            self.run_injections.remove(injection)
        return requeued

    def replace_last_turn(
        self, session_id: str, message_id: int, content: str
    ) -> SimpleNamespace:
        messages = sorted(self.messages.get(session_id, []), key=lambda m: m.id)
        users = [message for message in messages if message.role == "user"]
        if not users or users[-1].id != message_id:
            raise ValueError("只能编辑最后一条用户消息")
        runs = [run for run in self.runs.values() if run.session_id == session_id]
        if any(
            run.status in ("queued", "running", "waiting_approval", "waiting_client_tool")
            for run in runs
        ):
            raise ValueError("会话还有运行中的任务，请先停止会话")
        target_run = next(
            (run for run in runs if run.question_message_id == message_id), None
        )
        if target_run is None:
            raise ValueError("这条消息没有可替换的运行记录")
        target_message = next(m for m in messages if m.id == message_id)
        run_ids = {
            run.id
            for run in runs
            if run.id == target_run.id or run.created_at >= target_run.created_at
        }
        boundary_event_id = next(
            (
                event.id
                for event in self.session_events
                if event.kind == "message"
                and event.role == "user"
                and event.session_id == session_id
                and (event.payload or {}).get("message_id") == message_id
            ),
            None,
        )
        if boundary_event_id is not None:
            run_ids.update(
                event.run_id
                for event in self.session_events
                if event.session_id == session_id
                and event.run_id
                and event.id >= boundary_event_id
            )
        self.session_events = [
            event
            for event in self.session_events
            if event.run_id not in run_ids
            and not (
                event.kind == "message"
                and (event.payload or {}).get("message_id") == message_id
            )
        ]
        self.run_injections = [
            injection
            for injection in self.run_injections
            if injection.run_id not in run_ids
            and injection.source_run_id not in run_ids
        ]
        for run_id in run_ids:
            self.runs.pop(run_id, None)
            self.events.pop(run_id, None)
        self.messages[session_id] = [
            message for message in messages if message.id < message_id
        ]
        return self.create_run(
            session_id,
            content,
            agent_version_id=target_run.agent_version_id,
            attachment_ids=list(target_message.attachment_ids or []),
        )

    # ---------- settings ----------

    def list_model_providers(self) -> list[SimpleNamespace]:
        return sorted(self.model_providers.values(), key=lambda item: item.created_at)

    def get_model_provider(self, provider_id: str) -> SimpleNamespace | None:
        return self.model_providers.get(provider_id)

    def get_default_model_provider(self) -> SimpleNamespace | None:
        return next(
            (item for item in self.model_providers.values() if item.is_default), None
        )

    def create_model_provider(self, **fields: Any) -> SimpleNamespace:
        if fields.get("is_default"):
            for item in self.model_providers.values():
                item.is_default = False
        provider_id = str(uuid.uuid4())
        values = {
            "protocol": "openai",
            "context_window": 128000,
            "max_output_tokens": 4096,
            "input_price_per_million": 0.0,
            "output_price_per_million": 0.0,
            "reasoning_effort": None,
            "embedding_base_url": None,
            "embedding_model": None,
            "is_default": False,
            "enabled": True,
            "created_at": _now(),
            "updated_at": _now(),
        }
        values.update(fields)
        record = SimpleNamespace(id=provider_id, **values)
        self.model_providers[provider_id] = record
        return record

    def update_model_provider(
        self, provider_id: str, **fields: Any
    ) -> SimpleNamespace | None:
        record = self.model_providers.get(provider_id)
        if record is None:
            return None
        if fields.get("is_default"):
            for item in self.model_providers.values():
                item.is_default = False
        for key, value in fields.items():
            setattr(record, key, value)
        record.updated_at = _now()
        return record

    def delete_model_provider(self, provider_id: str) -> bool:
        for entry_id, entry in list(self.provider_models.items()):
            if entry.provider_id == provider_id:
                del self.provider_models[entry_id]
        return self.model_providers.pop(provider_id, None) is not None

    def list_provider_models(self, provider_id: str) -> list[SimpleNamespace]:
        items = [
            item
            for item in self.provider_models.values()
            if item.provider_id == provider_id
        ]
        return sorted(items, key=lambda item: (not item.is_default, item.created_at))

    def list_all_provider_models(self) -> list[SimpleNamespace]:
        return sorted(self.provider_models.values(), key=lambda item: item.created_at)

    def get_provider_model(self, entry_id: str) -> SimpleNamespace | None:
        return self.provider_models.get(entry_id)

    def get_default_provider_model(
        self, provider_id: str
    ) -> SimpleNamespace | None:
        return next(
            (
                item
                for item in self.provider_models.values()
                if item.provider_id == provider_id and item.is_default
            ),
            None,
        )

    def find_provider_model(
        self, provider_id: str, model_id: str
    ) -> SimpleNamespace | None:
        return next(
            (
                item
                for item in self.provider_models.values()
                if item.provider_id == provider_id and item.model_id == model_id
            ),
            None,
        )

    def create_provider_model(self, **fields: Any) -> SimpleNamespace:
        entry_id = str(uuid.uuid4())
        values = {
            "display_name": None,
            "protocol": "openai",
            "context_window": 32768,
            "max_output_tokens": 4096,
            "context_budget_tokens": 0,
            "context_source": "default",
            "input_price_per_million": 0.0,
            "output_price_per_million": 0.0,
            "reasoning_mode": "none",
            "reasoning_effort": None,
            "reasoning_budget_tokens": 0,
            "extra_body_json": None,
            "supports_tools": None,
            "enabled": True,
            "is_default": False,
            "last_tested_at": None,
            "last_test_ok": None,
            "last_test_error": None,
            "created_at": _now(),
            "updated_at": _now(),
        }
        values.update(fields)
        record = SimpleNamespace(id=entry_id, **values)
        self.provider_models[entry_id] = record
        return record

    def update_provider_model(
        self, entry_id: str, **fields: Any
    ) -> SimpleNamespace | None:
        record = self.provider_models.get(entry_id)
        if record is None:
            return None
        for key, value in fields.items():
            setattr(record, key, value)
        record.updated_at = _now()
        return record

    def delete_provider_model(self, entry_id: str) -> bool:
        return self.provider_models.pop(entry_id, None) is not None

    def set_default_provider_model(
        self, provider_id: str, entry_id: str
    ) -> SimpleNamespace | None:
        record = self.provider_models.get(entry_id)
        if record is None or record.provider_id != provider_id:
            return None
        for item in self.provider_models.values():
            if item.provider_id == provider_id:
                item.is_default = False
        record.is_default = True
        record.updated_at = _now()
        return record

    def list_server_targets(self) -> list[SimpleNamespace]:
        return sorted(self.server_targets.values(), key=lambda item: item.created_at)

    def get_server_target(self, target_id: str) -> SimpleNamespace | None:
        return self.server_targets.get(target_id)

    def get_server_target_by_alias(self, alias: str) -> SimpleNamespace | None:
        return next(
            (item for item in self.server_targets.values() if item.alias == alias), None
        )

    def create_server_target(self, **fields: Any) -> SimpleNamespace:
        target_id = str(uuid.uuid4())
        values = {
            "name": fields.get("alias", ""),
            "description": None,
            "config_alias": None,
            "interaction_profile_id": None,
            "interaction_vars": {},
            "address": None,
            "ssh_user": None,
            "ssh_port": 22,
            "identity_file": None,
            "auth_method": "agent",
            "password_ciphertext": None,
            "otp_credential_id": None,
            "otp_mode": "interactive",
            "jump_target_id": None,
            "jump_only": False,
            "compat_mode": "native",
            "compat_menu_pattern": "OTP",
            "compat_menu_choice": "1",
            "compat_otp_pattern": "OTP",
            "compat_tssh_path": None,
            "compat_post_steps": "",
            "compat_user": None,
            "compat_password_ciphertext": None,
            "restartable_services": [],
            "enabled": True,
            "last_tested_at": None,
            "last_test_ok": None,
            "last_test_error": None,
            "created_at": _now(),
            "updated_at": _now(),
        }
        values.update(fields)
        record = SimpleNamespace(id=target_id, **values)
        self.server_targets[target_id] = record
        return record

    def update_server_target(
        self, target_id: str, **fields: Any
    ) -> SimpleNamespace | None:
        record = self.server_targets.get(target_id)
        if record is None:
            return None
        for key, value in fields.items():
            setattr(record, key, value)
        record.updated_at = _now()
        return record

    def delete_server_target(self, target_id: str) -> bool:
        return self.server_targets.pop(target_id, None) is not None

    def list_interaction_profiles(self) -> list[SimpleNamespace]:
        return sorted(
            self.interaction_profiles.values(), key=lambda item: item.created_at
        )

    def get_interaction_profile(self, profile_id: str) -> SimpleNamespace | None:
        return self.interaction_profiles.get(profile_id)

    def get_interaction_profile_by_name(self, name: str) -> SimpleNamespace | None:
        return next(
            (
                item
                for item in self.interaction_profiles.values()
                if item.name == name
            ),
            None,
        )

    def create_interaction_profile(self, **fields: Any) -> SimpleNamespace:
        profile_id = str(uuid.uuid4())
        values = {
            "description": None,
            "steps": "",
            "timeout_seconds": 12,
            "enabled": True,
            "created_at": _now(),
            "updated_at": _now(),
        }
        values.update(fields)
        record = SimpleNamespace(id=profile_id, **values)
        self.interaction_profiles[profile_id] = record
        return record

    def update_interaction_profile(
        self, profile_id: str, **fields: Any
    ) -> SimpleNamespace | None:
        record = self.interaction_profiles.get(profile_id)
        if record is None:
            return None
        for key, value in fields.items():
            setattr(record, key, value)
        record.updated_at = _now()
        return record

    def delete_interaction_profile(self, profile_id: str) -> bool:
        return self.interaction_profiles.pop(profile_id, None) is not None

    # ---------- access nodes / connection links ----------

    def list_access_nodes(self) -> list[SimpleNamespace]:
        return sorted(
            self.access_nodes.values(), key=lambda item: item.created_at
        )

    def get_access_node(self, node_id: str) -> SimpleNamespace | None:
        return self.access_nodes.get(node_id)

    def get_access_node_by_name(self, name: str) -> SimpleNamespace | None:
        return next(
            (item for item in self.access_nodes.values() if item.name == name),
            None,
        )

    def create_access_node(self, **fields: Any) -> SimpleNamespace:
        node_id = str(uuid.uuid4())
        values = {
            "kind": "jump",
            "description": None,
            "config_alias": None,
            "address": None,
            "ssh_user": None,
            "ssh_port": 22,
            "identity_file": None,
            "auth_method": "agent",
            "password_ciphertext": None,
            "otp_credential_id": None,
            "flow": {},
            "enabled": True,
        }
        values.update(fields)
        record = SimpleNamespace(
            id=node_id,
            created_at=_now(),
            updated_at=_now(),
            **values,
        )
        self.access_nodes[node_id] = record
        return record

    def update_access_node(
        self, node_id: str, **fields: Any
    ) -> SimpleNamespace | None:
        record = self.access_nodes.get(node_id)
        if record is None:
            return None
        for key, value in fields.items():
            setattr(record, key, value)
        record.updated_at = _now()
        return record

    def delete_access_node(self, node_id: str) -> bool:
        return self.access_nodes.pop(node_id, None) is not None

    def list_connection_links(self) -> list[SimpleNamespace]:
        return sorted(
            self.connection_links.values(), key=lambda item: item.created_at
        )

    def get_connection_link(self, link_id: str) -> SimpleNamespace | None:
        return self.connection_links.get(link_id)

    def get_connection_link_by_name(self, name: str) -> SimpleNamespace | None:
        return next(
            (item for item in self.connection_links.values() if item.name == name),
            None,
        )

    def create_connection_link(self, **fields: Any) -> SimpleNamespace:
        link_id = str(uuid.uuid4())
        values = {
            "description": None,
            "node_ids": [],
            "resource_strategy": "match",
            "resource_value": None,
            "resource_pattern": "退出",
            "expected_address": None,
            "account_prompt": "账户:",
            "password_prompt": "密码:",
            "is_default": False,
            "enabled": True,
        }
        values.update(fields)
        record = SimpleNamespace(
            id=link_id,
            created_at=_now(),
            updated_at=_now(),
            **values,
        )
        self.connection_links[link_id] = record
        return record

    def update_connection_link(
        self, link_id: str, **fields: Any
    ) -> SimpleNamespace | None:
        record = self.connection_links.get(link_id)
        if record is None:
            return None
        for key, value in fields.items():
            setattr(record, key, value)
        record.updated_at = _now()
        return record

    def delete_connection_link(self, link_id: str) -> bool:
        return self.connection_links.pop(link_id, None) is not None

    def clear_default_connection_links(
        self, target_id: str, *, except_id: str | None = None
    ) -> None:
        for link in self.connection_links.values():
            if link.target_id == target_id and link.id != except_id:
                link.is_default = False

    def delete_connection_links_for_target(self, target_id: str) -> None:
        for link_id in [
            link.id
            for link in self.connection_links.values()
            if link.target_id == target_id
        ]:
            self.connection_links.pop(link_id, None)

    # ---------- OTP credentials ----------

    def list_otp_credentials(self) -> list[SimpleNamespace]:
        return sorted(
            self.otp_credentials.values(), key=lambda item: item.created_at
        )

    def get_otp_credential(self, credential_id: str) -> SimpleNamespace | None:
        return self.otp_credentials.get(credential_id)

    def create_otp_credential(self, **fields: Any) -> SimpleNamespace:
        credential_id = str(uuid.uuid4())
        record = SimpleNamespace(
            id=credential_id,
            created_at=_now(),
            updated_at=_now(),
            **fields,
        )
        self.otp_credentials[credential_id] = record
        return record

    def update_otp_credential(
        self, credential_id: str, **fields: Any
    ) -> SimpleNamespace | None:
        record = self.otp_credentials.get(credential_id)
        if record is None:
            return None
        for key, value in fields.items():
            setattr(record, key, value)
        record.updated_at = _now()
        return record

    def delete_otp_credential(self, credential_id: str) -> bool:
        return self.otp_credentials.pop(credential_id, None) is not None

    def clear_otp_credential_links(self, credential_id: str) -> None:
        for target in self.server_targets.values():
            if getattr(target, "otp_credential_id", None) == credential_id:
                target.otp_credential_id = None

    def list_custom_tools(self) -> list[SimpleNamespace]:
        return sorted(self.custom_tools.values(), key=lambda item: item.created_at)

    def get_custom_tool(self, tool_id: str) -> SimpleNamespace | None:
        return self.custom_tools.get(tool_id)

    def get_custom_tool_by_name(self, name: str) -> SimpleNamespace | None:
        return next(
            (item for item in self.custom_tools.values() if item.name == name), None
        )

    def create_custom_tool(self, **fields: Any) -> SimpleNamespace:
        tool_id = str(uuid.uuid4())
        values = {
            "input_schema": {"type": "object", "properties": {}},
            "allowed_hosts": [],
            "domain": None,
            "tags": [],
            "read_only": True,
            "approval_mode": "auto",
            "timeout_seconds": 15,
            "enabled": True,
            "version": "1.0",
            "created_at": _now(),
            "updated_at": _now(),
        }
        values.update(fields)
        record = SimpleNamespace(id=tool_id, **values)
        self.custom_tools[tool_id] = record
        return record

    def update_custom_tool(
        self, tool_id: str, **fields: Any
    ) -> SimpleNamespace | None:
        record = self.custom_tools.get(tool_id)
        if record is None:
            return None
        for key, value in fields.items():
            setattr(record, key, value)
        record.updated_at = _now()
        return record

    def delete_custom_tool(self, tool_id: str) -> bool:
        return self.custom_tools.pop(tool_id, None) is not None

    def list_mcp_servers(self) -> list[SimpleNamespace]:
        return sorted(self.mcp_servers.values(), key=lambda item: item.created_at)

    def get_mcp_server(self, server_id: str) -> SimpleNamespace | None:
        return self.mcp_servers.get(server_id)

    def get_mcp_server_by_name(self, name: str) -> SimpleNamespace | None:
        return next(
            (item for item in self.mcp_servers.values() if item.name == name), None
        )

    def create_mcp_server(self, **fields: Any) -> SimpleNamespace:
        server_id = str(uuid.uuid4())
        values = {
            "description": None,
            "args": [],
            "enabled": True,
            "approval_mode": "auto",
            "allowed_tools": [],
            "timeout_seconds": 30,
            "preset_id": None,
            "created_at": _now(),
            "updated_at": _now(),
        }
        values.update(fields)
        record = SimpleNamespace(id=server_id, **values)
        self.mcp_servers[server_id] = record
        return record

    def update_mcp_server(
        self, server_id: str, **fields: Any
    ) -> SimpleNamespace | None:
        record = self.mcp_servers.get(server_id)
        if record is None:
            return None
        for key, value in fields.items():
            setattr(record, key, value)
        record.updated_at = _now()
        return record

    def delete_mcp_server(self, server_id: str) -> bool:
        return self.mcp_servers.pop(server_id, None) is not None

    def get_app_settings(self) -> SimpleNamespace | None:
        return self.app_settings

    def create_app_settings(self, **fields: Any) -> SimpleNamespace:
        values = {
            "default_max_iterations": 8,
            "default_knowledge_scope": "public",
            "default_system_prompt": None,
            "approval_ttl_minutes": 30,
            "context_max_tokens": 12000,
            "context_ref_retention_days": 30,
            "run_max_total_tokens": 200000,
            "run_max_active_seconds": 900,
            "run_max_tool_calls": 30,
            "run_max_cost_usd": 0.0,
            "created_at": _now(),
            "updated_at": _now(),
        }
        values.update(fields)
        record = SimpleNamespace(id="default", **values)
        self.app_settings = record
        return record

    def update_app_settings(self, **fields: Any) -> SimpleNamespace | None:
        if self.app_settings is None:
            return None
        for key, value in fields.items():
            setattr(self.app_settings, key, value)
        self.app_settings.updated_at = _now()
        return self.app_settings

    # ---------- settings.json 投影 ----------

    def get_config_state(self) -> SimpleNamespace | None:
        return getattr(self, "_config_state", None)

    def get_app_state(self, key: str, default: Any = None) -> Any:
        return self.app_state.get(key, default)

    def set_app_state(self, key: str, value: Any) -> None:
        self.app_state[key] = value

    def bump_app_state_counter(self, key: str) -> int:
        self.app_state[key] = int(self.app_state.get(key, 0) or 0) + 1
        return int(self.app_state[key])

    def record_config_apply(
        self,
        *,
        source_path: str,
        source_hash: str | None,
        error: str | None = None,
    ) -> SimpleNamespace:
        state = getattr(self, "_config_state", None)
        if state is None:
            state = SimpleNamespace(
                id="default",
                revision=0,
                source_path="",
                source_hash=None,
                applied_at=None,
                last_error=None,
            )
            self._config_state = state
        state.source_path = source_path
        state.source_hash = source_hash
        state.last_error = error
        if error is None:
            state.revision += 1
            state.applied_at = _now()
        return state

    def apply_config_projection(
        self,
        *,
        providers: list[dict[str, Any]],
        mcp_servers: list[dict[str, Any]],
        command_rules: list[dict[str, Any]] | None = None,
        tool_policies: list[dict[str, Any]] | None = None,
        policy_settings: dict[str, Any] | None = None,
        runtime: dict[str, Any] | None = None,
        secrets: dict[str, str | None] | None = None,
    ) -> None:
        now = _now()
        old_providers = dict(self.model_providers)
        old_models = list(self.provider_models.values())
        new_providers: dict[str, SimpleNamespace] = {}
        new_models: dict[str, SimpleNamespace] = {}
        for payload in providers:
            old = old_providers.get(payload["id"])
            new_providers[payload["id"]] = SimpleNamespace(
                id=payload["id"],
                name=payload["name"],
                base_url=payload["base_url"],
                protocol=payload.get("protocol", "openai"),
                model=payload.get("model", ""),
                context_window=payload.get("context_window", 128000),
                max_output_tokens=payload.get("max_output_tokens", 4096),
                context_budget_tokens=payload.get("context_budget_tokens", 0),
                context_source=payload.get("context_source", "default"),
                input_price_per_million=payload.get(
                    "input_price_per_million", 0.0
                ),
                output_price_per_million=payload.get(
                    "output_price_per_million", 0.0
                ),
                reasoning_effort=payload.get("reasoning_effort"),
                embedding_base_url=payload.get("embedding_base_url"),
                embedding_model=payload.get("embedding_model"),
                supports_tool_list_change=payload.get(
                    "supports_tool_list_change", True
                ),
                is_default=payload.get("is_default", False),
                enabled=payload.get("enabled", True),
                created_at=getattr(old, "created_at", now),
                updated_at=now,
            )
            for entry in payload.get("models", []):
                old_entry = next(
                    (
                        item
                        for item in old_models
                        if item.provider_id == payload["id"]
                        and item.model_id == entry["model_id"]
                    ),
                    None,
                )
                entry_id = (
                    old_entry.id if old_entry is not None else str(uuid.uuid4())
                )
                new_models[entry_id] = SimpleNamespace(
                    id=entry_id,
                    provider_id=payload["id"],
                    model_id=entry["model_id"],
                    display_name=entry.get("display_name"),
                    protocol=entry.get("protocol", "openai"),
                    context_window=entry.get("context_window", 32768),
                    max_output_tokens=entry.get("max_output_tokens", 4096),
                    context_budget_tokens=entry.get("context_budget_tokens", 0),
                    context_source=entry.get("context_source", "default"),
                    input_price_per_million=entry.get(
                        "input_price_per_million", 0.0
                    ),
                    output_price_per_million=entry.get(
                        "output_price_per_million", 0.0
                    ),
                    reasoning_mode=entry.get("reasoning_mode", "none"),
                    reasoning_effort=entry.get("reasoning_effort"),
                    reasoning_budget_tokens=entry.get(
                        "reasoning_budget_tokens", 0
                    ),
                    extra_body_json=entry.get("extra_body_json"),
                    supports_tools=entry.get("supports_tools"),
                    enabled=entry.get("enabled", True),
                    is_default=entry.get("is_default", False),
                    last_tested_at=getattr(old_entry, "last_tested_at", None),
                    last_test_ok=getattr(old_entry, "last_test_ok", None),
                    last_test_error=getattr(old_entry, "last_test_error", None),
                    created_at=getattr(old_entry, "created_at", now),
                    updated_at=now,
                )
        self.model_providers = new_providers
        self.provider_models = new_models

        old_mcp = dict(self.mcp_servers)
        new_mcp: dict[str, SimpleNamespace] = {}
        for payload in mcp_servers:
            old = old_mcp.get(payload["id"])
            new_mcp[payload["id"]] = SimpleNamespace(
                id=payload["id"],
                name=payload["name"],
                description=payload.get("description"),
                command=payload["command"],
                args=list(payload.get("args") or []),
                enabled=payload.get("enabled", True),
                approval_mode=payload.get("approval_mode", "auto"),
                allowed_tools=list(payload.get("allowed_tools") or []),
                trust_readonly_annotations=payload.get(
                    "trust_readonly_annotations", False
                ),
                timeout_seconds=payload.get("timeout_seconds", 30),
                preset_id=payload.get("preset_id"),
                workspace_id=payload.get("workspace_id"),
                created_at=getattr(old, "created_at", now),
                updated_at=now,
            )
        self.mcp_servers = new_mcp

        if command_rules is not None:
            self.command_policy["rules"] = [
                {**item, "created_at": now} for item in command_rules
            ]
        if policy_settings:
            for key in ("enforcement", "strict", "enabled"):
                if key in policy_settings:
                    self.command_policy[key] = policy_settings[key]
        if tool_policies is not None:
            self.tool_policies = {
                item["tool_name"]: SimpleNamespace(
                    tool_name=item["tool_name"],
                    effect=item["effect"],
                    risk_threshold=item.get("risk_threshold"),
                    enabled=bool(item.get("enabled", True)),
                    note=item.get("note"),
                )
                for item in tool_policies
            }
        if runtime is not None:
            if self.app_settings is None:
                self.create_app_settings()
            for key, value in (runtime.get("columns") or {}).items():
                setattr(self.app_settings, key, value)
            self.app_settings.updated_at = now
            self.runtime_overrides = dict(runtime.get("extras") or {})
        for ref, ciphertext in (secrets or {}).items():
            if ciphertext is None:
                self.secrets.pop(ref, None)
            else:
                self.secrets[ref] = ciphertext

    def get_upload_job(self, job_id: str) -> SimpleNamespace | None:
        return self.upload_jobs.get(job_id)

    def upsert_upload_job(self, **fields: Any) -> SimpleNamespace:
        job_id = str(fields["id"])
        record = self.upload_jobs.get(job_id)
        if record is None:
            record = SimpleNamespace(created_at=_now(), updated_at=_now(), **fields)
            self.upload_jobs[job_id] = record
        else:
            for key, value in fields.items():
                setattr(record, key, value)
            record.updated_at = _now()
        return record

    def update_upload_job(
        self, job_id: str, *, offset_bytes=None, status=None, error=None
    ) -> SimpleNamespace | None:
        record = self.upload_jobs.get(job_id)
        if record is None:
            return None
        if offset_bytes is not None:
            record.offset_bytes = int(offset_bytes)
        if status is not None:
            record.status = status
        record.error = error
        record.updated_at = _now()
        return record

    def delete_upload_job(self, job_id: str) -> bool:
        return self.upload_jobs.pop(job_id, None) is not None

    def list_upload_jobs(self, status: str | None = None) -> list[SimpleNamespace]:
        items = list(self.upload_jobs.values())
        if status:
            items = [item for item in items if item.status == status]
        return items

    def get_secret(self, ref: str) -> str | None:
        return self.secrets.get(ref)

    def list_secrets(self, prefix: str | None = None) -> dict[str, str]:
        if not prefix:
            return dict(self.secrets)
        return {
            ref: value
            for ref, value in self.secrets.items()
            if ref.startswith(prefix)
        }

    def put_secrets(self, values: dict[str, str | None]) -> None:
        for ref, ciphertext in values.items():
            if ciphertext is None:
                self.secrets.pop(ref, None)
            else:
                self.secrets[ref] = ciphertext

    def get_runtime_overrides(self) -> dict[str, Any]:
        return dict(self.runtime_overrides)

    def get_tool_policy(self, tool_name: str) -> SimpleNamespace | None:
        return self.tool_policies.get(tool_name)

    def list_tool_policies(self) -> list[SimpleNamespace]:
        return sorted(
            self.tool_policies.values(), key=lambda item: item.tool_name
        )

    # ---------- approvals ----------

    def get_command_policy_rule(self, rule_id: str) -> SimpleNamespace | None:
        for item in self.command_policy.get("rules", []):
            if item.get("id") != rule_id:
                continue
            return SimpleNamespace(
                id=item["id"],
                name=item["name"],
                description=item.get("description"),
                enabled=bool(item.get("enabled", True)),
                effect=item["effect"],
                tools=list(item.get("tools") or []),
                host_scope=dict(item.get("host_scope") or {}),
                matcher=dict(item.get("matcher") or {}),
                matcher_version=int(item.get("matcher_version", 1) or 1),
                reason=item["reason"],
                version=int(item.get("version", 1) or 1),
                created_by=item.get("created_by", "local-user"),
                created_at=item.get("created_at"),
                updated_at=item.get("updated_at"),
            )
        return None

    def get_command_policy_settings(self) -> dict[str, Any]:
        return {
            key: value
            for key, value in self.command_policy.items()
            if key != "rules"
        }

    def get_command_policy_snapshot(self) -> dict[str, Any]:
        return {
            **self.get_command_policy_settings(),
            "rules": [dict(item) for item in self.command_policy.get("rules", [])],
        }

    def ensure_approval(
        self,
        *,
        run_id,
        call_id,
        tool_name,
        arguments,
        summary,
        ttl_minutes=30,
        lease_scope=None,
        policy=None,
        risk_review=None,
    ):
        existing = self.find_approval(run_id, call_id)
        if existing is not None:
            return existing
        policy = dict(policy or {})
        record = SimpleNamespace(
            id=str(uuid.uuid4()),
            run_id=run_id,
            session_id=self.runs[run_id].session_id if run_id in self.runs else "",
            call_id=call_id,
            tool_name=tool_name,
            arguments=dict(arguments),
            summary=summary,
            lease_scope=dict(lease_scope) if lease_scope else None,
            policy_revision=policy.get("revision"),
            policy_parser_version=policy.get("parser_version"),
            command_fingerprint=policy.get("fingerprint"),
            normalized_command=policy.get("normalized_command"),
            parser_status=policy.get("parser_status"),
            policy_rules=policy.get("rules"),
            policy_decision=policy.get("decision"),
            risk_review=dict(risk_review) if risk_review else None,
            target_address=policy.get("target_address"),
            mode_at_creation=policy.get("mode"),
            lease_eligible=policy.get("lease_eligible"),
            status="pending",
            decided_by=None,
            result_content=None,
            created_at=_now(),
            expires_at=_now() + timedelta(minutes=ttl_minutes),
            decided_at=None,
            executed_at=None,
            consumed_at=None,
        )
        self.approvals[record.id] = record
        return record

    def get_approval(self, approval_id: str):
        return self.approvals.get(approval_id)

    def set_approval_risk_review(self, approval_id, risk_review) -> None:
        record = self.approvals.get(approval_id)
        if record is not None:
            record.risk_review = dict(risk_review)

    def fail_approval(self, approval_id: str, reason: str) -> None:
        record = self.approvals.get(approval_id)
        if record is not None:
            record.status = "failed"
            record.result_content = reason

    def find_approval(self, run_id: str, call_id: str):
        for record in self.approvals.values():
            if record.run_id == run_id and record.call_id == call_id:
                return record
        return None

    def list_approvals(self, run_id: str) -> list[SimpleNamespace]:
        return [a for a in self.approvals.values() if a.run_id == run_id]

    def decide_approval(self, approval_id, *, decision, decided_by, lease_minutes=0):
        record = self.approvals.get(approval_id)
        if record is None:
            return "not_found", None
        if record.status == decision:
            return "already_same", record
        if record.status != "pending":
            return "conflict", record
        if record.expires_at <= _now():
            record.status = "expired"
            run = self.runs.get(record.run_id)
            if run is not None and run.status == "waiting_approval":
                reason = "审批已过期，需要重新发起"
                run.status = "failed"
                run.error = reason
                self._append(record.run_id, "error", {"message": reason})
                self._append(record.run_id, "status", {"status": "failed"})
                self._mark_session_run(run.session_id, "failed", unread=True)
            return "expired", record
        if decision == "approved" and lease_minutes > 0:
            scope = getattr(record, "lease_scope", None)
            if not isinstance(scope, dict) or not scope:
                return "lease_not_supported", record
            lease = self.create_lease(
                session_id=record.session_id,
                run_id=record.run_id,
                approval_id=record.id,
                scope=scope,
                created_by=decided_by,
                minutes=lease_minutes,
            )
            self._append(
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
        self._append(
            record.run_id,
            "approval_decided",
            {"approval_id": record.id, "decision": decision, "decided_by": decided_by},
        )
        run = self.runs.get(record.run_id)
        if run is not None and run.status == "waiting_approval":
            run.status = "queued"
            self._append(record.run_id, "status", {"status": "queued"})
            self._mark_session_run(run.session_id, "queued")
        return "ok", record

    def create_lease(
        self,
        *,
        session_id,
        run_id,
        approval_id,
        scope,
        created_by,
        minutes=30,
    ):
        lease = SimpleNamespace(
            id=str(uuid.uuid4()),
            session_id=session_id,
            run_id=run_id,
            approval_id=approval_id,
            tool_name=str(scope.get("tool") or ""),
            source=str(scope.get("source") or "builtin"),
            host=scope.get("host"),
            resource=scope.get("resource"),
            scope=dict(scope),
            label=str(scope.get("label") or scope.get("tool") or "授权"),
            created_by=created_by,
            created_at=_now(),
            expires_at=_now() + timedelta(minutes=minutes),
            revoked_at=None,
            revoked_by=None,
            last_used_at=None,
            use_count=0,
        )
        self.leases[lease.id] = lease
        return lease

    def get_lease(self, lease_id: str):
        return self.leases.get(lease_id)

    def get_lease_by_approval(self, approval_id: str):
        for lease in self.leases.values():
            if lease.approval_id == approval_id:
                return lease
        return None

    def list_leases(self, session_id: str, *, active_only: bool = True):
        items = [
            lease for lease in self.leases.values() if lease.session_id == session_id
        ]
        if active_only:
            now = _now()
            items = [
                lease
                for lease in items
                if lease.revoked_at is None and lease.expires_at > now
            ]
        return sorted(items, key=lambda lease: lease.created_at, reverse=True)

    def find_active_lease(self, session_id: str, scope: dict[str, Any]):
        for lease in self.list_leases(session_id, active_only=True):
            if lease_matches(lease.scope or {}, scope):
                return lease
        return None

    def touch_lease(self, lease_id: str) -> None:
        lease = self.leases.get(lease_id)
        if lease is not None:
            lease.last_used_at = _now()
            lease.use_count += 1

    def revoke_lease(self, session_id: str, lease_id: str, *, revoked_by: str):
        lease = self.leases.get(lease_id)
        if lease is None or lease.session_id != session_id:
            return None
        if lease.revoked_at is None:
            lease.revoked_at = _now()
            lease.revoked_by = revoked_by
            if lease.run_id:
                self._append(
                    lease.run_id,
                    "lease_revoked",
                    {
                        "lease_id": lease.id,
                        "label": lease.label,
                        "revoked_by": revoked_by,
                    },
                )
        return lease

    def expire_approval(self, approval_id: str) -> None:
        record = self.approvals.get(approval_id)
        if record is not None and record.status == "pending":
            record.status = "expired"

    def is_approval_expired(self, approval_id: str) -> bool:
        record = self.approvals.get(approval_id)
        return record is None or record.expires_at <= _now()

    # ---------- attachments ----------

    def create_attachment(
        self, *, session_id, filename, content_type, size, storage_path, text_content
    ) -> SimpleNamespace:
        record = SimpleNamespace(
            id=str(uuid.uuid4()),
            session_id=session_id,
            filename=filename,
            content_type=content_type,
            size=size,
            storage_path=storage_path,
            text_content=text_content,
            created_at=_now(),
        )
        self.attachments[record.id] = record
        return record

    def get_attachment(self, attachment_id: str) -> SimpleNamespace | None:
        return self.attachments.get(attachment_id)

    def list_session_attachments(self, session_id: str) -> list[SimpleNamespace]:
        return [
            record
            for record in self.attachments.values()
            if record.session_id == session_id
        ]

    def list_attachments_by_ids(self, attachment_ids: list[str]) -> list[SimpleNamespace]:
        return [
            self.attachments[item]
            for item in attachment_ids
            if item in self.attachments
        ]

    def delete_attachment(self, attachment_id: str) -> bool:
        return self.attachments.pop(attachment_id, None) is not None

    def ensure_client_tool_call(
        self, *, run_id, call_id, tool_name, arguments
    ) -> SimpleNamespace:
        key = (run_id, call_id)
        existing = self.client_tool_calls.get(key)
        if existing is not None:
            return existing
        record = SimpleNamespace(
            id=str(uuid.uuid4()),
            run_id=run_id,
            call_id=call_id,
            tool_name=tool_name,
            arguments=dict(arguments),
            status="pending",
            result_content=None,
            is_error=False,
            consumed_at=None,
            created_at=_now(),
            updated_at=_now(),
        )
        self.client_tool_calls[key] = record
        return record

    def finish_client_tool_call(
        self, *, run_id, call_id, content, is_error=False
    ) -> SimpleNamespace | None:
        record = self.client_tool_calls.get((run_id, call_id))
        if record is None or record.status != "pending":
            return None
        record.status = "completed"
        record.result_content = content
        record.is_error = is_error
        record.updated_at = _now()
        return record

    def claim_completed_client_tool(self, run_id: str) -> SimpleNamespace | None:
        for record in self.client_tool_calls.values():
            if (
                record.run_id == run_id
                and record.status == "completed"
                and record.consumed_at is None
            ):
                record.consumed_at = _now()
                return record
        return None

    def list_client_tool_calls(self, run_id: str) -> list[SimpleNamespace]:
        return [
            record
            for record in self.client_tool_calls.values()
            if record.run_id == run_id
        ]

    def take_resumable_approval(self, run_id: str):
        for record in self.approvals.values():
            if (
                record.run_id == run_id
                and record.status in ("approved", "rejected")
                and record.consumed_at is None
            ):
                record.consumed_at = _now()
                return record
        return None

    def claim_approval_for_execution(self, approval_id: str) -> bool:
        record = self.approvals.get(approval_id)
        if record is not None and record.status == "approved":
            record.status = "executing"
            return True
        return False

    def finish_approval_execution(self, approval_id, *, ok, result_content):
        record = self.approvals.get(approval_id)
        if record is None:
            return
        record.status = "executed" if ok else "failed"
        record.result_content = result_content[:4000]
        record.executed_at = _now()

    # ---------- library ----------

    def create_library_item(
        self, *, kind, name, description, content, catalog_key=None, permissions=None
    ):
        record = SimpleNamespace(
            id=str(uuid.uuid4()),
            kind=kind,
            name=name,
            description=description,
            draft_content=content,
            catalog_key=catalog_key,
            permissions=dict(permissions or {}),
            created_at=_now(),
            updated_at=_now(),
        )
        self.library_items[record.id] = record
        self.library_versions[record.id] = []
        return record

    def get_library_item_by_catalog(self, kind, catalog_key):
        for item in self.library_items.values():
            if item.kind == kind and item.catalog_key == catalog_key:
                return item
        return None

    def list_library_items(self, kind=None):
        return [
            item for item in self.library_items.values() if kind is None or item.kind == kind
        ]

    def get_library_item(self, item_id):
        return self.library_items.get(item_id)

    def update_library_item(
        self, item_id, *, name=None, description=None, content=None, permissions=None
    ):
        record = self.library_items.get(item_id)
        if record is None:
            return None
        if name is not None:
            record.name = name
        if description is not None:
            record.description = description
        if content is not None:
            record.draft_content = content
        if permissions is not None:
            record.permissions = dict(permissions)
        record.updated_at = _now()
        return record

    def delete_library_item(self, item_id):
        self.library_versions.pop(item_id, None)
        return self.library_items.pop(item_id, None) is not None

    def publish_library_item(self, item_id):
        item = self.library_items.get(item_id)
        if item is None:
            return None
        versions = self.library_versions.setdefault(item_id, [])
        record = SimpleNamespace(
            id=str(uuid.uuid4()),
            item_id=item_id,
            version=len(versions) + 1,
            content=item.draft_content,
            created_at=_now(),
        )
        versions.append(record)
        return record

    def list_library_versions(self, item_id):
        return sorted(
            self.library_versions.get(item_id, []), key=lambda v: v.version, reverse=True
        )

    def latest_library_version(self, item_id):
        versions = self.library_versions.get(item_id, [])
        return max(versions, key=lambda v: v.version) if versions else None

    def get_library_version(self, version_id):
        for versions in self.library_versions.values():
            for version in versions:
                if version.id == version_id:
                    return version
        return None

    # ---------- agents ----------

    def create_agent(self, *, name, description, draft_config):
        record = SimpleNamespace(
            id=str(uuid.uuid4()),
            name=name,
            description=description,
            draft_config=dict(draft_config),
            published_version_id=None,
            created_at=_now(),
            updated_at=_now(),
        )
        self.agents[record.id] = record
        self.agent_versions[record.id] = []
        return record

    def list_agents(self):
        return list(self.agents.values())

    def get_agent(self, agent_id):
        return self.agents.get(agent_id)

    def update_agent(self, agent_id, *, name=None, description=None, draft_config=None):
        record = self.agents.get(agent_id)
        if record is None:
            return None
        if name is not None:
            record.name = name
        if description is not None:
            record.description = description
        if draft_config is not None:
            record.draft_config = dict(draft_config)
        record.updated_at = _now()
        return record

    def delete_agent(self, agent_id):
        self.agent_versions.pop(agent_id, None)
        return self.agents.pop(agent_id, None) is not None

    def publish_agent(self, agent_id, frozen_config):
        agent = self.agents.get(agent_id)
        if agent is None:
            return None
        versions = self.agent_versions.setdefault(agent_id, [])
        record = SimpleNamespace(
            id=str(uuid.uuid4()),
            agent_id=agent_id,
            version=len(versions) + 1,
            config=dict(frozen_config),
            created_at=_now(),
        )
        versions.append(record)
        agent.published_version_id = record.id
        return record

    def get_agent_version(self, version_id):
        for versions in self.agent_versions.values():
            for version in versions:
                if version.id == version_id:
                    return version
        return None

    def list_agent_versions(self, agent_id):
        return sorted(
            self.agent_versions.get(agent_id, []), key=lambda v: v.version, reverse=True
        )

    # ---------- usage ----------

    def record_usage(
        self,
        *,
        run_id,
        session_id,
        model,
        prompt_tokens,
        completion_tokens,
        total_tokens,
        usage_source,
        latency_ms,
        cost_usd=0.0,
    ):
        self.usage_records.append(
            SimpleNamespace(
                id=len(self.usage_records) + 1,
                run_id=run_id,
                session_id=session_id,
                model=model,
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                total_tokens=total_tokens,
                usage_source=usage_source,
                latency_ms=latency_ms,
                cost_usd=max(0.0, float(cost_usd or 0.0)),
                created_at=_now(),
            )
        )

    # ---------- audit ----------

    def record_audit(
        self,
        *,
        category,
        action,
        outcome,
        summary,
        severity="info",
        session_id=None,
        run_id=None,
        resource_type=None,
        resource_id=None,
        request_id=None,
        source="api",
        changes=None,
        metadata=None,
        error_code=None,
        actor_type="local",
        actor_id="local-user",
        device_id="test-device",
        occurred_at=None,
    ):
        now = occurred_at or _now()
        record = SimpleNamespace(
            id=str(uuid.uuid4()),
            occurred_at=now,
            recorded_at=now,
            actor_type=actor_type,
            actor_id=actor_id,
            device_id=device_id,
            category=category,
            action=action,
            outcome=outcome,
            severity=severity,
            session_id=session_id,
            run_id=run_id,
            resource_type=resource_type,
            resource_id=resource_id,
            request_id=request_id or str(uuid.uuid4()),
            source=source,
            summary=summary,
            changes_json=dict(changes or {}),
            metadata_json=dict(metadata or {}),
            error_code=error_code,
        )
        self.audit_logs.append(record)
        return record

    def list_audit_logs(
        self,
        *,
        category=None,
        action=None,
        outcome=None,
        actor_id=None,
        device_id=None,
        session_id=None,
        run_id=None,
        resource_type=None,
        resource_id=None,
        query=None,
        start=None,
        end=None,
        limit=50,
        offset=0,
    ):
        rows = list(self.audit_logs)
        filters = {
            "category": category,
            "action": action,
            "outcome": outcome,
            "actor_id": actor_id,
            "device_id": device_id,
            "session_id": session_id,
            "run_id": run_id,
            "resource_type": resource_type,
            "resource_id": resource_id,
        }
        for field, value in filters.items():
            if value:
                rows = [row for row in rows if getattr(row, field) == value]
        if start:
            rows = [row for row in rows if row.recorded_at >= start]
        if end:
            rows = [row for row in rows if row.recorded_at <= end]
        if query:
            lowered = query.strip().lower()
            rows = [
                row
                for row in rows
                if lowered in (row.summary or "").lower()
                or lowered in (row.action or "").lower()
                or lowered in (row.resource_id or "").lower()
            ]
        rows.sort(key=lambda row: (row.recorded_at, row.id), reverse=True)
        total = len(rows)
        return rows[offset : offset + limit], total

    def get_audit_log(self, audit_id):
        return next((row for row in self.audit_logs if row.id == audit_id), None)

    def run_usage_totals(self, run_ids):
        result = {}
        for run_id in set(run_ids):
            records = [record for record in self.usage_records if record.run_id == run_id]
            if not records:
                continue
            result[run_id] = {
                "prompt_tokens": sum(record.prompt_tokens for record in records),
                "completion_tokens": sum(
                    record.completion_tokens for record in records
                ),
                "total_tokens": sum(record.total_tokens for record in records),
                "calls": len(records),
            }
        return result

    def usage_summary(self, *, days=7, tz_offset_minutes=0):
        records = self.usage_records
        calls = len(records)
        estimated = [record for record in records if record.usage_source == "estimated"]
        by_model: dict[str, list[SimpleNamespace]] = {}
        by_day: dict[str, list[SimpleNamespace]] = {}
        by_session: dict[str, list[SimpleNamespace]] = {}
        for record in records:
            by_model.setdefault(record.model, []).append(record)
            by_day.setdefault(record.created_at.date().isoformat(), []).append(record)
            if record.session_id:
                by_session.setdefault(record.session_id, []).append(record)
        return {
            "days": days,
            "totals": {
                "calls": calls,
                "prompt_tokens": sum(record.prompt_tokens for record in records),
                "completion_tokens": sum(record.completion_tokens for record in records),
                "total_tokens": sum(record.total_tokens for record in records),
                "cost_usd": round(
                    sum(getattr(record, "cost_usd", 0.0) for record in records), 6
                ),
                "avg_latency_ms": (
                    round(sum(record.latency_ms for record in records) / calls, 1)
                    if calls
                    else 0
                ),
                "estimated_calls": len(estimated),
                "provider_calls": calls - len(estimated),
            },
            "by_model": [
                {
                    "model": model,
                    "calls": len(items),
                    "total_tokens": sum(record.total_tokens for record in items),
                    "cost_usd": round(
                        sum(getattr(record, "cost_usd", 0.0) for record in items), 6
                    ),
                    "avg_latency_ms": round(
                        sum(record.latency_ms for record in items) / len(items), 1
                    ),
                }
                for model, items in by_model.items()
            ],
            "by_day": [
                {
                    "date": day,
                    "calls": len(items),
                    "total_tokens": sum(record.total_tokens for record in items),
                    "estimated_calls": len(
                        [record for record in items if record.usage_source == "estimated"]
                    ),
                    "cost_usd": round(
                        sum(getattr(record, "cost_usd", 0.0) for record in items), 6
                    ),
                }
                for day, items in sorted(by_day.items())
            ],
            "by_session": [
                {
                    "session_id": session_id,
                    "title": None,
                    "calls": len(items),
                    "total_tokens": sum(record.total_tokens for record in items),
                    "cost_usd": round(
                        sum(getattr(record, "cost_usd", 0.0) for record in items), 6
                    ),
                    "last_used_at": max(
                        record.created_at for record in items
                    ).isoformat(),
                }
                for session_id, items in sorted(
                    by_session.items(),
                    key=lambda pair: sum(
                        getattr(record, "cost_usd", 0.0) for record in pair[1]
                    ),
                    reverse=True,
                )[:6]
            ],
        }

    def failed_runs(self, *, days=7, limit=10):
        return [run for run in self.runs.values() if run.status == "failed"][:limit]

    def stale_pending_approvals(self, *, minutes=30):
        return [approval for approval in self.approvals.values() if approval.status == "pending"]

    # ---------- evaluations ----------

    def create_eval_run(self, *, name, variant_a, variant_b):
        record = SimpleNamespace(
            id=str(uuid.uuid4()),
            name=name,
            variant_a=variant_a,
            variant_b=variant_b,
            summary={},
            created_at=_now(),
            finished_at=None,
        )
        self.eval_runs[record.id] = record
        self.eval_results[record.id] = []
        return record

    def finish_eval_run(self, eval_run_id, summary):
        record = self.eval_runs.get(eval_run_id)
        if record is None:
            return
        record.summary = dict(summary)
        record.finished_at = _now()

    def add_eval_result(
        self,
        *,
        eval_run_id,
        case_name,
        variant,
        answer,
        hit,
        latency_ms,
        total_tokens,
        error=None,
    ):
        results = self.eval_results.setdefault(eval_run_id, [])
        results.append(
            SimpleNamespace(
                id=len(results) + 1,
                eval_run_id=eval_run_id,
                case_name=case_name,
                variant=variant,
                answer=answer,
                hit=hit,
                latency_ms=latency_ms,
                total_tokens=total_tokens,
                error=error,
                created_at=_now(),
            )
        )

    def list_eval_runs(self):
        return list(self.eval_runs.values())

    def get_eval_run(self, eval_run_id):
        return self.eval_runs.get(eval_run_id)

    def list_eval_results(self, eval_run_id):
        return list(self.eval_results.get(eval_run_id, []))

    # ---------- knowledge ----------

    def create_document(self, *, title, content, visibility, chunks, workspace_id=None):
        document = SimpleNamespace(
            id=str(uuid.uuid4()),
            title=title,
            content=content,
            visibility=visibility,
            workspace_id=workspace_id,
            chunk_count=len(chunks),
            created_at=_now(),
        )
        self.documents[document.id] = document
        self.chunks[document.id] = [
            (seq, chunk_content, list(vector) if vector is not None else None)
            for seq, (chunk_content, vector) in enumerate(chunks)
        ]
        return document

    def list_documents(self, workspace_id=None):
        if workspace_id is None:
            return list(self.documents.values())
        return [
            document
            for document in self.documents.values()
            if document.workspace_id == workspace_id
        ]

    def get_document(self, document_id):
        return self.documents.get(document_id)

    def delete_document(self, document_id: str) -> bool:
        self.chunks.pop(document_id, None)
        return self.documents.pop(document_id, None) is not None

    def search_chunks(
        self, query_vector, *, visibility=None, top_k=5, workspace_id=None
    ):
        hits = []
        for document_id, chunks in self.chunks.items():
            document = self.documents[document_id]
            if visibility is not None and document.visibility != visibility:
                continue
            if document.workspace_id is not None and document.workspace_id != workspace_id:
                continue
            for seq, content, vector in chunks:
                if vector is None:
                    continue
                hits.append(
                    {
                        "chunk_id": f"{document_id}:{seq}",
                        "content": content,
                        "seq": seq,
                        "document_id": document_id,
                        "title": document.title,
                        "workspace_id": document.workspace_id,
                        "score": round(_cosine(query_vector, vector), 6),
                    }
                )
        hits.sort(key=lambda item: item["score"], reverse=True)
        return hits[:top_k]

    def search_chunks_keyword(
        self, query, *, visibility=None, top_k=5, workspace_id=None
    ):
        terms = [term for term in str(query).lower().replace("，", " ").split() if term]
        hits = []
        for document_id, chunks in self.chunks.items():
            document = self.documents[document_id]
            if visibility is not None and document.visibility != visibility:
                continue
            if document.workspace_id is not None and document.workspace_id != workspace_id:
                continue
            for seq, content, _vector in chunks:
                lowered = str(content).lower()
                score = sum(lowered.count(term) for term in terms)
                if score:
                    hits.append(
                        {
                            "chunk_id": f"{document_id}:{seq}",
                            "content": content,
                            "seq": seq,
                            "document_id": document_id,
                            "title": document.title,
                            "workspace_id": document.workspace_id,
                            "score": float(score),
                        }
                    )
        hits.sort(key=lambda item: item["score"], reverse=True)
        return hits[:top_k]

    # ---------- events ----------

    def append_event(self, run_id: str, kind: str, payload: dict[str, Any]) -> int:
        return self._append(run_id, kind, payload)

    def append_event_deduped(self, run_id: str, kind: str, payload: dict[str, Any]) -> int:
        call_id = payload.get("id") if isinstance(payload, dict) else None
        if call_id is not None:
            for event in self.events.get(run_id, []):
                if event.kind == kind and event.payload.get("id") == call_id:
                    return 0
        return self._append(run_id, kind, payload)

    def _append(self, run_id: str, kind: str, payload: dict[str, Any]) -> int:
        if kind not in _EVENT_REDACTION_EXEMPT:
            payload = redact_payload(payload)
        events = self.events.setdefault(run_id, [])
        seq = len(events) + 1
        event = SimpleNamespace(
            seq=seq, run_id=run_id, kind=kind, payload=payload, created_at=_now()
        )
        events.append(event)
        return seq

    def list_events(self, run_id: str, after_seq: int = 0) -> list[SimpleNamespace]:
        return [e for e in self.events.get(run_id, []) if e.seq > after_seq]


    # ---------- automation ----------

    def create_notification_channel(
        self, *, name, kind, config_ciphertext, events, enabled=True
    ):
        record = SimpleNamespace(
            id=str(uuid.uuid4()),
            name=name,
            kind=kind,
            config_ciphertext=config_ciphertext,
            events=list(events),
            enabled=enabled,
            created_at=_now(),
            updated_at=_now(),
        )
        self.notification_channels[record.id] = record
        return record

    def list_notification_channels(self):
        return list(self.notification_channels.values())

    def get_notification_channel(self, channel_id):
        return self.notification_channels.get(channel_id)

    def update_notification_channel(self, channel_id, **fields):
        record = self.notification_channels.get(channel_id)
        if record is None:
            return None
        for key, value in fields.items():
            setattr(record, key, value)
        record.updated_at = _now()
        return record

    def delete_notification_channel(self, channel_id):
        return self.notification_channels.pop(channel_id, None) is not None

    def create_scheduled_task(
        self,
        *,
        name,
        prompt,
        cron_expression,
        agent_id,
        agent_version_id,
        notification_channel_ids,
        enabled,
        next_run_at,
        workspace_id=None,
        project_alias=None,
    ):
        record = SimpleNamespace(
            id=str(uuid.uuid4()),
            name=name,
            prompt=prompt,
            cron_expression=cron_expression,
            agent_id=agent_id,
            agent_version_id=agent_version_id,
            workspace_id=workspace_id,
            project_alias=project_alias,
            notification_channel_ids=list(notification_channel_ids),
            enabled=enabled,
            last_run_id=None,
            last_run_at=None,
            last_status=None,
            last_error=None,
            last_finished_at=None,
            next_run_at=next_run_at,
            created_at=_now(),
            updated_at=_now(),
        )
        self.scheduled_tasks[record.id] = record
        return record

    def list_scheduled_tasks(self):
        return list(self.scheduled_tasks.values())

    def get_scheduled_task(self, task_id):
        return self.scheduled_tasks.get(task_id)

    def update_scheduled_task(self, task_id, **fields):
        record = self.scheduled_tasks.get(task_id)
        if record is None:
            return None
        for key, value in fields.items():
            setattr(record, key, value)
        record.updated_at = _now()
        return record

    def delete_scheduled_task(self, task_id):
        return self.scheduled_tasks.pop(task_id, None) is not None

    def list_runs_by_scheduled_task(self, task_id, limit=20):
        runs = [
            run for run in self.runs.values() if run.scheduled_task_id == task_id
        ]
        runs.sort(key=lambda run: run.created_at, reverse=True)
        return runs[:limit]

    # ---------- workspaces ----------

    def create_workspace(
        self,
        *,
        name,
        description,
        folders,
        instructions,
        enabled=True,
        icon=None,
        color=None,
        index_enabled=True,
    ):
        record = SimpleNamespace(
            id=str(uuid.uuid4()),
            name=name,
            description=description,
            folders=list(folders),
            instructions=instructions,
            icon=icon,
            color=color,
            index_enabled=index_enabled,
            enabled=enabled,
            sort_order=max(
                (getattr(item, "sort_order", 0) for item in self.workspaces.values()),
                default=0,
            )
            + 1,
            retrieval_revision=0,
            archived_at=None,
            created_at=_now(),
            updated_at=_now(),
        )
        self.workspaces[record.id] = record
        return record

    def list_workspaces(self):
        return sorted(
            self.workspaces.values(),
            key=lambda item: (getattr(item, "sort_order", 0), item.created_at),
        )

    def reorder_workspaces(self, ids):
        for position, workspace_id in enumerate(ids):
            record = self.workspaces.get(workspace_id)
            if record is not None:
                record.sort_order = position
                record.updated_at = _now()
        return self.list_workspaces()

    def get_workspace(self, workspace_id):
        return self.workspaces.get(workspace_id)

    def update_workspace(self, workspace_id, **fields):
        record = self.workspaces.get(workspace_id)
        if record is None:
            return None
        for key, value in fields.items():
            setattr(record, key, value)
        record.updated_at = _now()
        return record

    def count_sessions_for_workspace(self, workspace_id):
        return sum(
            1
            for session in self.sessions.values()
            if session.workspace_id == workspace_id
        )

    def archive_workspace(self, workspace_id):
        record = self.workspaces.get(workspace_id)
        if record is None:
            return None
        record.archived_at = _now()
        record.enabled = False
        record.retrieval_revision = getattr(record, "retrieval_revision", 0) + 1
        return record

    def restore_workspace(self, workspace_id):
        record = self.workspaces.get(workspace_id)
        if record is None:
            return None
        record.archived_at = None
        record.enabled = True
        record.retrieval_revision = getattr(record, "retrieval_revision", 0) + 1
        return record

    def delete_workspace(self, workspace_id):
        record = self.workspaces.pop(workspace_id, None)
        if record is None:
            return False
        for session in self.sessions.values():
            if session.workspace_id == workspace_id:
                session.workspace_id = None
        for document in self.documents.values():
            if document.workspace_id == workspace_id:
                document.workspace_id = None
        for task in self.scheduled_tasks.values():
            if task.workspace_id == workspace_id:
                task.workspace_id = None
        return True


class FakeEmbedder:
    """确定性假嵌入：按关键词映射到固定方向，便于测试检索排序。"""

    def __init__(self) -> None:
        self.calls: list[list[str]] = []

    def embed(self, texts: list[str]) -> list[list[float]]:
        self.calls.append(list(texts))
        vectors: list[list[float]] = []
        for text in texts:
            lowered = text.lower()
            if "磁盘" in text:
                vector = [1.0, 0.0, 0.0]
            elif "nginx" in lowered:
                vector = [0.0, 1.0, 0.0]
            elif "回滚" in text or "发布" in text:
                vector = [0.0, 0.0, 1.0]
            else:
                vector = [0.3, 0.3, 0.3]
            vectors.append(vector + [0.0] * (EMBEDDING_DIM - 3))
        return vectors
