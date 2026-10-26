"""上下文治理：会话事件原文 → 模型视图投影、预算守卫与压缩检查点。

事实源是 append-only 的 session_events；模型看到的只是按预算生成的视图：
- 最近 N 轮保留完整工具证据，更早的工具结果折叠为 ref/预览；
- 超出预算时按轮丢弃最旧内容，并生成可追溯的压缩检查点；
- 大工具结果正文 gzip 落盘，通过 read_context_ref 按需取回。
"""

from __future__ import annotations

import json
import logging
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

from core.metering import estimate_tokens
from core.tools.types import Tool
from core.tools.validation import tool_schemas

logger = logging.getLogger(__name__)

OUTPUT_RESERVE_TOKENS = 1024
SUMMARY_MAX_CHARS = 1400
SUMMARY_LINE_CHARS = 100
SUMMARY_MAX_LINES = 8

KEEP_RECENT_TURNS = 2
FOLD_PREVIEW_CHARS = 1200
TRIM_TOOL_CHARS = 700
COMPACTION_MAX_CHARS = 2400
COMPACTION_INPUT_CHARS = 24000
COMPACTION_MAX_EVENTS = 120
TOOL_SCHEMA_RESERVE_RATIO = 1.0

SUMMARY_HEADER = (
    "[较早会话压缩摘要，可能不完整，仅供参考；以最近对话和工具结果为准]\n"
    "（原始事件仍完整保存；需要细节时可调用 search_session_history 或 read_context_ref）"
)


@dataclass
class ProjectedTurn:
    messages: list[dict[str, Any]]
    event_ids: list[int] = field(default_factory=list)
    events: list[Any] = field(default_factory=list)
    tokens: int = 0
    folded_results: int = 0

    def refresh(self) -> None:
        self.tokens = sum(message_tokens(message) for message in self.messages)


@dataclass
class ContextFit:
    messages: list[dict[str, Any]]
    prompt_tokens: int
    raw_prompt_tokens: int = 0
    dropped_turns: int = 0
    dropped_events: list[Any] = field(default_factory=list)
    folded_results: int = 0
    truncated_results: int = 0

    @property
    def trimmed(self) -> bool:
        return bool(
            self.dropped_turns or self.folded_results or self.truncated_results
        )


def message_tokens(message: Mapping[str, Any]) -> int:
    content = message.get("content")
    if isinstance(content, str):
        text = content
    elif content is None:
        text = ""
    else:
        text = json.dumps(content, ensure_ascii=False)
    tokens = estimate_tokens(text)
    tool_calls = message.get("tool_calls")
    if tool_calls:
        tokens += estimate_tokens(json.dumps(tool_calls, ensure_ascii=False))
    return max(1, tokens)


def tool_schema_tokens(tools: Mapping[str, Tool] | None) -> int:
    if not tools:
        return 0
    return estimate_tokens(json.dumps(tool_schemas(tools), ensure_ascii=False))


def effective_context_budget(settings: Any) -> int:
    """本次请求总预算：用户预算与模型窗口取较小值，输出在守卫里只扣一次。"""
    configured = int(getattr(settings, "context_max_tokens", 12000) or 12000)
    window = int(getattr(settings, "model_context_window", 0) or 0)
    if window > 0:
        ceiling = max(1000, window - 512)
        return max(1000, min(configured, ceiling))
    return max(1000, configured)


