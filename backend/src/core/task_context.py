"""TaskState 驱动的上下文构建：稳定任务简报 + 摘要 + 最近事件。"""

from __future__ import annotations

from typing import Any, Mapping

from core.context_engine import build_session_context
from core.task_state import TaskState, render_task_brief
from core.tools.types import Tool


def build_task_context(
    events: list[Any],
    state: TaskState,
    *,
    system_prompt: str,
    question: str,
    tools: Mapping[str, Tool] | None,
    max_tokens: int,
    output_reserve_tokens: int,
    ref_loader: Any = None,
):
    """把 TaskState 渲染成稳定前缀，再交给现有预算守卫做最后裁剪。"""
    brief = render_task_brief(state)
    stable_prompt = f"{system_prompt}\n\n{brief}" if brief else system_prompt
    summary_override = (
        (state.summary, state.summary_covers_event_id)
        if state.summary
        else None
    )
    return build_session_context(
        events,
        system_prompt=stable_prompt,
        question=question,
        tools=tools,
        max_tokens=max_tokens,
        output_reserve_tokens=output_reserve_tokens,
        ref_loader=ref_loader,
        summary_override=summary_override,
    )
