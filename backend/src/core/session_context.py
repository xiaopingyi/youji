"""会话上下文检查与手动压缩。压缩只追加摘要检查点，不删除原始事件。"""

from __future__ import annotations

from typing import Any

from core.context_engine import build_session_context, message_tokens, summarize_events
from core.metering import estimate_tokens

SEGMENT_LIMIT = 120
PREVIEW_CHARS = 320


def _preview(content: str, limit: int = PREVIEW_CHARS) -> str:
    compact = " ".join(str(content or "").split())
    return compact[:limit] + ("…" if len(compact) > limit else "")


def _label(event: Any) -> str:
    kind = str(getattr(event, "kind", "") or "")
    if kind == "message":
        return "用户消息" if getattr(event, "role", "") == "user" else "助手消息"
    if kind == "tool_call":
        return "工具调用"
    if kind == "tool_result":
        return "工具结果"
    if kind == "compaction":
        return "上下文摘要"
    return kind or "事件"


def inspect_session_context(
    events: list[Any],
    *,
    budget_tokens: int,
    model_window: int,
) -> dict[str, Any]:
    ordered = sorted(events, key=lambda item: int(getattr(item, "id", 0) or 0))
    latest = next(
        (event for event in reversed(ordered) if getattr(event, "kind", "") == "compaction"),
        None,
    )
    summary = str(getattr(latest, "content", "") or "") if latest is not None else ""
    covered = int(
        ((getattr(latest, "payload", None) or {}).get("covers_through_event_id") or 0)
        if latest is not None
        else 0
    )
    live = [
        event
        for event in ordered
        if getattr(event, "kind", "") != "compaction"
        and int(getattr(event, "id", 0) or 0) > covered
    ]
    raw_events = [
        event for event in ordered if getattr(event, "kind", "") != "compaction"
    ]
    raw_tokens = sum(
        estimate_tokens(str(getattr(event, "content", "") or ""))
        for event in raw_events
    )
    summary_tokens = estimate_tokens(summary)
    live_tokens = sum(
        estimate_tokens(str(getattr(event, "content", "") or ""))
        for event in live
    )
    retained = live
    dropped_turns = 0
    folded_results = 0
    truncated_results = 0
    if live:
        _, projected_messages, fit = build_session_context(
            ordered,
            system_prompt="",
            question="",
            tools=None,
            max_tokens=max(1000, int(budget_tokens or 1000)),
            output_reserve_tokens=0,
        )
        if (
            projected_messages
            and projected_messages[-1].get("role") == "user"
            and not projected_messages[-1].get("content")
        ):
            projected_messages = projected_messages[:-1]
        projected_tokens = summary_tokens + sum(
            message_tokens(message) for message in projected_messages
        )
        dropped_ids = {
            int(getattr(event, "id", 0) or 0) for event in fit.dropped_events
        }
        retained = [
            event
            for event in live
            if int(getattr(event, "id", 0) or 0) not in dropped_ids
        ]
        dropped_turns = fit.dropped_turns
        folded_results = fit.folded_results
        truncated_results = fit.truncated_results
    else:
        projected_tokens = summary_tokens

    segments: list[dict[str, Any]] = []
    if summary:
        segments.append(
            {
                "id": int(getattr(latest, "id", 0) or 0),
                "kind": "compaction",
                "role": "system",
                "tool_name": None,
                "label": "上下文摘要",
                "tokens": summary_tokens,
                "preview": _preview(summary, 600),
                "ref": None,
            }
        )
    for event in retained:
        payload = getattr(event, "payload", None) or {}
        content = str(getattr(event, "content", "") or "")
        segments.append(
            {
                "id": int(getattr(event, "id", 0) or 0),
                "kind": str(getattr(event, "kind", "") or ""),
                "role": getattr(event, "role", ""),
                "tool_name": getattr(event, "tool_name", None),
                "label": _label(event),
                "tokens": estimate_tokens(content),
                "preview": _preview(content),
                "ref": payload.get("ref"),
            }
        )
    hidden_segments = max(0, len(segments) - SEGMENT_LIMIT)
    if hidden_segments:
        segments = segments[-SEGMENT_LIMIT:]

    compaction_payload = (
        (getattr(latest, "payload", None) or {}) if latest is not None else {}
    )
    return {
        "event_count": len(raw_events),
        "live_event_count": len(retained),
        "dropped_event_count": len(live) - len(retained),
        "dropped_turns": dropped_turns,
        "folded_results": folded_results,
        "truncated_results": truncated_results,
        "raw_tokens": raw_tokens,
        "projected_tokens": projected_tokens,
        "summary_tokens": summary_tokens,
        "budget_tokens": max(1000, int(budget_tokens or 1000)),
        "model_window": max(0, int(model_window or 0)),
        "percent": round(projected_tokens / max(1, budget_tokens) * 100, 1),
        "has_compaction": latest is not None,
        "last_compaction": (
            {
                "event_id": int(getattr(latest, "id", 0) or 0),
                "covers_through_event_id": covered,
                "method": compaction_payload.get("method"),
                "event_count": compaction_payload.get("event_count"),
                "summary": _preview(summary, 1200),
                "created_at": getattr(latest, "created_at", None),
            }
            if latest is not None
            else None
        ),
        "segments": segments,
        "hidden_segments": hidden_segments,
    }


def compact_session_context(
    repo: Any,
    session_id: str,
    *,
    budget_tokens: int,
    model_window: int,
    client: Any = None,
    settings: Any = None,
    manual: bool = True,
) -> dict[str, Any]:
    events = repo.list_session_events(session_id)
    before = inspect_session_context(
        events, budget_tokens=budget_tokens, model_window=model_window
    )
    latest = next(
        (event for event in reversed(events) if event.kind == "compaction"),
        None,
    )
    covered = int(
        ((latest.payload or {}).get("covers_through_event_id") or 0)
        if latest is not None
        else 0
    )
    live = [
        event
        for event in events
        if event.kind != "compaction" and int(getattr(event, "id", 0) or 0) > covered
    ]
    if not live:
        raise ValueError("没有可压缩的新上下文")
    previous_summary = str(getattr(latest, "content", "") or "") if latest else ""
    summary, method = summarize_events(
        live,
        client=client,
        settings=settings,
        previous_summary=previous_summary,
    )
    covered_through = max(int(getattr(event, "id", 0) or 0) for event in live)
    repo.append_session_event(
        session_id,
        kind="compaction",
        role="system",
        content=summary,
        payload={
            "covers_through_event_id": covered_through,
            "method": method,
            "event_count": len(live),
            "tokens_before": before["projected_tokens"],
            "manual": manual,
        },
    )
    events_after = repo.list_session_events(session_id)
    after = inspect_session_context(
        events_after, budget_tokens=budget_tokens, model_window=model_window
    )
    return {
        "summary": _preview(summary, 1200),
        "method": method,
        "covered_event_id": covered_through,
        "event_count": len(live),
        "before_tokens": before["projected_tokens"],
        "after_tokens": after["projected_tokens"],
        "saved_tokens": max(0, before["projected_tokens"] - after["projected_tokens"]),
        "context": after,
    }
