"""把上游模型的不可用错误翻译成用户能看懂的提示。"""

from __future__ import annotations

from typing import Any


def friendly_model_error(error: Any) -> str | None:
    """命中模型侧故障时返回中文提示；普通业务错误返回 None。"""
    text = str(error or "")
    lowered = text.lower()

    if any(
        item in lowered
        for item in (
            "model_not_found",
            "no available channel",
            "no available distributor",
            "无可用渠道",
            "distributor",
        )
    ):
        return "当前模型暂时不可用（上游无可用渠道），请稍后重试或在设置中切换模型。"

    if "insufficient quota" in lowered or "quota exceeded" in lowered:
        return "当前模型额度不足，请充值或在设置中切换模型。"

    if any(
        item in lowered
        for item in ("invalid_api_key", "invalid api key", "unauthorized", "401")
    ):
        return "模型鉴权失败，请检查当前模型的 API Key 配置。"

    if any(
        item in lowered
        for item in ("rate limit", "too many requests", "429")
    ):
        return "当前模型触发限流，请稍后重试或在设置中切换模型。"

    if any(
        item in lowered
        for item in (
            "503",
            "service unavailable",
            "overloaded",
            "temporarily unavailable",
        )
    ):
        return "当前模型服务暂时不可用，请稍后重试或在设置中切换模型。"

    if any(item in lowered for item in ("timeout", "timed out", "read timed out")):
        return "模型响应超时，请稍后重试。"

    if any(
        item in lowered
        for item in (
            "connection error",
            "connection refused",
            "failed to connect",
            "connect error",
        )
    ):
        return "无法连接模型服务，请检查网络或稍后重试。"

    return None
