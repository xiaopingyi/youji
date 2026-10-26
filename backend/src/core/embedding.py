"""嵌入客户端：封装 embedding 调用并校验维度。"""

from __future__ import annotations

from typing import Any

from openai import APIConnectionError, APITimeoutError, OpenAI

from core.config import Settings
from core.db import EMBEDDING_DIM

BATCH_SIZE = 16
REQUEST_TIMEOUT_SECONDS = 60
MAX_ATTEMPTS = 2


class EmbeddingError(RuntimeError):
    pass


def build_embedding_client(settings: Settings) -> "EmbeddingClient":
    if not settings.embedding_base_url or not settings.embedding_model:
        raise EmbeddingError("未配置嵌入服务，请先在设置中填写嵌入地址与模型")
    client = OpenAI(
        base_url=settings.embedding_base_url,
        api_key=settings.embedding_api_key or "not-needed",
    )
    return EmbeddingClient(client, settings)


class EmbeddingClient:
    def __init__(self, client: Any, settings: Settings) -> None:
        self._client = client
        self._settings = settings

    @property
    def cache_key(self) -> str:
        return f"{self._settings.embedding_base_url or ''}|{self._settings.embedding_model}"

    def embed(
        self,
        texts: list[str],
        *,
        timeout_seconds: float | None = None,
        attempts: int | None = None,
    ) -> list[list[float]]:
        if not texts:
            return []
        vectors: list[list[float]] = []
        for start in range(0, len(texts), BATCH_SIZE):
            batch = texts[start : start + BATCH_SIZE]
            response = self._request(
                batch, timeout_seconds=timeout_seconds, attempts=attempts
            )
            ordered = sorted(response.data, key=lambda item: item.index)
            for item in ordered:
                vector = list(item.embedding)
                if len(vector) != EMBEDDING_DIM:
                    raise EmbeddingError(
                        f"嵌入维度不匹配：期望 {EMBEDDING_DIM}，实际 {len(vector)}"
                        "（请检查 OPS_AGENT_EMBEDDING_MODEL 或迁移表结构）"
                    )
                vectors.append(vector)
        if len(vectors) != len(texts):
            raise EmbeddingError("嵌入服务返回数量与请求不一致")
        return vectors

    def _request(
        self,
        batch: list[str],
        *,
        timeout_seconds: float | None = None,
        attempts: int | None = None,
    ) -> Any:
        max_attempts = attempts if attempts is not None else MAX_ATTEMPTS
        timeout = timeout_seconds if timeout_seconds is not None else REQUEST_TIMEOUT_SECONDS
        for attempt in range(1, max_attempts + 1):
            try:
                return self._client.embeddings.create(
                    model=self._settings.embedding_model,
                    input=batch,
                    timeout=timeout,
                )
            except (APITimeoutError, APIConnectionError) as exc:
                if attempt >= max_attempts:
                    raise EmbeddingError(f"嵌入服务连接失败（已重试）：{exc}") from exc
            except Exception as exc:
                raise EmbeddingError(f"嵌入服务调用失败：{exc}") from exc
        raise EmbeddingError("嵌入服务不可用")
