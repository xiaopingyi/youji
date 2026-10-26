from types import SimpleNamespace

import pytest

from ops_agent.config import Settings
from core.db import EMBEDDING_DIM
from core.embedding import EmbeddingClient, EmbeddingError


def make_settings() -> Settings:
    return Settings(
        base_url="https://llm.example/v1",
        api_key="k",
        model="m",
        embedding_model="fake-embed",
    )


class FakeEmbeddings:
    def __init__(self, vectors: list[list[float]]) -> None:
        self.vectors = vectors
        self.calls: list[tuple[str, list[str]]] = []

    def create(self, *, model: str, input: list[str], timeout: int | None = None):
        self.calls.append((model, list(input)))
        return SimpleNamespace(
            data=[
                SimpleNamespace(index=index, embedding=vector)
                for index, vector in enumerate(self.vectors)
            ]
        )


class FakeClient:
    def __init__(self, vectors: list[list[float]]) -> None:
        self.embeddings = FakeEmbeddings(vectors)


def test_embed_returns_vectors_and_uses_configured_model() -> None:
    vectors = [[0.1] * EMBEDDING_DIM, [0.2] * EMBEDDING_DIM]
    client = FakeClient(vectors)
    embedder = EmbeddingClient(client, make_settings())

    result = embedder.embed(["a", "b"])

    assert result == vectors
    assert client.embeddings.calls[0][0] == "fake-embed"


def test_embed_rejects_dimension_mismatch() -> None:
    embedder = EmbeddingClient(FakeClient([[0.1] * 8]), make_settings())
    with pytest.raises(EmbeddingError):
        embedder.embed(["a"])


def test_embed_empty_input_returns_empty() -> None:
    embedder = EmbeddingClient(FakeClient([]), make_settings())
    assert embedder.embed([]) == []
