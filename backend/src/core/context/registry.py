"""上下文片段注册与按优先级拼接。"""

from __future__ import annotations

from typing import Any

from core.context.contracts import PromptSection


def compose(
    settings: Any,
    *,
    workspace: Any = None,
    session: Any = None,
    min_priority: int | None = None,
    max_priority: int | None = None,
) -> str:
    from core.extensions.registry import context_providers

    sections: list[PromptSection] = []
    for provider in context_providers():
        sections.extend(
            provider.sections(settings, workspace=workspace, session=session)
        )
    filtered = [
        section
        for section in sections
        if (min_priority is None or section.priority >= min_priority)
        and (max_priority is None or section.priority <= max_priority)
        and section.text
    ]
    filtered.sort(key=lambda section: section.priority)
    return "".join(section.text for section in filtered)
