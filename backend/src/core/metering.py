"""模型用量提取：优先使用 provider 返回的真实 usage，缺失时按字符估算并标记来源。"""

from __future__ import annotations

from typing import Any


def _messages_text(messages: list[dict[str, Any]]) -> str:
    parts: list[str] = []
    for message in messages:
        content = message.get("content")
        if isinstance(content, str):
            parts.append(content)
    return "\n".join(parts)


def estimate_tokens(text: str) -> int:
    """粗略估算：中英文混合按 2 字符约 1 token 计算。"""
    return max(1, len(text or "") // 2)


def usage_from_usage(
    usage: Any | None, *, messages: list[dict[str, Any]], completion_text: str
) -> dict[str, Any]:
    total_tokens = int(getattr(usage, "total_tokens", 0) or 0) if usage is not None else 0
    if usage is not None and total_tokens > 0:
        return {
            "prompt_tokens": int(getattr(usage, "prompt_tokens", 0) or 0),
            "completion_tokens": int(getattr(usage, "completion_tokens", 0) or 0),
            "total_tokens": total_tokens,
            "usage_source": "provider",
        }
    prompt_estimate = estimate_tokens(_messages_text(messages))
    completion_estimate = estimate_tokens(completion_text)
    return {
        "prompt_tokens": prompt_estimate,
        "completion_tokens": completion_estimate,
        "total_tokens": prompt_estimate + completion_estimate,
        "usage_source": "estimated",
    }


def usage_from_response(
    response: Any, *, messages: list[dict[str, Any]], completion_text: str
) -> dict[str, Any]:
    return usage_from_usage(
        getattr(response, "usage", None),
        messages=messages,
        completion_text=completion_text,
    )
