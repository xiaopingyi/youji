"""会话、消息、附件、会话事件与上下文引用。"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import delete, func, or_, select

from core.db import (
    AttachmentRecord,
    CapabilityLeaseRecord,
    ContextRefRecord,
    MemoryEntryRecord,
    MemoryRevisionRecord,
    MemorySourceRecord,
    MessageFeedbackRecord,
    MessageRecord,
    RunInjectionRecord,
    RunRecord,
    SessionEventRecord,
    SessionRecord,
    TaskStateRecord,
)
from ops_agent.repositories.extension_context import (
    delete_payload,
    load_payload,
    save_payload,
)
from ops_agent.repositories.base import (
    _SESSION_UNSET,
    _now,
    _search_terms,
    _snippet,
)


_SEARCH_RESULT_TOOLS = {"search_session_history", "read_context_ref"}


def _is_search_tool_event(record: SessionEventRecord) -> bool:
    if (record.tool_name or "") in _SEARCH_RESULT_TOOLS:
        return True
    if record.kind != "tool_call":
        return False
    calls = (record.payload or {}).get("tool_calls") or []
    names = {
        str((call.get("function") or {}).get("name") or "")
        for call in calls
        if isinstance(call, dict)
    }
    return bool(names) and names <= _SEARCH_RESULT_TOOLS


_SESSION_RESOURCE_NAMESPACE = "ops.session_resource"


def _hydrate_session(session: Any, record: Any) -> Any:
    if record is None:
        return None
    payload = load_payload(
        session, "sessions", record.id, _SESSION_RESOURCE_NAMESPACE
    )
    raw_aliases = payload.get("project_aliases")
    if isinstance(raw_aliases, list):
        aliases = [str(item) for item in raw_aliases if str(item).strip()]
    else:
        single = payload.get("project_alias")
        aliases = [str(single)] if single else []
    setattr(record, "project_aliases", aliases)
    setattr(record, "project_alias", aliases[0] if aliases else None)
    skills = payload.get("skill_item_ids")
    setattr(
        record,
        "skill_item_ids",
        [str(item) for item in skills] if isinstance(skills, list) else [],
    )
    mcp_ids = payload.get("mcp_server_ids")
    setattr(
        record,
        "mcp_server_ids",
        [str(item) for item in mcp_ids] if isinstance(mcp_ids, list) else None,
    )
    return record


def _save_session_payload(
    session: Any, session_id: str, patch: dict[str, Any]
) -> None:
    payload = load_payload(
        session, "sessions", session_id, _SESSION_RESOURCE_NAMESPACE
    )
    for key, value in patch.items():
        if key == "mcp_server_ids":
            if value is None:
                payload.pop(key, None)
            else:
                payload[key] = [str(item) for item in value]
        elif value:
            payload[key] = value
        else:
            payload.pop(key, None)
    save_payload(
        session,
        "sessions",
        session_id,
        _SESSION_RESOURCE_NAMESPACE,
        payload,
    )


DEFAULT_SESSION_TITLES = ("", "新的运维会话", "未命名会话", "新会话")


class SessionRepositoryMixin:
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
    ) -> SessionRecord:
        with self._sf() as session:
            record = SessionRecord(
                id=str(uuid.uuid4()),
                title=title or "新的运维会话",
                model_provider_id=model_provider_id,
                model_entry_id=model_entry_id,
                workspace_id=workspace_id,
                permission_mode=permission_mode,
                plan_approval=plan_approval,
                goal_mode=goal_mode,
                goal_max_rounds=max(1, min(int(goal_max_rounds or 10), 100)),
                share_memory=share_memory,
            )
            session.add(record)
            session.flush()
            aliases = [
                str(item).strip()
                for item in (project_aliases or [])
                if str(item).strip()
            ]
            if not aliases and project_alias:
                aliases = [project_alias]
            _save_session_payload(
                session,
                record.id,
                {
                    "project_alias": aliases[0] if aliases else None,
                    "project_aliases": aliases,
                },
            )
            session.commit()
            setattr(record, "project_aliases", aliases)
            setattr(record, "project_alias", aliases[0] if aliases else None)
            setattr(record, "skill_item_ids", [])
            setattr(record, "mcp_server_ids", None)
            return record

    def branch_session(
        self, session_id: str, *, title: str | None = None
    ) -> SessionRecord:
        """把当前任务复制成新的任务线程；原会话和原 Run 不受影响。"""
        with self._sf() as session:
            source = session.get(SessionRecord, session_id)
            if source is None:
                raise ValueError("源会话不存在")
            source_payload = load_payload(
                session, "sessions", session_id, _SESSION_RESOURCE_NAMESPACE
            )
            new_id = str(uuid.uuid4())
            record = SessionRecord(
                id=new_id,
                title=title or f"分支 · {source.title or '未命名会话'}",
                model_provider_id=source.model_provider_id,
                model_entry_id=source.model_entry_id,
                workspace_id=source.workspace_id,
                permission_mode=source.permission_mode,
                plan_approval=bool(getattr(source, "plan_approval", False)),
                goal_mode=bool(getattr(source, "goal_mode", False)),
                goal_max_rounds=int(getattr(source, "goal_max_rounds", 10) or 10),
                share_memory=source.share_memory,
            )
            session.add(record)
            session.flush()
            _save_session_payload(session, new_id, source_payload)

            messages = list(
                session.scalars(
                    select(MessageRecord)
                    .where(MessageRecord.session_id == session_id)
                    .order_by(MessageRecord.id)
                )
            )
            message_ids: dict[int, int] = {}
            for message in messages:
                copied = MessageRecord(
                    session_id=new_id,
                    role=message.role,
                    content=message.content,
                    attachment_ids=list(message.attachment_ids or []),
                )
                if message.created_at is not None:
                    copied.created_at = message.created_at
                session.add(copied)
                session.flush()
                message_ids[message.id] = copied.id

            source_events = list(
                session.scalars(
                    select(SessionEventRecord)
                    .where(SessionEventRecord.session_id == session_id)
                    .order_by(SessionEventRecord.id)
                )
            )
            last_event_id = 0
            for event in source_events:
                # 压缩检查点里的 coverage 指向旧事件 ID；分支重建时跳过，
                # 保留 TaskState 的 summary 即可。
                if event.kind == "compaction":
                    continue
                payload = dict(event.payload or {})
                if "message_id" in payload:
                    old_id = payload.get("message_id")
                    if old_id in message_ids:
                        payload["message_id"] = message_ids[old_id]
                copied = SessionEventRecord(
                    session_id=new_id,
                    run_id=None,
                    kind=event.kind,
                    role=event.role,
                    content=event.content,
                    call_id=event.call_id,
                    tool_name=event.tool_name,
                    payload=payload,
                )
                if event.created_at is not None:
                    copied.created_at = event.created_at
                session.add(copied)
                session.flush()
                last_event_id = int(copied.id or 0)

            source_state = session.get(TaskStateRecord, session_id)
            session.add(
                TaskStateRecord(
                    session_id=new_id,
                    version=1,
                    status="idle",
                    goal=(
                        getattr(source_state, "goal", None)
                        or record.title
                    ),
                    constraints=list(
                        getattr(source_state, "constraints", None) or []
                    ),
                    decisions=list(
                        getattr(source_state, "decisions", None) or []
                    ),
                    plan=list(getattr(source_state, "plan", None) or []),
                    plan_approved=bool(
                        getattr(source_state, "plan_approved", False)
                    ),
                    goal_status=str(
                        getattr(source_state, "goal_status", "idle") or "idle"
                    ),
                    goal_rounds=int(
                        getattr(source_state, "goal_rounds", 0) or 0
                    ),
                    goal_max_rounds=int(
                        getattr(source_state, "goal_max_rounds", 10) or 10
                    ),
                    open_questions=[],
                    artifacts=list(
                        getattr(source_state, "artifacts", None) or []
                    ),
                    summary=getattr(source_state, "summary", None),
                    summary_covers_event_id=0,
                    last_event_id=last_event_id,
                    last_run_id=None,
                    parent_session_id=session_id,
                    forked_from_event_id=(
                        max(int(event.id or 0) for event in source_events)
                        if source_events
                        else None
                    ),
                )
            )
            session.commit()
            return _hydrate_session(session, record)

    def auto_title_session(self, session_id: str, title: str) -> bool:
        """首个问题到达时，把默认标题替换成问题摘要；用户已命名的不覆盖。"""
        cleaned = (title or "").strip()
        if not cleaned:
            return False
        with self._sf() as session:
            record = session.get(SessionRecord, session_id)
            if record is None:
                return False
            if (record.title or "").strip() not in DEFAULT_SESSION_TITLES:
                return False
            record.title = cleaned
            session.commit()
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
        skill_item_ids: Any = _SESSION_UNSET,
        mcp_server_ids: Any = _SESSION_UNSET,
        workspace_id: Any = _SESSION_UNSET,
        pinned: Any = _SESSION_UNSET,
        share_memory: Any = _SESSION_UNSET,
    ) -> SessionRecord | None:
        with self._sf() as session:
            record = session.get(SessionRecord, session_id)
            if record is None:
                return None
            old_workspace_id = record.workspace_id
            old_share_memory = bool(record.share_memory)
            if title is not _SESSION_UNSET:
                record.title = str(title)
            if model_provider_id is not _SESSION_UNSET:
                record.model_provider_id = model_provider_id or None
            if model_entry_id is not _SESSION_UNSET:
                record.model_entry_id = model_entry_id or None
            if permission_mode is not _SESSION_UNSET:
                record.permission_mode = str(permission_mode)
            if plan_approval is not _SESSION_UNSET:
                record.plan_approval = bool(plan_approval)
                if record.plan_approval:
                    task_state = session.get(TaskStateRecord, session_id)
                    if task_state is not None:
                        task_state.plan_approved = False
            if goal_mode is not _SESSION_UNSET:
                record.goal_mode = bool(goal_mode)
                task_state = session.get(TaskStateRecord, session_id)
                if task_state is not None:
                    task_state.goal_status = (
                        "running" if record.goal_mode else "idle"
                    )
                    if record.goal_mode:
                        task_state.goal_rounds = 0
            if goal_max_rounds is not _SESSION_UNSET:
                record.goal_max_rounds = max(
                    1, min(int(goal_max_rounds or 10), 100)
                )
            if project_aliases is not _SESSION_UNSET:
                aliases = [
                    str(item).strip()
                    for item in (project_aliases or [])
                    if str(item).strip()
                ]
                _save_session_payload(
                    session,
                    session_id,
                    {
                        "project_alias": aliases[0] if aliases else None,
                        "project_aliases": aliases,
                    },
                )
                setattr(record, "project_aliases", aliases)
                setattr(record, "project_alias", aliases[0] if aliases else None)
            elif project_alias is not _SESSION_UNSET:
                aliases = [str(project_alias)] if project_alias else []
                _save_session_payload(
                    session,
                    session_id,
                    {
                        "project_alias": aliases[0] if aliases else None,
                        "project_aliases": aliases,
                    },
                )
                setattr(record, "project_aliases", aliases)
                setattr(record, "project_alias", aliases[0] if aliases else None)
            if skill_item_ids is not _SESSION_UNSET:
                normalized_skills = [
                    str(item) for item in (skill_item_ids or [])
                ]
                _save_session_payload(
                    session,
                    session_id,
                    {"skill_item_ids": normalized_skills},
                )
                setattr(record, "skill_item_ids", normalized_skills)
            if mcp_server_ids is not _SESSION_UNSET:
                normalized_mcp = (
                    None
                    if mcp_server_ids is None
                    else [str(item) for item in mcp_server_ids]
                )
                _save_session_payload(
                    session,
                    session_id,
                    {"mcp_server_ids": normalized_mcp},
                )
                setattr(record, "mcp_server_ids", normalized_mcp)
            if workspace_id is not _SESSION_UNSET:
                record.workspace_id = workspace_id or None
            if share_memory is not _SESSION_UNSET:
                record.share_memory = bool(share_memory)
            if pinned is not _SESSION_UNSET:
                record.pinned = bool(pinned)
            session.commit()
            session.refresh(record)
            _hydrate_session(session, record)
            scope_changed = (
                old_workspace_id != record.workspace_id
                or old_share_memory != bool(record.share_memory)
            )
        if scope_changed:
            for item in {old_workspace_id, record.workspace_id}:
                if item:
                    self.bump_workspace_revision(item)
        return record

    def list_sessions(self, workspace_id: str | None = None) -> list[SessionRecord]:
        with self._sf() as session:
            activity = func.coalesce(
                SessionRecord.last_run_at, SessionRecord.created_at
            )
            stmt = select(SessionRecord).order_by(
                SessionRecord.pinned.desc(), activity.desc()
            )
            if workspace_id is not None:
                stmt = stmt.where(SessionRecord.workspace_id == workspace_id)
            return [
                _hydrate_session(session, record)
                for record in session.scalars(stmt)
            ]

    def mark_session_read(self, session_id: str) -> SessionRecord | None:
        with self._sf() as session:
            record = session.get(SessionRecord, session_id)
            if record is None:
                return None
            record.unread = False
            session.commit()
            session.refresh(record)
            _hydrate_session(session, record)
            return record

    def get_session(self, session_id: str) -> SessionRecord | None:
        with self._sf() as session:
            return _hydrate_session(
                session, session.get(SessionRecord, session_id)
            )

    def delete_session(self, session_id: str) -> bool:
        workspace_id = None
        with self._sf() as session:
            record = session.get(SessionRecord, session_id)
            if record is None:
                return False
            delete_payload(
                session, "sessions", session_id, _SESSION_RESOURCE_NAMESPACE
            )
            workspace_id = record.workspace_id
            sources = list(
                session.scalars(
                    select(MemorySourceRecord).where(
                        MemorySourceRecord.source_session_id == session_id
                    )
                )
            )
            touched_entries: set[str] = set()
            for source in sources:
                source.readable = False
                touched_entries.add(source.revision_id)
            for revision_id in touched_entries:
                revision = session.get(MemoryRevisionRecord, revision_id)
                if revision is None:
                    continue
                entry = session.get(MemoryEntryRecord, revision.entry_id)
                if entry is None:
                    continue
                has_readable = session.scalar(
                    select(func.count(MemorySourceRecord.id)).where(
                        MemorySourceRecord.revision_id == revision_id,
                        MemorySourceRecord.readable.is_(True),
                    )
                )
                if (
                    not has_readable
                    and revision.origin == "auto"
                    and entry.current_revision_id == revision_id
                ):
                    entry.status = "forgotten"
                    entry.updated_at = _now()
            session.execute(
                delete(CapabilityLeaseRecord).where(
                    CapabilityLeaseRecord.session_id == session_id
                )
            )
            session.delete(record)
            session.commit()
        if workspace_id:
            self.bump_workspace_revision(workspace_id)
        return True

    def replace_last_turn(
        self, session_id: str, message_id: int, content: str
    ) -> Any:
        """删除最后一条用户消息及其后续轮次，用新内容重新创建 Run。"""
        with self._sf() as session:
            messages = list(
                session.scalars(
                    select(MessageRecord)
                    .where(MessageRecord.session_id == session_id)
                    .order_by(MessageRecord.id)
                )
            )
            user_messages = [message for message in messages if message.role == "user"]
            if not user_messages or user_messages[-1].id != message_id:
                raise ValueError("只能编辑最后一条用户消息")
            runs = list(
                session.scalars(
                    select(RunRecord)
                    .where(RunRecord.session_id == session_id)
                    .order_by(RunRecord.created_at)
                )
            )
            if any(
                run.status
                in ("queued", "running", "waiting_approval", "waiting_client_tool")
                for run in runs
            ):
                raise ValueError("会话还有运行中的任务，请先停止会话")
            target_run = next(
                (run for run in runs if run.question_message_id == message_id),
                None,
            )
            if target_run is None:
                raise ValueError("这条消息没有可替换的运行记录")
            target = next(
                message for message in messages if message.id == message_id
            )
            attachment_ids = list(getattr(target, "attachment_ids", None) or [])
            agent_version_id = target_run.agent_version_id
            run_ids = {
                run.id
                for run in runs
                if run.id == target_run.id
                or (
                    run.created_at is not None
                    and target_run.created_at is not None
                    and run.created_at >= target_run.created_at
                )
            }
            events = list(
                session.scalars(
                    select(SessionEventRecord)
                    .where(SessionEventRecord.session_id == session_id)
                    .order_by(SessionEventRecord.id)
                )
            )
            boundary_event_id = next(
                (
                    event.id
                    for event in events
                    if event.kind == "message"
                    and event.role == "user"
                    and (event.payload or {}).get("message_id") == message_id
                ),
                None,
            )
            if boundary_event_id is None:
                boundary_event_id = min(
                    (event.id for event in events if event.run_id in run_ids),
                    default=None,
                )
            if boundary_event_id is not None:
                run_ids.update(
                    event.run_id
                    for event in events
                    if event.run_id and event.id >= boundary_event_id
                )
            for event in events:
                payload = event.payload or {}
                covered = int(payload.get("covers_through_event_id") or 0)
                if (
                    event.run_id in run_ids
                    or (
                        event.kind == "message"
                        and payload.get("message_id") == message_id
                    )
                    or (
                        event.kind == "compaction"
                        and boundary_event_id is not None
                        and covered >= boundary_event_id
                    )
                ):
                    session.delete(event)
            injections = list(
                session.scalars(
                    select(RunInjectionRecord).where(
                        or_(
                            RunInjectionRecord.run_id.in_(run_ids),
                            RunInjectionRecord.source_run_id.in_(run_ids),
                        )
                    )
                )
            ) if run_ids else []
            for injection in injections:
                session.delete(injection)
            for run in runs:
                if run.id in run_ids:
                    session.delete(run)
            for message in messages:
                if message.id >= message_id:
                    session.delete(message)
            session.commit()

        return self.create_run(
            session_id,
            content,
            agent_version_id=agent_version_id,
            attachment_ids=attachment_ids,
        )

    # ---------- attachments ----------

    def create_attachment(
        self,
        *,
        session_id: str,
        filename: str,
        content_type: str | None,
        size: int,
        storage_path: str | None,
        text_content: str | None,
    ) -> AttachmentRecord:
        with self._sf() as session:
            record = AttachmentRecord(
                id=str(uuid.uuid4()),
                session_id=session_id,
                filename=filename,
                content_type=content_type,
                size=size,
                storage_path=storage_path,
                text_content=text_content,
            )
            session.add(record)
            session.commit()
            session.refresh(record)
            return record

    def get_attachment(self, attachment_id: str) -> AttachmentRecord | None:
        with self._sf() as session:
            return session.get(AttachmentRecord, attachment_id)

    def list_session_attachments(self, session_id: str) -> list[AttachmentRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(AttachmentRecord)
                    .where(AttachmentRecord.session_id == session_id)
                    .order_by(AttachmentRecord.created_at)
                )
            )

    def list_attachments_by_ids(self, attachment_ids: list[str]) -> list[AttachmentRecord]:
        if not attachment_ids:
            return []
        with self._sf() as session:
            records = list(
                session.scalars(
                    select(AttachmentRecord).where(
                        AttachmentRecord.id.in_(attachment_ids)
                    )
                )
            )
            by_id = {record.id: record for record in records}
            return [by_id[item] for item in attachment_ids if item in by_id]

    def delete_attachment(self, attachment_id: str) -> bool:
        with self._sf() as session:
            record = session.get(AttachmentRecord, attachment_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True


    # ---------- messages ----------

    def add_message(
        self,
        session_id: str,
        role: str,
        content: str,
        attachment_ids: list[str] | None = None,
        *,
        run_id: str | None = None,
    ) -> MessageRecord:
        with self._sf() as session:
            record = MessageRecord(
                session_id=session_id,
                role=role,
                content=content,
                attachment_ids=list(attachment_ids or []),
            )
            session.add(record)
            session.flush()
            self._append_session_event(
                session,
                session_id=session_id,
                run_id=run_id,
                kind="message",
                role=role,
                content=content,
                payload={"message_id": record.id},
            )
            session.commit()
            return record

    def list_messages(self, session_id: str) -> list[MessageRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(MessageRecord)
                    .where(MessageRecord.session_id == session_id)
                    .order_by(MessageRecord.id)
                )
            )

    def list_messages_before(self, session_id: str, message_id: int | None) -> list[MessageRecord]:
        with self._sf() as session:
            query = select(MessageRecord).where(MessageRecord.session_id == session_id)
            if message_id is not None:
                query = query.where(MessageRecord.id < message_id)
            return list(session.scalars(query.order_by(MessageRecord.id)))

    def get_message(self, session_id: str, message_id: int) -> MessageRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(MessageRecord).where(
                    MessageRecord.id == message_id,
                    MessageRecord.session_id == session_id,
                )
            )

    def assistant_message_run_ids(self, session_id: str) -> dict[int, str]:
        """从会话事件还原助手消息对应的 run，用于回显该次回答的用量。"""
        with self._sf() as session:
            rows = session.execute(
                select(SessionEventRecord.run_id, SessionEventRecord.payload)
                .where(
                    SessionEventRecord.session_id == session_id,
                    SessionEventRecord.kind == "message",
                    SessionEventRecord.role == "assistant",
                    SessionEventRecord.run_id.is_not(None),
                )
                .order_by(SessionEventRecord.id)
            )
            result: dict[int, str] = {}
            for run_id, payload in rows:
                raw_id = (payload or {}).get("message_id")
                try:
                    result[int(raw_id)] = str(run_id)
                except (TypeError, ValueError):
                    continue
            return result

    def list_message_feedback(self, session_id: str) -> list[MessageFeedbackRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(MessageFeedbackRecord).where(
                        MessageFeedbackRecord.session_id == session_id
                    )
                )
            )

    def upsert_message_feedback(
        self,
        *,
        session_id: str,
        message_id: int,
        run_id: str | None,
        rating: str,
        reasons: list[str],
        comment: str | None,
    ) -> MessageFeedbackRecord:
        with self._sf() as session:
            record = session.scalar(
                select(MessageFeedbackRecord).where(
                    MessageFeedbackRecord.message_id == message_id
                )
            )
            if record is None:
                record = MessageFeedbackRecord(
                    session_id=session_id,
                    message_id=message_id,
                    run_id=run_id,
                    rating=rating,
                    reasons=list(reasons),
                    comment=comment,
                )
                session.add(record)
            else:
                record.run_id = run_id
                record.rating = rating
                record.reasons = list(reasons)
                record.comment = comment
                record.updated_at = _now()
            session.commit()
            session.refresh(record)
            return record

    def delete_message_feedback(self, session_id: str, message_id: int) -> bool:
        with self._sf() as session:
            record = session.scalar(
                select(MessageFeedbackRecord).where(
                    MessageFeedbackRecord.session_id == session_id,
                    MessageFeedbackRecord.message_id == message_id,
                )
            )
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    # ---------- session events (append-only context facts) ----------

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
    ) -> SessionEventRecord:
        with self._sf() as session:
            record = self._append_session_event(
                session,
                session_id=session_id,
                kind=kind,
                role=role,
                content=content,
                run_id=run_id,
                call_id=call_id,
                tool_name=tool_name,
                payload=payload,
            )
            session.commit()
            session.refresh(record)
            return record

    def _append_session_event(
        self,
        session: Session,
        *,
        session_id: str,
        kind: str,
        role: str,
        content: str = "",
        run_id: str | None = None,
        call_id: str | None = None,
        tool_name: str | None = None,
        payload: dict[str, Any] | None = None,
    ) -> SessionEventRecord:
        if call_id is not None:
            run_filter = (
                SessionEventRecord.run_id.is_(None)
                if run_id is None
                else SessionEventRecord.run_id == run_id
            )
            existing = session.scalar(
                select(SessionEventRecord).where(
                    run_filter,
                    SessionEventRecord.kind == kind,
                    SessionEventRecord.call_id == call_id,
                )
            )
            if existing is not None:
                return existing
        record = SessionEventRecord(
            session_id=session_id,
            run_id=run_id,
            kind=kind,
            role=role,
            content=content,
            call_id=call_id,
            tool_name=tool_name,
            payload=dict(payload or {}),
        )
        session.add(record)
        session.flush()
        return record

    def list_session_events(
        self,
        session_id: str,
        *,
        before_run_id: str | None = None,
        after_id: int | None = None,
        limit: int | None = None,
    ) -> list[SessionEventRecord]:
        with self._sf() as session:
            stmt = select(SessionEventRecord).where(
                SessionEventRecord.session_id == session_id
            )
            if before_run_id is not None:
                stmt = stmt.where(
                    (SessionEventRecord.run_id.is_(None))
                    | (SessionEventRecord.run_id != before_run_id)
                )
            if after_id is not None:
                stmt = stmt.where(SessionEventRecord.id > after_id)
            if limit is not None:
                records = list(
                    session.scalars(
                        stmt.order_by(SessionEventRecord.id.desc()).limit(limit)
                    )
                )
                records.reverse()
                return records
            return list(session.scalars(stmt.order_by(SessionEventRecord.id)))

    def latest_compaction_event(self, session_id: str) -> SessionEventRecord | None:
        with self._sf() as session:
            return session.scalar(
                select(SessionEventRecord)
                .where(
                    SessionEventRecord.session_id == session_id,
                    SessionEventRecord.kind == "compaction",
                )
                .order_by(SessionEventRecord.id.desc())
                .limit(1)
            )

    def backfill_session_events(self) -> int:
        """把旧版 messages 回填为会话事件；只处理还没有任何事件的会话。"""
        with self._sf() as session:
            migrated = set(
                session.scalars(select(SessionEventRecord.session_id).distinct())
            )
            messages = list(
                session.scalars(select(MessageRecord).order_by(MessageRecord.id))
            )
            count = 0
            for message in messages:
                if message.session_id in migrated:
                    continue
                self._append_session_event(
                    session,
                    session_id=message.session_id,
                    kind="message",
                    role=message.role,
                    content=message.content,
                    run_id=None,
                    call_id=f"backfill:{message.id}",
                    payload={
                        "message_id": message.id,
                        "attachment_ids": list(message.attachment_ids or []),
                        "backfilled": True,
                    },
                )
                count += 1
            session.commit()
            return count

    def search_session_events(
        self,
        session_id: str,
        query: str,
        *,
        limit: int = 5,
        exclude_run_id: str | None = None,
    ) -> list[dict[str, Any]]:
        terms = _search_terms(query)
        if not terms:
            return []
        records = self.list_session_events(session_id, limit=3000)
        scored: list[tuple[float, SessionEventRecord]] = []
        for record in records:
            if record.kind == "compaction":
                continue
            if _is_search_tool_event(record):
                # 检索调用与检索结果本身都含查询词，再次当候选会造成自回声
                continue
            if exclude_run_id is not None and record.run_id == exclude_run_id:
                continue
            content = record.content or ""
            if not content.strip():
                continue
            lowered = content.lower()
            counts = [lowered.count(term) for term in terms]
            matched_terms = sum(1 for count in counts if count)
            if not matched_terms:
                continue
            weighted = sum(min(count, 8) for count in counts)
            # 长工具输出不能仅凭出现次数压过短消息，按内容长度做归一化
            score = round(
                (weighted + matched_terms * 2) * 1000 / (1000 + len(content)),
                4,
            )
            scored.append((score, record))
        scored.sort(key=lambda item: (-item[0], -item[1].id))
        results: list[dict[str, Any]] = []
        for score, record in scored[: max(1, min(limit, 10))]:
            results.append(
                {
                    "event_id": record.id,
                    "run_id": record.run_id,
                    "kind": record.kind,
                    "role": record.role,
                    "tool_name": record.tool_name,
                    "ref": (record.payload or {}).get("ref"),
                    "score": score,
                    "snippet": _snippet(record.content or "", terms, limit=400),
                    "created_at": record.created_at.isoformat()
                    if record.created_at
                    else None,
                }
            )
        return results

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
    ) -> ContextRefRecord:
        with self._sf() as session:
            record = session.get(ContextRefRecord, ref_id)
            if record is None:
                record = ContextRefRecord(id=ref_id, session_id=session_id)
                session.add(record)
            record.run_id = run_id
            record.kind = kind
            record.label = label
            record.preview = preview
            record.size_bytes = size_bytes
            record.stored_bytes = stored_bytes
            record.storage_path = storage_path
            record.expires_at = expires_at
            session.commit()
            session.refresh(record)
            return record

    def get_context_ref(self, ref_id: str) -> ContextRefRecord | None:
        with self._sf() as session:
            return session.get(ContextRefRecord, ref_id)

    def list_session_context_refs(self, session_id: str) -> list[ContextRefRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ContextRefRecord)
                    .where(ContextRefRecord.session_id == session_id)
                    .order_by(ContextRefRecord.created_at)
                )
            )

    def list_expired_context_refs(
        self, *, now: datetime | None = None, limit: int = 500
    ) -> list[ContextRefRecord]:
        threshold = now or _now()
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ContextRefRecord)
                    .where(
                        ContextRefRecord.expires_at.is_not(None),
                        ContextRefRecord.expires_at <= threshold,
                    )
                    .order_by(ContextRefRecord.expires_at)
                    .limit(limit)
                )
            )

    def context_ref_total_bytes(self) -> int:
        with self._sf() as session:
            return int(
                session.scalar(
                    select(func.coalesce(func.sum(ContextRefRecord.size_bytes), 0))
                )
                or 0
            )

    def list_oldest_context_refs(self, *, limit: int = 200) -> list[ContextRefRecord]:
        with self._sf() as session:
            return list(
                session.scalars(
                    select(ContextRefRecord)
                    .order_by(ContextRefRecord.created_at)
                    .limit(limit)
                )
            )

    def delete_context_ref(self, ref_id: str) -> bool:
        with self._sf() as session:
            record = session.get(ContextRefRecord, ref_id)
            if record is None:
                return False
            session.delete(record)
            session.commit()
            return True

    def redact_expired_tool_results(
        self, *, cutoff: datetime, limit: int = 500
    ) -> int:
        """工具结果原文超过保留期后只保留占位与元数据，用户/助手消息不动。"""
        workspace_ids: set[str] = set()
        with self._sf() as session:
            records = list(
                session.scalars(
                    select(SessionEventRecord)
                    .where(
                        SessionEventRecord.kind == "tool_result",
                        SessionEventRecord.created_at <= cutoff,
                    )
                    .order_by(SessionEventRecord.id)
                    .limit(limit)
                )
            )
            redacted = 0
            session_ids: set[str] = set()
            for record in records:
                payload = dict(record.payload or {})
                if payload.get("retention_expired"):
                    continue
                payload["retention_expired"] = True
                payload.pop("ref", None)
                record.payload = payload
                record.content = "[工具结果原文已超过保留期并被清理]"
                session_ids.add(record.session_id)
                redacted += 1
            if session_ids:
                workspace_ids = {
                    item
                    for item in session.scalars(
                        select(SessionRecord.workspace_id).where(
                            SessionRecord.id.in_(session_ids),
                            SessionRecord.workspace_id.is_not(None),
                        )
                    )
                    if item
                }
            session.commit()
        for workspace_id in workspace_ids:
            self.bump_workspace_revision(workspace_id)
        return redacted

