"""会话快照序列化：消息、运行与运行历史共用同一套输出。

切换会话时前端只需要一次请求，避免 messages → runs → 逐个 events 的串行等待。
"""

from __future__ import annotations

from typing import Any

from ops_agent.api_views import (
    _attachment_dict,
    _feedback_dict,
    _message_dict,
    _run_dict,
)
from core.db import SNAPSHOT_NEUTRAL_KINDS
from core.redaction import redact_payload


def messages_payload(repo: Any, session_id: str) -> list[dict[str, Any]]:
    run_by_message = repo.assistant_message_run_ids(session_id)
    usage_by_run = repo.run_usage_totals(sorted(set(run_by_message.values())))
    feedback_by_message = {
        record.message_id: record
        for record in repo.list_message_feedback(session_id)
    }
    result: list[dict[str, Any]] = []
    for message in repo.list_messages(session_id):
        attachments = [
            _attachment_dict(record)
            for record in repo.list_attachments_by_ids(
                list(getattr(message, "attachment_ids", None) or [])
            )
        ]
        run_id = run_by_message.get(message.id)
        feedback = feedback_by_message.get(message.id)
        result.append(
            _message_dict(
                message,
                attachments,
                run_id=run_id,
                usage=usage_by_run.get(run_id) if run_id else None,
                feedback=_feedback_dict(feedback) if feedback else None,
            )
        )
    return result


def run_history_payload(repo: Any, run_id: str) -> list[dict[str, Any]]:
    # 先把要回放的事件挑出来（连续思考快照只保留最新一条），最后统一脱敏：
    # 累计快照动辄几十 MB，逐条中间态跑正则会让会话切换慢好几秒
    kept: list[tuple[int, str, Any]] = []
    thinking_slot: int | None = None
    for event in repo.list_events(run_id, after_seq=0):
        if event.kind in {"assistant_delta", "tool_output_delta"}:
            # 流式片段与运行中的输出预览都是瞬态，最终内容已落成消息/工具结果
            continue
        if event.kind == "assistant_thinking":
            if thinking_slot is not None:
                # 连续思考快照内容为累计全文，只保留最新快照
                seq, kind, _ = kept[thinking_slot]
                kept[thinking_slot] = (seq, kind, event.payload)
            else:
                thinking_slot = len(kept)
                kept.append((event.seq, event.kind, event.payload))
            continue
        # 状态心跳/用量这类穿插事件不切分思考段
        if event.kind not in SNAPSHOT_NEUTRAL_KINDS:
            thinking_slot = None
        kept.append((event.seq, event.kind, event.payload))
    return [
        {"seq": seq, "kind": kind, "payload": redact_payload(payload)}
        for seq, kind, payload in kept
    ]


def session_snapshot_payload(repo: Any, session_id: str) -> dict[str, Any]:
    runs = repo.list_runs(session_id)
    return {
        "messages": messages_payload(repo, session_id),
        "runs": [_run_dict(run) for run in runs],
        "run_events": {
            run.id: run_history_payload(repo, run.id) for run in runs
        },
    }
