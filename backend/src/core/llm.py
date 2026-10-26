"""对话模型客户端：统一超时、重试与降级，避免单次调用无限阻塞 Worker。

两层容错分工不同，不要混为一谈：
- SDK 层 ``max_retries``：同一个模型端点的瞬时抖动（连接重置、5xx）；
- 本模块 ``run_model_turn``：SDK 重试仍失败时，换备用模型再试一次。
  网关单点故障、模型下线、配额耗尽只能靠换模型绕开。
"""

from __future__ import annotations

import logging
from typing import Any, Callable

from openai import OpenAI

from core.config import Settings
from core.streaming import ModelTurn, StreamAborted, create_model_turn
from core.tools.errors import describe, is_transient_model_error

logger = logging.getLogger(__name__)

CHAT_TIMEOUT_SECONDS = 120.0


def build_chat_client(settings: Settings) -> OpenAI:
    return OpenAI(
        base_url=settings.base_url,
        api_key=settings.api_key or "not-needed",
        timeout=CHAT_TIMEOUT_SECONDS,
        max_retries=1,
    )


def run_model_turn(
    client: Any,
    request_options: dict[str, Any],
    *,
    settings: Any,
    on_content: Callable[[str], None] | None = None,
    on_reasoning: Callable[[str], None] | None = None,
    should_stop: Callable[[], bool] | None = None,
    on_fallback: Callable[[str, str], None] | None = None,
) -> ModelTurn:
    """调用模型；瞬态失败且配置了 ``fallback_model`` 时降级重试一次。

    只对瞬态错误降级：参数错误换模型也一样错，重试只是浪费钱。
    用户取消（``StreamAborted``）永远不重试。
    """
    primary = str(request_options.get("model") or "")
    try:
        return create_model_turn(
            client,
            request_options,
            on_content=on_content,
            on_reasoning=on_reasoning,
            should_stop=should_stop,
        )
    except StreamAborted:
        raise
    except Exception as exc:
        fallback = str(getattr(settings, "fallback_model", "") or "").strip()
        if not fallback or fallback == primary or not is_transient_model_error(exc):
            raise
        logger.warning("主模型调用失败，降级到 %s：%s", fallback, describe(exc))
        if on_fallback is not None:
            try:
                on_fallback(primary, fallback)
            except Exception:
                logger.exception("记录模型降级事件失败")
        return create_model_turn(
            client,
            {**request_options, "model": fallback},
            on_content=on_content,
            on_reasoning=on_reasoning,
            should_stop=should_stop,
        )


__all__ = ["CHAT_TIMEOUT_SECONDS", "build_chat_client", "run_model_turn"]
