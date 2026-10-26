"""对话模型客户端：统一超时与重试，避免单次调用无限阻塞 Worker。"""

from __future__ import annotations

from openai import OpenAI

from core.config import Settings

CHAT_TIMEOUT_SECONDS = 120.0


def build_chat_client(settings: Settings) -> OpenAI:
    return OpenAI(
        base_url=settings.base_url,
        api_key=settings.api_key or "not-needed",
        timeout=CHAT_TIMEOUT_SECONDS,
        max_retries=1,
    )
