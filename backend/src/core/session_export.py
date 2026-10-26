"""把会话事件与审批记录导出为可交接的 Markdown。"""

from __future__ import annotations

import json
import re
from datetime import datetime
from typing import Any, Iterable

from core.redaction import redact_text, redact_value

MAX_EVENT_CHARS = 8000
MAX_TOOL_ARG_CHARS = 2000

_STATUS_TEXT = {
    "queued": "排队中",
    "running": "执行中",
    "waiting_approval": "等待审批",
    "waiting_client_tool": "等待客户端工具",
    "succeeded": "已完成",
    "failed": "失败",
    "cancelled": "已取消",
}

_ROLE_TEXT = {
    "user": "用户",
    "assistant": "助手",
    "system": "系统",
    "tool": "工具",
}

_FILENAME_BAD = re.compile(r'[\\/:*?"<>|\r\n\t]+')


def _format_time(value: Any) -> str:
    if isinstance(value, datetime):
        return value.astimezone().strftime("%Y-%m-%d %H:%M:%S")
    return str(value or "")


def _clip(value: str, limit: int = MAX_EVENT_CHARS) -> str:
    if len(value) <= limit:
        return value
    return value[:limit] + f"\n\n…（内容过长，已截断，原始长度 {len(value)} 字符）"


def _json_text(value: Any, limit: int = MAX_TOOL_ARG_CHARS) -> str:
    redacted = redact_value(value)
    try:
        text = json.dumps(redacted, ensure_ascii=False, indent=2, default=str)
    except (TypeError, ValueError):
        text = str(redacted)
    return _clip(redact_text(text), limit)


def _parse_arguments(raw: Any) -> Any:
    if isinstance(raw, (dict, list)):
        return raw
    if not isinstance(raw, str):
        return raw
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return raw


def _event_blocks(event: Any) -> list[str]:
    kind = getattr(event, "kind", "")
    content = redact_text(getattr(event, "content", "") or "")
    payload = getattr(event, "payload", None) or {}

    if kind == "message":
        role = _ROLE_TEXT.get(getattr(event, "role", ""), "记录")
        if not content:
            return []
        return [f"### {role}", "", content, ""]

    if kind == "tool_call":
        calls = payload.get("tool_calls")
        blocks: list[str] = []
        if isinstance(calls, list):
            for call in calls:
                function = call.get("function") if isinstance(call, dict) else None
                function = function if isinstance(function, dict) else {}
                name = str(function.get("name") or "tool")
                arguments = _parse_arguments(function.get("arguments"))
                blocks.extend(
                    [
                        f"### 工具调用 · `{name}`",
                        "",
                        "````json",
                        _json_text(arguments),
                        "````",
                        "",
                    ]
                )
        if blocks:
            return blocks
        if content:
            return ["### 工具调用", "", "````json", _clip(content), "````", ""]
        return []

    if kind == "tool_result":
        name = str(getattr(event, "tool_name", None) or payload.get("tool_name") or "工具")
        ok = payload.get("ok")
        if not content and ok is not None:
            content = "成功" if ok else "失败"
        return [
            f"### 工具结果 · `{name}`",
            "",
            "````text",
            _clip(content),
            "````",
            "",
        ]

    if kind == "compaction":
        if not content:
            return []
        return ["### 上下文摘要", "", content, ""]

    return []


def build_session_markdown(
    *,
    session: Any,
    events: Iterable[Any],
    runs: Iterable[Any],
    approvals_by_run: dict[str, list[Any]] | None = None,
    workspace_name: str | None = None,
) -> str:
    title = redact_text((getattr(session, "title", None) or "未命名会话").strip())
    lines: list[str] = [f"# {title}", ""]
    lines.append(f"- 会话 ID：`{getattr(session, 'id', '')}`")
    lines.append(f"- 创建时间：{_format_time(getattr(session, 'created_at', None))}")
    if workspace_name:
        lines.append(f"- 工作区：{redact_text(workspace_name)}")
    last_status = getattr(session, "last_run_status", None)
    if last_status:
        lines.append(
            f"- 最近运行：{_STATUS_TEXT.get(last_status, last_status)}"
            f" · {_format_time(getattr(session, 'last_run_at', None))}"
        )
    lines.append(f"- 导出时间：{datetime.now().astimezone().strftime('%Y-%m-%d %H:%M:%S')}")
    lines.append("")

    run_list = list(runs)
    if run_list:
        lines.extend(["## 运行记录", ""])
        for run in run_list:
            status = getattr(run, "status", "")
            status_text = _STATUS_TEXT.get(status, status)
            question = redact_text(getattr(run, "question", "") or "")
            created = _format_time(getattr(run, "created_at", None))
            lines.append(f"- {created} · {status_text} · {question}")
            error = redact_text(getattr(run, "error", None) or "")
            if error:
                lines.append(f"  - 错误：{error}")
        lines.append("")

    lines.extend(["## 对话与操作", ""])
    blocks = [block for event in events for block in _event_blocks(event)]
    if blocks:
        lines.extend(blocks)
    else:
        lines.extend(["_该会话还没有对话记录。_", ""])

    approvals = approvals_by_run or {}
    if any(approvals.values()):
        lines.extend(["## 审批记录", ""])
        for _run_id, records in approvals.items():
            for approval in records:
                tool_name = getattr(approval, "tool_name", "tool")
                status = getattr(approval, "status", "")
                summary = redact_text(getattr(approval, "summary", "") or "")
                decided_by = redact_text(getattr(approval, "decided_by", None) or "")
                decided_at = _format_time(getattr(approval, "decided_at", None))
                line = f"- **{tool_name}** · {status}"
                if summary:
                    line += f" · {summary}"
                if decided_by:
                    line += f" · {decided_by}"
                if decided_at:
                    line += f" · {decided_at}"
                lines.append(line)
                arguments = redact_value(getattr(approval, "arguments", None) or {})
                lines.extend(
                    [
                        "",
                        "  ````json",
                        _json_text(arguments),
                        "  ````",
                        "",
                    ]
                )
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def session_export_filename(session: Any) -> str:
    raw = redact_text((getattr(session, "title", None) or "运维会话").strip())
    cleaned = _FILENAME_BAD.sub(" ", raw)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()[:60] or "运维会话"
    stamp = datetime.now().strftime("%Y%m%d-%H%M")
    return f"{cleaned}-{stamp}.md"