def output_reserve(settings: Any) -> int:
    context_budget = int(getattr(settings, "context_max_tokens", 12000) or 12000)
    max_output = int(getattr(settings, "model_max_output_tokens", 4096) or 4096)
    return max(256, min(max_output, max(256, context_budget // 3)))


def _group_turns(messages: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    turns: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []
    for message in messages:
        if message.get("role") == "user" and current:
            turns.append(current)
            current = []
        current.append(message)
    if current:
        turns.append(current)
    return turns


def _compact_messages(messages: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    for message in messages[-SUMMARY_MAX_LINES:]:
        role = "用户" if message.get("role") == "user" else "助手"
        content = message.get("content") or ""
        if not isinstance(content, str):
            content = json.dumps(content, ensure_ascii=False)
        content = " ".join(content.split())
        if content:
            lines.append(f"{role}：{content[:SUMMARY_LINE_CHARS]}")
    summary = "\n".join(lines)
    if len(summary) > SUMMARY_MAX_CHARS:
        summary = summary[-SUMMARY_MAX_CHARS:]
    return summary


def build_context(
    history: Iterable[Mapping[str, Any]],
    *,
    system_prompt: str,
    question: str,
    tools: Mapping[str, Tool],
    max_tokens: int,
) -> tuple[str, list[dict[str, Any]]]:
    """旧版消息历史裁剪（保留给兼容调用）；新链路使用会话事件投影。"""
    history_list = [dict(message) for message in history]
    reserved = (
        estimate_tokens(system_prompt)
        + estimate_tokens(question)
        + tool_schema_tokens(tools)
        + OUTPUT_RESERVE_TOKENS
    )
    available = max_tokens - reserved

    turns = _group_turns(history_list)
    selected_turns: list[list[dict[str, Any]]] = []
    used = 0
    if available > 0:
        for turn in reversed(turns):
            cost = sum(message_tokens(message) for message in turn)
            if used + cost > available:
                break
            selected_turns.append(turn)
            used += cost
    selected_turns.reverse()

    selected = [message for turn in selected_turns for message in turn]
    kept_messages = len(selected)
    dropped = history_list[: len(history_list) - kept_messages]
    final_system_prompt = system_prompt
    if dropped:
        summary = _compact_messages(dropped)
        if summary:
            final_system_prompt = (
                f"{system_prompt}\n\n"
                "[较早对话压缩记录，可能不完整，仅供参考；以最近对话为准]\n"
                f"{summary}"
            )
    return final_system_prompt, selected


def _ensure_tool_pairs(
    messages: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """保证 assistant.tool_calls 与 tool 消息一一对应，避免模型接口 400。"""
    output: list[dict[str, Any]] = []
    index = 0
    while index < len(messages):
        message = messages[index]
        if message.get("role") == "tool":
            index += 1
            continue
        output.append(message)
        calls = message.get("tool_calls") or []
        if not calls:
            index += 1
            continue
        expected = [str(call.get("id") or "") for call in calls]
        collected: dict[str, dict[str, Any]] = {}
        cursor = index + 1
        while cursor < len(messages) and messages[cursor].get("role") == "tool":
            call_id = str(messages[cursor].get("tool_call_id") or "")
            collected[call_id] = messages[cursor]
            cursor += 1
        for call_id in expected:
            result = collected.get(call_id)
            if result is None:
                output.append(
                    {
                        "role": "tool",
                        "tool_call_id": call_id,
                        "content": "（工具结果未记录或该调用未完成）",
                    }
                )
            else:
                output.append(result)
        index = cursor
    return output


def _fold_tool_content(
    content: str,
    *,
    ref: str | None,
    size_bytes: int | None,
    hot: bool,
    ref_loader: Any,
) -> tuple[str, bool, bool]:
    """返回（模型可见内容, 是否折叠, 是否回读了原文）。"""
    if hot and ref and ref_loader is not None:
        try:
            return str(ref_loader(ref)), False, True
        except Exception:
            pass
    if ref:
        size = f"，原始 {size_bytes} 字节" if size_bytes else ""
        return (
            f"[工具结果已折叠，ref={ref}{size}；需要细节时调用 read_context_ref]",
            True,
            False,
        )
    if hot:
        return content, False, False
    if len(content) > FOLD_PREVIEW_CHARS:
        return (
            "[较早工具结果已折叠] "
            + content[:FOLD_PREVIEW_CHARS]
            + " …（其余内容省略）"
        ), True, False
    return content, False, False


def _project_event(
    event: Any,
    *,
    hot: bool,
    ref_loader: Any,
) -> tuple[list[dict[str, Any]], int, int]:
    kind = str(getattr(event, "kind", "") or "")
    role = str(getattr(event, "role", "") or "")
    content = str(getattr(event, "content", "") or "")
    payload = getattr(event, "payload", None) or {}
    folded = 0
    reloaded = 0

    if kind == "tool_call":
        tool_calls = payload.get("tool_calls") or []
        if not tool_calls:
            return [], 0, 0
        return (
            [
                {
                    "role": "assistant",
                    "content": payload.get("assistant_content") or None,
                    "tool_calls": list(tool_calls),
                }
            ],
            0,
            0,
        )

    if kind == "tool_result":
        ref = payload.get("ref")
        folded_content, was_folded, was_reloaded = _fold_tool_content(
            content,
            ref=ref,
            size_bytes=payload.get("size_bytes"),
            hot=hot,
            ref_loader=ref_loader,
        )
        call_id = str(payload.get("call_id") or getattr(event, "call_id", "") or "")
        if not call_id:
            return [], 0, 0
        return (
            [{"role": "tool", "tool_call_id": call_id, "content": folded_content}],
            1 if was_folded else 0,
            1 if was_reloaded else 0,
        )

    if kind == "message" and role in {"user", "assistant"}:
        if not content.strip():
            return [], 0, 0
        return [{"role": role, "content": content}], 0, 0

    return [], 0, 0


def _project_event_turns(
    events: list[Any],
    *,
    keep_recent_turns: int,
    ref_loader: Any,
) -> list[ProjectedTurn]:
    raw_turns: list[list[Any]] = []
    current: list[Any] = []
    for event in events:
        if (
            getattr(event, "kind", "") == "message"
            and getattr(event, "role", "") == "user"
            and current
        ):
            raw_turns.append(current)
            current = []
        current.append(event)
    if current:
        raw_turns.append(current)

    turns: list[ProjectedTurn] = []
    hot_from = max(0, len(raw_turns) - max(1, keep_recent_turns))
    for index, raw_turn in enumerate(raw_turns):
        hot = index >= hot_from
        messages: list[dict[str, Any]] = []
        event_ids: list[int] = []
        folded = 0
        for event in raw_turn:
            projected, fold_count, _ = _project_event(
                event, hot=hot, ref_loader=ref_loader
            )
            messages.extend(projected)
            event_ids.append(int(getattr(event, "id", 0) or 0))
            folded += fold_count
        messages = _ensure_tool_pairs(messages)
        turn = ProjectedTurn(
            messages=messages,
            event_ids=event_ids,
            events=list(raw_turn),
            folded_results=folded,
        )
        turn.refresh()
        turns.append(turn)
    return turns


def _truncate_content(content: str, limit: int = TRIM_TOOL_CHARS) -> str:
    if len(content) <= limit:
        return content
    head = limit // 2
    tail = limit - head
    return f"{content[:head]}\n…（已截断）…\n{content[-tail:]}"


def _fit_turns(
    turns: list[ProjectedTurn],
    *,
    system_prompt: str,
    tools: Mapping[str, Tool] | None,
    max_tokens: int,
    output_reserve_tokens: int,
) -> ContextFit:
    available = (
        max_tokens
        - estimate_tokens(system_prompt)
        - tool_schema_tokens(tools)
        - max(256, output_reserve_tokens)
    )
    available = max(240, available)
    raw_total = sum(turn.tokens for turn in turns)
    total = raw_total

    dropped: list[ProjectedTurn] = []
    while total > available and len(turns) > 1:
        removed = turns.pop(0)
        dropped.append(removed)
        total -= removed.tokens

    truncated = 0
    if total > available:
        # 从最旧的保留轮次开始截断工具结果，最后才动最近一轮
        for turn in turns:
            for message in turn.messages:
                if message.get("role") != "tool":
                    continue
                content = str(message.get("content") or "")
                if len(content) <= TRIM_TOOL_CHARS:
                    continue
                before = message_tokens(message)
                message["content"] = _truncate_content(content)
                total -= before - message_tokens(message)
                truncated += 1
                if total <= available:
                    break
            if total <= available:
                break
    if total > available:
        for message in turns[-1].messages if turns else []:
            if message.get("role") == "tool":
                message["content"] = _truncate_content(str(message.get("content") or ""), 300)
        total = sum(turn.tokens for turn in turns)
    if total > available and turns:
        # 最后才截断当前用户消息（附件正文等），保留开头和结尾
        for message in reversed(turns[-1].messages):
            if message.get("role") != "user":
                continue
            content = str(message.get("content") or "")
            excess_chars = max(0, (total - available) * 2 + 80)
            if len(content) > excess_chars + 200:
                keep = len(content) - excess_chars
                message["content"] = (
                    content[: max(200, keep // 2)]
                    + "\n…（当前问题内容因上下文预算被截断）…\n"
                    + content[-max(100, keep // 2) :]
                )
            break
        total = sum(turn.tokens for turn in turns)

    messages = [message for turn in turns for message in turn.messages]
    prompt_tokens = (
        estimate_tokens(system_prompt) + tool_schema_tokens(tools) + total
    )
    return ContextFit(
        messages=messages,
        prompt_tokens=prompt_tokens,
        raw_prompt_tokens=(
            estimate_tokens(system_prompt) + tool_schema_tokens(tools) + raw_total
        ),
        dropped_turns=len(dropped),
        dropped_events=[event for turn in dropped for event in turn.events],
        folded_results=sum(turn.folded_results for turn in turns),
        truncated_results=truncated,
    )


def build_session_context(
    events: Iterable[Any],
    *,
    system_prompt: str,
    question: str,
    tools: Mapping[str, Tool] | None,
    max_tokens: int,
    output_reserve_tokens: int = 4096,
    keep_recent_turns: int = KEEP_RECENT_TURNS,
    ref_loader: Any = None,
    summary_override: tuple[str, int] | None = None,
) -> tuple[str, list[dict[str, Any]], ContextFit]:
    """把会话事件投影成模型消息；返回（系统提示词, 消息, 预算信息）。"""
    event_list = list(events)
    summary = ""
    covered_through = 0
    if summary_override is not None:
        summary, covered_through = summary_override
    else:
        latest = next(
            (event for event in reversed(event_list) if event.kind == "compaction"),
            None,
        )
        if latest is not None:
            summary = str(latest.content or "")
            covered_through = int(
                (latest.payload or {}).get("covers_through_event_id") or 0
            )

    live_events = [
        event
        for event in event_list
        if event.kind != "compaction"
        and int(getattr(event, "id", 0) or 0) > covered_through
    ]
    turns = _project_event_turns(
        live_events, keep_recent_turns=keep_recent_turns, ref_loader=ref_loader
    )
    question_turn = ProjectedTurn(messages=[{"role": "user", "content": question}])
    question_turn.refresh()
    turns.append(question_turn)

    final_system_prompt = system_prompt
    if summary:
        final_system_prompt = f"{system_prompt}\n\n{SUMMARY_HEADER}\n{summary}"
    fit = _fit_turns(
        turns,
        system_prompt=final_system_prompt,
        tools=tools,
        max_tokens=max_tokens,
        output_reserve_tokens=output_reserve_tokens,
    )
    return final_system_prompt, fit.messages, fit


def fit_existing_messages(
    messages: Iterable[Mapping[str, Any]],
    *,
    tools: Mapping[str, Tool] | None,
    max_tokens: int,
    output_reserve_tokens: int = 4096,
    keep_recent_turns: int = KEEP_RECENT_TURNS,
) -> ContextFit:
    """每次 call_model 前的预算守卫：不修改存储状态，只生成请求视图。"""
    message_list = [dict(message) for message in messages]
    system_prompt = ""
    if message_list and message_list[0].get("role") == "system":
        system_prompt = str(message_list[0].get("content") or "")
        message_list = message_list[1:]
    raw_turns = _group_turns(message_list)
    turns: list[ProjectedTurn] = []
    hot_from = max(0, len(raw_turns) - max(1, keep_recent_turns))
    for index, raw_turn in enumerate(raw_turns):
        hot = index >= hot_from
        projected: list[dict[str, Any]] = []
        folded = 0
        for message in raw_turn:
            if message.get("role") == "tool" and not hot:
                content = str(message.get("content") or "")
                if len(content) > FOLD_PREVIEW_CHARS and not content.startswith(
                    "[工具结果已折叠"
                ):
                    message = {
                        **message,
                        "content": "[较早工具结果已折叠] "
                        + content[:FOLD_PREVIEW_CHARS]
                        + " …（其余内容省略）",
                    }
                    folded += 1
            projected.append(message)
        turn = ProjectedTurn(
            messages=_ensure_tool_pairs(projected), folded_results=folded
        )
        turn.refresh()
        turns.append(turn)
    fit = _fit_turns(
        turns,
        system_prompt=system_prompt,
        tools=tools,
        max_tokens=max_tokens,
        output_reserve_tokens=output_reserve_tokens,
    )
    return ContextFit(
        messages=([{"role": "system", "content": system_prompt}] if system_prompt else [])
        + fit.messages,
        prompt_tokens=fit.prompt_tokens,
        raw_prompt_tokens=fit.raw_prompt_tokens,
        dropped_turns=fit.dropped_turns,
        dropped_events=[],
        folded_results=fit.folded_results,
        truncated_results=fit.truncated_results,
    )


COMPACTION_SYSTEM_PROMPT = """你是会话压缩器。把较早的运维排查对话压缩成可供后续轮次参考的摘要。
要求：
- 只保留已确认的事实、关键数字/路径/服务名、做出的决定、未解决的问题和下一步。
- 工具结果只保留结论，不要逐行复制日志；保留 ref 编号。
- 不要编造未出现的信息。
- 用中文输出 6-12 条要点，总长度不超过 1200 字。"""


def _tool_call_names(event: Any) -> list[str]:
    payload = getattr(event, "payload", None) or {}
    names: list[str] = []
    for call in payload.get("tool_calls") or []:
        name = str((call.get("function") or {}).get("name") or "")
        if name and name not in names:
            names.append(name)
    return names


def _render_event_for_summary(event: Any, *, limit: int = 400) -> str:
    kind = str(getattr(event, "kind", "") or "")
    content = " ".join(str(getattr(event, "content", "") or "").split())
    if kind == "tool_call":
        names = _tool_call_names(event)
        name = "、".join(names) or getattr(event, "tool_name", None) or "tool"
        return f"工具调用 {name}：{content[:limit]}"
    if kind == "tool_result":
        name = getattr(event, "tool_name", None) or "tool"
        ref = (getattr(event, "payload", None) or {}).get("ref")
        suffix = f"（ref={ref}）" if ref else ""
        return f"工具结果 {name}{suffix}：{content[:limit]}"
    if kind == "message":
        role = "用户" if getattr(event, "role", "") == "user" else "助手"
        return f"{role}：{content[:limit]}"
    return ""


def _render_events(events: list[Any]) -> str:
    lines = [
        line
        for line in (_render_event_for_summary(event) for event in events)
        if line
    ]
    text = "\n".join(lines)
    if len(text) > COMPACTION_INPUT_CHARS:
        text = text[-COMPACTION_INPUT_CHARS:]
    return text


def _deterministic_summary(events: list[Any], previous_summary: str = "") -> str:
    conversation: list[str] = []
    tool_counts: dict[str, int] = {}
    result_previews: list[str] = []
    for event in events[-COMPACTION_MAX_EVENTS:]:
        kind = str(getattr(event, "kind", "") or "")
        content = " ".join(str(getattr(event, "content", "") or "").split())
        if kind == "message":
            role = "用户" if getattr(event, "role", "") == "user" else "助手"
            if content:
                conversation.append(f"{role}：{content[:220]}")
            continue
        if kind == "tool_call":
            for name in _tool_call_names(event) or [
                str(getattr(event, "tool_name", "") or "tool")
            ]:
                tool_counts[name] = tool_counts.get(name, 0) + 1
            continue
        if kind == "tool_result":
            name = str(getattr(event, "tool_name", "") or "tool")
            tool_counts[name] = tool_counts.get(name, 0) + 1
            ref = (getattr(event, "payload", None) or {}).get("ref")
            suffix = f"（ref={ref}）" if ref else ""
            if content:
                result_previews.append(f"- {name}{suffix}：{content[:140]}")

    parts: list[str] = []
    if previous_summary:
        parts.append("[已有摘要]\n" + previous_summary.strip()[:800])
    if conversation:
        parts.append("[较早对话]\n" + "\n".join(conversation[-6:]))
    if tool_counts:
        counts = "、".join(f"{name}×{count}" for name, count in tool_counts.items())
        parts.append(f"[工具使用]\n{counts}")
    if result_previews:
        parts.append("[关键工具结果]\n" + "\n".join(result_previews[-3:]))
    return "\n".join(parts)[-COMPACTION_MAX_CHARS:]


def summarize_events(
    events: list[Any],
    *,
    client: Any = None,
    settings: Any = None,
    previous_summary: str = "",
) -> tuple[str, str]:
    """优先用模型生成结构化摘要，失败或未配置时回退到确定性摘要。"""
    rendered = _render_events(events)
    if previous_summary:
        rendered = (
            f"[已有摘要]\n{previous_summary}\n\n[新增的较早事件]\n{rendered}"
        )
    if client is not None and getattr(settings, "model", None):
        options: dict[str, Any] = {
            "model": settings.model,
            "messages": [
                {"role": "system", "content": COMPACTION_SYSTEM_PROMPT},
                {"role": "user", "content": rendered},
            ],
            "temperature": 0,
            "max_tokens": 2000,
            "timeout": 60.0,
        }
        if getattr(settings, "reasoning_effort", None):
            options["reasoning_effort"] = settings.reasoning_effort
        try:
            response = client.chat.completions.create(**options)
            content = response.choices[0].message.content
            if isinstance(content, str) and content.strip():
                return content.strip()[:COMPACTION_MAX_CHARS], "llm"
            logger.warning("会话摘要模型返回空内容，回退确定性摘要")
        except Exception as exc:
            logger.warning("会话摘要模型调用失败，回退确定性摘要：%s", exc)
    return _deterministic_summary(events, previous_summary), "deterministic"
