"""任务级工作记忆：TaskState 的构建、重建与渲染。

TaskState 是 session_events 的可重建物化视图，不替代事件日志。
deterministic reducer 从工具事件、审批和用户约束中提取 decisions/artifacts。
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

DECISION_LIMIT = 50
CONSTRAINT_LIMIT = 30
ARTIFACT_LIMIT = 100
TOOL_OUTPUT_ARTIFACT_BYTES = 20_000

CONSTRAINT_PATTERN = re.compile(
    r"(不要|(?<!能)不能|禁止|必须|只读|不许|别动|不要修改|先备份|先只读)"
)
DECISION_PATTERN = re.compile(
    r"(选择|决定|改用|采用|就用|按.+来|方案\s*[A-Z一二三四五])"
)
QUESTION_PATTERN = re.compile(r"(能不能|可不可以|是否|要不要|吗\s*[？?]?$)")
SHELL_TOOLS = {"run_shell", "run_command", "workspace_shell"}

STATUS_MAP = {
    "queued": "queued",
    "running": "running",
    "waiting_approval": "waiting_approval",
    "waiting_client_tool": "waiting_user",
    "succeeded": "done",
    "failed": "failed",
    "cancelled": "idle",
    "interjected": "running",
}

TERMINAL_STATUSES = {"done", "failed", "idle"}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _norm(text: Any) -> str:
    return " ".join(str(text or "").lower().split())


def _event_ref(event: Any) -> int:
    return int(
        getattr(event, "id", 0)
        or getattr(event, "seq", 0)
        or 0
    )


def _stable_id(run_id: str, event_id: int, kind: str, key: str) -> str:
    raw = f"{run_id}:{event_id}:{kind}:{key}".encode("utf-8")
    return hashlib.sha1(raw).hexdigest()[:16]


def _item_key(item: Any) -> str:
    if isinstance(item, dict):
        return str(
            item.get("key")
            or _norm(
                item.get("text")
                or item.get("label")
                or item.get("ref")
                or item.get("summary")
            )
        )
    return _norm(item)


def _normalize_item(
    item: Any,
    *,
    run_id: str,
    event_id: int,
    kind: str,
) -> dict[str, Any] | None:
    if not isinstance(item, dict):
        text = str(item or "").strip()
        if not text:
            return None
        item = {"text": text}
    normalized = dict(item)
    key = _item_key(normalized)
    if not key:
        return None
    normalized["key"] = key
    normalized.setdefault("source", "auto")
    normalized.setdefault("source_run_id", run_id)
    normalized.setdefault("source_event_id", event_id)
    normalized.setdefault(
        "id", _stable_id(run_id, event_id, kind, key)
    )
    normalized.setdefault("created_at", _now_iso())
    return normalized


def _item_priority(item: dict[str, Any]) -> int:
    if item.get("source") == "manual":
        return 5
    return {
        "decision": 4,
        "fact": 4,
        "constraint": 4,
        "approval": 2,
        "artifact": 2,
    }.get(str(item.get("kind") or ""), 1)


def _select_items(items: list[dict[str, Any]], limit: int) -> list[dict[str, Any]]:
    if len(items) <= limit:
        return items
    keep = sorted(
        range(len(items)),
        key=lambda index: (
            _item_priority(items[index]),
            str(items[index].get("created_at") or ""),
        ),
        reverse=True,
    )[:limit]
    return [items[index] for index in sorted(keep)]


def _merge_items(
    existing: list[Any],
    incoming: list[Any],
    *,
    limit: int,
    run_id: str,
    event_id: int,
    kind: str,
) -> list[dict[str, Any]]:
    index: dict[str, dict[str, Any]] = {}
    for raw in existing or []:
        item = _normalize_item(
            raw, run_id=run_id, event_id=event_id, kind=kind
        )
        if item is not None:
            index[item["key"]] = item
    for raw in incoming or []:
        item = _normalize_item(
            raw, run_id=run_id, event_id=event_id, kind=kind
        )
        if item is None:
            continue
        previous = index.get(item["key"])
        if previous is None:
            index[item["key"]] = item
            continue
        if previous.get("source") == "manual":
            continue
        # 同一结论重复出现时更新来源和内容，不新增重复项。
        for key, value in item.items():
            if key not in {"id", "created_at"}:
                previous[key] = value
        previous["last_seen_run_id"] = run_id
    return _select_items(list(index.values()), limit)


def _merge_texts(
    existing: list[Any],
    incoming: list[Any],
    *,
    limit: int,
) -> list[str]:
    seen: set[str] = set()
    result: list[str] = []
    for raw in list(existing or []) + list(incoming or []):
        text = (
            str(raw.get("text") or "") if isinstance(raw, dict) else str(raw or "")
        ).strip()
        key = _norm(text)
        if not key or key in seen:
            continue
        seen.add(key)
        result.append(text[:300])
    return result[-limit:]


def _parse_arguments(event: Any) -> dict[str, Any]:
    payload = getattr(event, "payload", None) or {}
    raw = payload.get("arguments")
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}
    calls = payload.get("tool_calls")
    if isinstance(calls, list) and calls:
        function = (calls[0] or {}).get("function") or {}
        raw = function.get("arguments")
        if isinstance(raw, str):
            try:
                parsed = json.loads(raw)
                return parsed if isinstance(parsed, dict) else {}
            except Exception:
                return {}
    return {}


def _artifact(
    *,
    run_id: str,
    event_id: int,
    artifact_type: str,
    label: str,
    server: str | None = None,
    path: str | None = None,
    ref: str | None = None,
) -> dict[str, Any]:
    return {
        "id": _stable_id(run_id, event_id, "artifact", f"{artifact_type}:{label}:{ref or ''}"),
        "type": artifact_type,
        "label": label[:300],
        "server": server or None,
        "path": path or None,
        "ref": ref or None,
        "source": "auto",
        "source_run_id": run_id,
        "source_event_id": event_id,
        "created_at": _now_iso(),
    }


def _tool_artifacts(
    name: str,
    arguments: dict[str, Any],
    payload: dict[str, Any],
    *,
    run_id: str,
    event_id: int,
) -> list[dict[str, Any]]:
    if not payload.get("ok", True):
        return []
    path = str(arguments.get("path") or arguments.get("file") or "").strip()
    host = str(arguments.get("host") or arguments.get("server") or "").strip()
    workspace = bool(name.startswith("workspace_"))
    server = host or ("local" if workspace else "")
    artifacts: list[dict[str, Any]] = []
    if name in {"workspace_write", "remote_file_write"}:
        if path:
            artifacts.append(
                _artifact(
                    run_id=run_id,
                    event_id=event_id,
                    artifact_type="file",
                    label=path,
                    server=server,
                    path=path,
                )
            )
    elif name == "remote_file_delete":
        if path:
            artifacts.append(
                _artifact(
                    run_id=run_id,
                    event_id=event_id,
                    artifact_type="file_delete",
                    label=path,
                    server=server,
                    path=path,
                )
            )
    elif name == "file_backup_create":
        if path:
            artifacts.append(
                _artifact(
                    run_id=run_id,
                    event_id=event_id,
                    artifact_type="backup",
                    label=path,
                    server=server,
                    path=path,
                    ref=str(payload.get("ref") or "") or None,
                )
            )
    elif name in {"file_backup_restore", "file_backup_delete"}:
        if path:
            artifacts.append(
                _artifact(
                    run_id=run_id,
                    event_id=event_id,
                    artifact_type=name.replace("file_backup_", "backup_"),
                    label=path,
                    server=server,
                    path=path,
                )
            )
    elif name == "wiki_note_add":
        page = str(arguments.get("page_id") or "").strip()
        if page:
            artifacts.append(
                _artifact(
                    run_id=run_id,
                    event_id=event_id,
                    artifact_type="wiki",
                    label=f"Wiki 备注 · {page}",
                    ref=page,
                )
            )
    elif name == "wiki_refresh":
        server_id = str(arguments.get("server_id") or "").strip()
        artifacts.append(
            _artifact(
                run_id=run_id,
                event_id=event_id,
                artifact_type="wiki",
                label=f"Wiki 刷新 · {server_id or '全部'}",
                server=server_id or None,
            )
        )
    elif name == "propose_batch_change":
        title = str(arguments.get("title") or "批量变更计划").strip()
        servers = arguments.get("servers") or []
        artifacts.append(
            _artifact(
                run_id=run_id,
                event_id=event_id,
                artifact_type="change",
                label=title,
                server=", ".join(str(item) for item in servers) or None,
            )
        )
    elif name in {"config_apply", "config_plan"}:
        label = str(
            arguments.get("title")
            or arguments.get("path")
            or arguments.get("name")
            or name
        ).strip()
        artifacts.append(
            _artifact(
                run_id=run_id,
                event_id=event_id,
                artifact_type="config",
                label=label,
            )
        )
    ref = str(payload.get("ref") or "").strip()
    size = int(payload.get("size_bytes") or 0)
    if ref and size >= TOOL_OUTPUT_ARTIFACT_BYTES:
        artifacts.append(
            _artifact(
                run_id=run_id,
                event_id=event_id,
                artifact_type="tool_output",
                label=f"{name} 输出",
                ref=ref,
            )
        )
    return artifacts


def _user_signals(
    question: str,
    *,
    run_id: str,
    event_id: int,
) -> tuple[list[str], list[dict[str, Any]]]:
    constraints: list[str] = []
    decisions: list[dict[str, Any]] = []
    text = " ".join(str(question or "").split())
    for sentence in re.split(r"[。！？!?；;\n]", text)[:8]:
        sentence = sentence.strip()
        if len(sentence) < 4 or len(sentence) > 220:
            continue
        if QUESTION_PATTERN.search(sentence):
            continue
        if CONSTRAINT_PATTERN.search(sentence):
            constraints.append(sentence)
        elif DECISION_PATTERN.search(sentence):
            decisions.append(
                {
                    "kind": "decision",
                    "text": sentence,
                    "source": "auto",
                    "source_run_id": run_id,
                    "source_event_id": event_id,
                    "created_at": _now_iso(),
                }
            )
    return constraints[:2], decisions[:2]


def _reduce_run(
    repo: Any,
    run: Any,
    *,
    approvals: list[Any] | None = None,
) -> tuple[list[str], list[dict[str, Any]], list[dict[str, Any]]]:
    run_id = str(getattr(run, "id", "") or "")
    events = repo.list_events(run_id) if run_id else []
    approval_map = {
        str(getattr(item, "id", "")): item
        for item in (approvals or [])
    }
    calls: dict[str, tuple[str, dict[str, Any]]] = {}
    for event in events:
        if getattr(event, "kind", "") != "tool_call":
            continue
        payload = getattr(event, "payload", None) or {}
        call_id = str(payload.get("id") or payload.get("call_id") or "")
        name = str(payload.get("name") or "")
        if call_id and name:
            calls[call_id] = (name, _parse_arguments(event))

    constraints: list[str] = []
    decisions: list[dict[str, Any]] = []
    artifacts: list[dict[str, Any]] = []
    shell_approvals = 0
    for event in events:
        kind = str(getattr(event, "kind", "") or "")
        payload = getattr(event, "payload", None) or {}
        event_id = _event_ref(event)
        if kind == "approval_decided":
            decision = str(payload.get("decision") or "")
            approval = approval_map.get(str(payload.get("approval_id") or ""))
            tool = str(getattr(approval, "tool_name", "") or "工具")
            if tool in SHELL_TOOLS:
                # Shell 命令太多，逐条记会淹没用户决策；按运行聚合。
                shell_approvals += 1
                continue
            summary = str(getattr(approval, "summary", "") or "").strip()
            text = (
                f"审批通过：{tool}"
                if decision == "approved"
                else f"审批拒绝：{tool}"
            )
            if summary:
                text += f"（{summary[:120]}）"
            decisions.append(
                {
                    "kind": "approval",
                    "text": text,
                    "source": "auto",
                    "source_run_id": run_id,
                    "source_event_id": event_id,
                    "created_at": _now_iso(),
                }
            )
        elif kind == "lease_created":
            label = str(payload.get("label") or payload.get("tool") or "操作")
            minutes = payload.get("minutes")
            decisions.append(
                {
                    "kind": "approval",
                    "text": f"授权租约：{label[:120]}（{minutes} 分钟）",
                    "source": "auto",
                    "source_run_id": run_id,
                    "source_event_id": event_id,
                    "created_at": _now_iso(),
                }
            )
        elif kind == "tool_result":
            call_id = str(payload.get("id") or payload.get("call_id") or "")
            name = str(payload.get("name") or "")
            if not name and call_id in calls:
                name = calls[call_id][0]
            arguments = calls.get(call_id, (name, {}))[1]
            artifacts.extend(
                _tool_artifacts(
                    name,
                    arguments,
                    payload,
                    run_id=run_id,
                    event_id=event_id,
                )
            )
            for item in payload.get("artifacts") or []:
                if isinstance(item, dict):
                    artifacts.append(
                        {
                            **item,
                            "source": "auto",
                            "source_run_id": run_id,
                            "source_event_id": event_id,
                        }
                    )
            for item in payload.get("decisions") or []:
                if isinstance(item, dict):
                    decisions.append(
                        {
                            **item,
                            "source": "auto",
                            "source_run_id": run_id,
                            "source_event_id": event_id,
                        }
                    )
            if name == "propose_batch_change" and payload.get("ok", True):
                title = str(arguments.get("title") or "批量变更计划").strip()
                decisions.append(
                    {
                        "kind": "decision",
                        "text": f"已创建批量变更计划：{title}",
                        "source": "auto",
                        "source_run_id": run_id,
                        "source_event_id": event_id,
                        "created_at": _now_iso(),
                    }
                )

    if shell_approvals:
        decisions.append(
            {
                "kind": "approval",
                "text": f"本轮批准了 {shell_approvals} 个 Shell 命令",
                "source": "auto",
                "source_run_id": run_id,
                "source_event_id": 0,
                "created_at": _now_iso(),
            }
        )

    question = str(getattr(run, "question", "") or "")
    if question:
        user_constraints, user_decisions = _user_signals(
            question,
            run_id=run_id,
            event_id=0,
        )
        constraints.extend(user_constraints)
        decisions.extend(user_decisions)
    return constraints, decisions, artifacts


@dataclass
class TaskState:
    session_id: str
    version: int = 1
    status: str = "idle"
    goal: str = ""
    constraints: list[Any] = field(default_factory=list)
    decisions: list[Any] = field(default_factory=list)
    plan: list[Any] = field(default_factory=list)
    plan_approved: bool = False
    goal_status: str = "idle"
    goal_rounds: int = 0
    goal_max_rounds: int = 10
    open_questions: list[Any] = field(default_factory=list)
    artifacts: list[Any] = field(default_factory=list)
    summary: str = ""
    summary_covers_event_id: int = 0
    last_event_id: int = 0
    last_run_id: str | None = None
    parent_session_id: str | None = None
    forked_from_event_id: int | None = None

    @classmethod
    def from_record(cls, record: Any) -> "TaskState":
        return cls(
            session_id=str(record.session_id),
            version=int(getattr(record, "version", 1) or 1),
            status=str(getattr(record, "status", "idle") or "idle"),
            goal=str(getattr(record, "goal", "") or ""),
            constraints=list(getattr(record, "constraints", None) or []),
            decisions=list(getattr(record, "decisions", None) or []),
            plan=list(getattr(record, "plan", None) or []),
            plan_approved=bool(getattr(record, "plan_approved", False)),
            goal_status=str(getattr(record, "goal_status", "idle") or "idle"),
            goal_rounds=int(getattr(record, "goal_rounds", 0) or 0),
            goal_max_rounds=int(getattr(record, "goal_max_rounds", 10) or 10),
            open_questions=list(getattr(record, "open_questions", None) or []),
            artifacts=list(getattr(record, "artifacts", None) or []),
            summary=str(getattr(record, "summary", "") or ""),
            summary_covers_event_id=int(
                getattr(record, "summary_covers_event_id", 0) or 0
            ),
            last_event_id=int(getattr(record, "last_event_id", 0) or 0),
            last_run_id=getattr(record, "last_run_id", None),
            parent_session_id=getattr(record, "parent_session_id", None),
            forked_from_event_id=getattr(record, "forked_from_event_id", None),
        )

    def as_fields(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "goal": self.goal or None,
            "constraints": self.constraints,
            "decisions": self.decisions,
            "plan": self.plan,
            "plan_approved": self.plan_approved,
            "goal_status": self.goal_status,
            "goal_rounds": self.goal_rounds,
            "goal_max_rounds": self.goal_max_rounds,
            "open_questions": self.open_questions,
            "artifacts": self.artifacts,
            "summary": self.summary or None,
            "summary_covers_event_id": self.summary_covers_event_id,
            "last_event_id": self.last_event_id,
            "last_run_id": self.last_run_id,
            "parent_session_id": self.parent_session_id,
            "forked_from_event_id": self.forked_from_event_id,
        }

    def as_dict(self) -> dict[str, Any]:
        return {
            "session_id": self.session_id,
            "version": self.version,
            **self.as_fields(),
        }


def _latest_compaction(events: list[Any]) -> Any | None:
    return next(
        (event for event in reversed(events) if getattr(event, "kind", "") == "compaction"),
        None,
    )


def _latest_plan(repo: Any, session_id: str, runs: list[Any]) -> list[Any]:
    for run in reversed(runs):
        try:
            events = repo.list_events(run.id)
        except Exception:
            continue
        for event in reversed(events):
            if getattr(event, "kind", "") != "plan_updated":
                continue
            items = (getattr(event, "payload", None) or {}).get("items")
            if isinstance(items, list):
                return list(items)
    return []


def _pending_questions(repo: Any, last_run_id: str | None) -> list[Any]:
    if not last_run_id:
        return []
    try:
        approvals = repo.list_approvals(last_run_id)
    except Exception:
        return []
    return [
        {
            "type": "approval",
            "id": approval.id,
            "tool": getattr(approval, "tool_name", ""),
            "summary": getattr(approval, "summary", ""),
        }
        for approval in approvals
        if getattr(approval, "status", "") == "pending"
    ]


def _build_from_events(
    repo: Any,
    session_id: str,
    *,
    preserve: TaskState | None = None,
) -> TaskState:
    session = repo.get_session(session_id)
    events = repo.list_session_events(session_id)
    runs = repo.list_runs(session_id)
    latest_event_id = max(
        (int(getattr(event, "id", 0) or 0) for event in events), default=0
    )
    compaction = _latest_compaction(events)
    summary = str(getattr(compaction, "content", "") or "") if compaction else ""
    coverage = (
        int(((getattr(compaction, "payload", None) or {}).get(
            "covers_through_event_id"
        ) or 0))
        if compaction
        else 0
    )
    last_run = runs[-1] if runs else None
    last_run_id = getattr(last_run, "id", None) if last_run else None
    manual_decisions = [
        item
        for item in (preserve.decisions if preserve else [])
        if isinstance(item, dict) and item.get("source") == "manual"
    ]
    manual_artifacts = [
        item
        for item in (preserve.artifacts if preserve else [])
        if isinstance(item, dict) and item.get("source") == "manual"
    ]
    reduced_constraints: list[str] = []
    reduced_decisions: list[dict[str, Any]] = []
    reduced_artifacts: list[dict[str, Any]] = []
    for existing_run in runs:
        try:
            approvals = repo.list_approvals(existing_run.id)
        except Exception:
            approvals = []
        run_constraints, run_decisions, run_artifacts = _reduce_run(
            repo, existing_run, approvals=approvals
        )
        reduced_constraints = _merge_texts(
            reduced_constraints, run_constraints, limit=CONSTRAINT_LIMIT
        )
        reduced_decisions = _merge_items(
            reduced_decisions,
            run_decisions,
            limit=DECISION_LIMIT,
            run_id=str(existing_run.id),
            event_id=0,
            kind="decision",
        )
        reduced_artifacts = _merge_items(
            reduced_artifacts,
            run_artifacts,
            limit=ARTIFACT_LIMIT,
            run_id=str(existing_run.id),
            event_id=0,
            kind="artifact",
        )
    goal = str(getattr(session, "title", "") or "").strip() if session else ""
    if not goal or goal in {"新的运维会话", "新的任务"}:
        first_user = next(
            (
                event
                for event in events
                if getattr(event, "kind", "") == "message"
                and getattr(event, "role", "") == "user"
                and str(getattr(event, "content", "") or "").strip()
            ),
            None,
        )
        if first_user is not None:
            goal = " ".join(str(first_user.content).split())[:200]
    base = preserve or TaskState(session_id=session_id)
    return TaskState(
        session_id=session_id,
        version=base.version,
        status=STATUS_MAP.get(
            str(getattr(last_run, "status", "") or ""), base.status or "idle"
        ),
        goal=goal or base.goal,
        # 约束当前没有独立的 manual/source 字段；重建时按事件重新提取，
        # 避免历史误判（例如“能不能...”）被永久保留。
        constraints=reduced_constraints,
        decisions=_merge_items(
            manual_decisions,
            reduced_decisions,
            limit=DECISION_LIMIT,
            run_id=str(last_run_id or ""),
            event_id=0,
            kind="decision",
        ),
        plan=_latest_plan(repo, session_id, runs) or list(base.plan),
        plan_approved=base.plan_approved,
        goal_status=base.goal_status,
        goal_rounds=base.goal_rounds,
        goal_max_rounds=int(
            getattr(session, "goal_max_rounds", base.goal_max_rounds) or 10
        ),
        open_questions=_pending_questions(repo, last_run_id),
        artifacts=_merge_items(
            manual_artifacts,
            reduced_artifacts,
            limit=ARTIFACT_LIMIT,
            run_id=str(last_run_id or ""),
            event_id=0,
            kind="artifact",
        ),
        summary=summary or base.summary,
        summary_covers_event_id=coverage or base.summary_covers_event_id,
        last_event_id=latest_event_id,
        last_run_id=last_run_id or base.last_run_id,
        parent_session_id=base.parent_session_id,
        forked_from_event_id=base.forked_from_event_id,
    )


def get_or_build_task_state(
    repo: Any,
    session_id: str,
    *,
    rebuild_if_stale: bool = True,
) -> TaskState:
    record = repo.get_task_state(session_id)
    if record is None:
        state = _build_from_events(repo, session_id)
        saved = repo.save_task_state(session_id, **state.as_fields())
        return TaskState.from_record(saved) if saved is not None else state

    state = TaskState.from_record(record)
    if not rebuild_if_stale:
        return state
    try:
        latest = repo.list_session_events(session_id, limit=1)
    except Exception:
        latest = []
    latest_id = int(getattr(latest[0], "id", 0) or 0) if latest else 0
    if latest_id <= state.last_event_id:
        return state
    rebuilt = _build_from_events(repo, session_id, preserve=state)
    saved = repo.save_task_state(
        session_id,
        expected_version=state.version,
        **rebuilt.as_fields(),
    )
    if saved is None:
        saved = repo.get_task_state(session_id)
    return TaskState.from_record(saved) if saved is not None else rebuilt


def rebuild_task_state(repo: Any, session_id: str) -> TaskState:
    existing = repo.get_task_state(session_id)
    preserve = TaskState.from_record(existing) if existing is not None else None
    state = _build_from_events(repo, session_id, preserve=preserve)
    saved = repo.save_task_state(session_id, **state.as_fields())
    return TaskState.from_record(saved) if saved is not None else state


def apply_run_result(repo: Any, session_id: str, run_id: str) -> TaskState:
    state = get_or_build_task_state(repo, session_id, rebuild_if_stale=False)
    try:
        run = repo.get_run(run_id)
        events = repo.list_events(run_id)
        plan = state.plan
        for event in reversed(events):
            if getattr(event, "kind", "") != "plan_updated":
                continue
            items = (getattr(event, "payload", None) or {}).get("items")
            if isinstance(items, list):
                plan = list(items)
                break
        session_events = repo.list_session_events(session_id)
        latest_event_id = max(
            (int(getattr(event, "id", 0) or 0) for event in session_events),
            default=state.last_event_id,
        )
        compaction = _latest_compaction(session_events)
        summary = state.summary
        coverage = state.summary_covers_event_id
        if compaction is not None:
            summary = str(getattr(compaction, "content", "") or "") or summary
            coverage = int(
                ((getattr(compaction, "payload", None) or {}).get(
                    "covers_through_event_id"
                ) or 0)
            )
        status = STATUS_MAP.get(
            str(getattr(run, "status", "") or ""), state.status or "idle"
        )
        session_record = repo.get_session(session_id)
        goal_status = state.goal_status
        if (
            session_record is not None
            and bool(getattr(session_record, "goal_mode", False))
            and goal_status == "idle"
        ):
            goal_status = "running"
        goal_max_rounds = int(
            getattr(session_record, "goal_max_rounds", state.goal_max_rounds)
            or 10
        )
        pending = _pending_questions(repo, run_id) if status == "waiting_approval" else []
        try:
            approvals = repo.list_approvals(run_id)
        except Exception:
            approvals = []
        run_constraints, run_decisions, run_artifacts = _reduce_run(
            repo, run, approvals=approvals
        )
        constraints = _merge_texts(
            list(state.constraints), run_constraints, limit=CONSTRAINT_LIMIT
        )
        decisions = _merge_items(
            list(state.decisions),
            run_decisions,
            limit=DECISION_LIMIT,
            run_id=run_id,
            event_id=0,
            kind="decision",
        )
        artifacts = _merge_items(
            list(state.artifacts),
            run_artifacts,
            limit=ARTIFACT_LIMIT,
            run_id=run_id,
            event_id=0,
            kind="artifact",
        )
        saved = repo.save_task_state(
            session_id,
            expected_version=state.version,
            status=status,
            constraints=constraints,
            decisions=decisions,
            artifacts=artifacts,
            plan=plan,
            goal_status=goal_status,
            goal_max_rounds=goal_max_rounds,
            open_questions=pending,
            summary=summary or None,
            summary_covers_event_id=coverage,
            last_event_id=latest_event_id,
            last_run_id=run_id,
        )
    except Exception:
        return state
    return TaskState.from_record(saved) if saved is not None else state


def render_task_brief(state: TaskState) -> str:
    """稳定格式的任务简报，放在 system prompt 中。"""
    lines: list[str] = ["## 任务简报"]
    if state.goal:
        lines.append(f"目标：{state.goal}")
    if state.constraints:
        lines.append("约束：")
        for item in state.constraints:
            text = (
                str(item.get("text") or "") if isinstance(item, dict) else str(item)
            ).strip()
            if text:
                lines.append(f"- {text}")
    if state.decisions:
        lines.append("已确认：")
        for item in state.decisions:
            if isinstance(item, dict):
                if item.get("status") == "superseded":
                    continue
                text = str(item.get("text") or "").strip()
            else:
                text = str(item).strip()
            if text:
                lines.append(f"- {text}")
    if state.plan:
        lines.append("当前计划：")
        for item in state.plan:
            if isinstance(item, dict):
                status = str(item.get("status") or "pending")
                title = str(item.get("title") or "")
            else:
                status, title = "pending", str(item)
            marker = {"completed": "✓", "in_progress": "●"}.get(status, "○")
            lines.append(f"- {marker} {title}")
    if state.open_questions:
        lines.append("未决事项：")
        for item in state.open_questions:
            if isinstance(item, dict):
                lines.append(
                    f"- {item.get('tool') or item.get('type') or '待处理'}："
                    f"{item.get('summary') or ''}".rstrip("：")
                )
            else:
                lines.append(f"- {item}")
    if state.artifacts:
        lines.append("产物：")
        for item in state.artifacts:
            if isinstance(item, dict):
                label = (
                    item.get("label")
                    or item.get("ref")
                    or item.get("type")
                    or ""
                )
                server = f"（{item.get('server')}）" if item.get("server") else ""
                text = f"{label}{server}".strip()
            else:
                text = str(item)
            if text:
                lines.append(f"- {text}")
    if len(lines) == 1:
        return ""
    return "\n".join(lines)


def plan_gate_required(repo: Any, session_id: str | None) -> bool:
    if not session_id:
        return False
    session = repo.get_session(session_id)
    if session is None or not bool(getattr(session, "plan_approval", False)):
        return False
    state = repo.get_task_state(session_id)
    return not bool(getattr(state, "plan_approved", False))


def mark_plan_approved(
    repo: Any, session_id: str, items: list[Any] | None = None
) -> None:
    fields: dict[str, Any] = {"plan_approved": True}
    if items is not None:
        fields["plan"] = items
    repo.save_task_state(session_id, **fields)


def mark_goal_completed(repo: Any, session_id: str | None, summary: str) -> None:
    if not session_id:
        return
    state = repo.get_task_state(session_id)
    if state is None:
        repo.ensure_task_state(session_id)
        state = repo.get_task_state(session_id)
    repo.save_task_state(
        session_id,
        goal_status="completed",
        summary=summary,
        **({"goal": summary} if not getattr(state, "goal", None) else {}),
    )
