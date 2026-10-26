"""AI 风险复核（只提供信息，不改变策略决策）。"""

from __future__ import annotations

from typing import Any, Mapping


def review_command(
    *,
    client: Any,
    settings: Any,
    tool: str,
    arguments: Mapping[str, Any],
    parser_status: str,
    mode: str,
    matched_rules: list[str] | None = None,
) -> dict[str, Any] | None:
    from core.extensions.registry import risk_reviewers

    for reviewer in risk_reviewers():
        return reviewer.review(
            client=client,
            settings=settings,
            tool=tool,
            arguments=arguments,
            parser_status=parser_status,
            mode=mode,
            matched_rules=list(matched_rules or []),
        )
    return None
