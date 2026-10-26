"""工具目录：聚合内置、MCP、自定义工具，并按需检索、延迟加载。"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import re
import time
from collections import Counter
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from core.tools.types import Tool

logger = logging.getLogger(__name__)

TOOL_SEARCH_NAME = "search_tools"
DEFERRED_LOADING_THRESHOLD = 10
PRELOAD_TOP_K = 3
# 固定工具集模式：总数不多时全量暴露；过大时按问题挑选，避免上下文被工具定义撑爆。
STATIC_MAX_TOOLS = 30
STATIC_PRELOAD_CANDIDATES = 24
STATIC_PRELOAD_TOP_K = 8
RRF_K = 60
BM25_FUSION_DEPTH = 20
VECTOR_TOP_K = 10
EMBEDDING_RETRY_SECONDS = 60.0
TOOL_EMBEDDING_TIMEOUT_SECONDS = 4.0

_EMBEDDING_CACHE: dict[tuple[str, str], tuple[float, ...]] = {}
_EMBEDDING_DISABLED_UNTIL: dict[str, float] = {}

TOOL_SEARCH_PROMPT = """
工具发现：
- 当前只加载了常用工具。如果缺少合适的工具，先调用 search_tools 检索工具目录（内置、MCP、自定义工具）。
- search_tools 返回的工具会在下一轮加入可用列表；不要调用列表之外的工具名。"""

_WORD_RE = re.compile(r"[a-z0-9_]+")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]+")


@dataclass(frozen=True)
class ToolDescriptor:
    name: str
    description: str
    source: str
    domain: str | None
    tags: tuple[str, ...]
    read_only: bool
    destructive: bool
    requires_approval: bool
    version: str

    @classmethod
    def from_tool(cls, tool: Tool) -> "ToolDescriptor":
        return cls(
            name=tool.name,
            description=tool.description,
            source=tool.source,
            domain=tool.domain,
            tags=tool.tags,
            read_only=tool.read_only,
            destructive=tool.destructive,
            requires_approval=tool.requires_approval,
            version=tool.version,
        )

    def as_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "description": self.description,
            "source": self.source,
            "domain": self.domain,
            "tags": list(self.tags),
            "read_only": self.read_only,
            "destructive": self.destructive,
            "requires_approval": self.requires_approval,
            "version": self.version,
        }


def _tokens(text: str) -> list[str]:
    lowered = text.lower()
    tokens = _WORD_RE.findall(lowered)
    for segment in _CJK_RE.findall(lowered):
        tokens.append(segment)
        if len(segment) > 1:
            tokens.extend(segment[i : i + 2] for i in range(len(segment) - 1))
    return tokens


def _query_terms(text: str) -> set[str]:
    return {token for token in _tokens(text) if token}


def _tool_embedding_text(tool: Tool) -> str:
    return "\n".join(
        [tool.name, tool.description, tool.domain or "", " ".join(tool.tags)]
    ).strip()


def _cosine(left: tuple[float, ...] | list[float], right: tuple[float, ...] | list[float]) -> float:
    if len(left) != len(right):
        return 0.0
    dot = sum(a * b for a, b in zip(left, right))
    left_norm = math.sqrt(sum(value * value for value in left))
    right_norm = math.sqrt(sum(value * value for value in right))
    if not left_norm or not right_norm:
        return 0.0
    return dot / (left_norm * right_norm)


class ToolCatalog:
    def __init__(self, *groups: Mapping[str, Tool], embedder: Any = None) -> None:
        merged: dict[str, Tool] = {}
        for group in groups:
            for name, tool in group.items():
                if name in merged and merged[name] is not tool:
                    raise ValueError(f"工具名冲突：{name}")
                merged[name] = tool
        self._tools = merged
        self._embedder = embedder
        self._search_tool: Tool | None = None

    def all(self) -> dict[str, Tool]:
        return dict(self._tools)

    def add_tool(self, tool: Tool) -> None:
        """运行期补充工具（例如产生大结果后启用 read_context_ref）。"""
        existing = self._tools.get(tool.name)
        if existing is not None and existing is not tool:
            raise ValueError(f"工具名冲突：{tool.name}")
        self._tools[tool.name] = tool

    def descriptors(self) -> list[ToolDescriptor]:
        return [ToolDescriptor.from_tool(tool) for tool in self._tools.values()]

    def has_deferred_tools(self) -> bool:
        return any(tool.defer_loading for tool in self._tools.values())

    def search(self, query: str, *, top_k: int = 6, hybrid: bool = True) -> list[Tool]:
        """BM25 + 向量 RRF 混合检索；向量不可用时自动退回 BM25。"""
        lowered = query.strip().lower()
        if not lowered:
            return []
        ranked = self._bm25_ranking(lowered)
        vector_ranked = (
            self._vector_ranking(lowered, limit=max(VECTOR_TOP_K, top_k))
            if hybrid
            else []
        )
        if not vector_ranked:
            return [tool for tool, _ in ranked[:top_k]]
        fused: dict[str, float] = {}
        for rank, (tool, _) in enumerate(ranked[:BM25_FUSION_DEPTH], start=1):
            fused[tool.name] = fused.get(tool.name, 0.0) + 1 / (RRF_K + rank)
        for rank, (tool, _) in enumerate(vector_ranked, start=1):
            fused[tool.name] = fused.get(tool.name, 0.0) + 1 / (RRF_K + rank)
        ordered = sorted(fused, key=lambda name: (-fused[name], name))
        return [self._tools[name] for name in ordered[:top_k]]

    def _bm25_ranking(self, lowered: str) -> list[tuple[Tool, float]]:
        terms = _query_terms(lowered)
        if not terms:
            return []

        documents: list[tuple[Tool, Counter[str], int]] = []
        document_frequency: Counter[str] = Counter()
        for tool in self._tools.values():
            counts: Counter[str] = Counter()
            for token in _tokens(tool.name):
                counts[token] += 3
            metadata = " ".join([tool.domain or "", *tool.tags])
            for token in _tokens(metadata):
                counts[token] += 2
            for token in _tokens(tool.description):
                counts[token] += 1
            documents.append((tool, counts, sum(counts.values())))
            for term in terms:
                if term in counts:
                    document_frequency[term] += 1

        total = len(documents)
        average_length = (
            sum(length for _, _, length in documents) / total if total else 0.0
        )
        k1, b = 1.5, 0.75
        scored: list[tuple[float, str, Tool]] = []
        for tool, counts, length in documents:
            score = 0.0
            name = tool.name.lower()
            description = tool.description.lower()
            if lowered in name:
                score += 8.0
            elif lowered in description:
                score += 4.0
            for term in terms:
                frequency = counts.get(term, 0)
                if not frequency:
                    continue
                term_df = document_frequency[term]
                idf = math.log(1 + (total - term_df + 0.5) / (term_df + 0.5))
                normalization = k1 * (
                    1 - b + b * (length / average_length if average_length else 0)
                )
                score += idf * (frequency * (k1 + 1)) / (frequency + normalization)
            if score > 0:
                scored.append((score, name, tool))
        scored.sort(key=lambda item: (-item[0], item[1]))
        return [(tool, score) for score, _, tool in scored]

    def _vector_ranking(self, query: str, *, limit: int) -> list[tuple[Tool, float]]:
        embedder = self._embedder
        if embedder is None:
            return []
        cache_key = str(getattr(embedder, "cache_key", "default"))
        if _EMBEDDING_DISABLED_UNTIL.get(cache_key, 0.0) > time.monotonic():
            return []
        tools = list(self._tools.values())
        texts = [_tool_embedding_text(tool) for tool in tools]
        hashes = [hashlib.sha1(text.encode("utf-8")).hexdigest() for text in texts]
        missing = [
            (hash_value, text)
            for hash_value, text in zip(hashes, texts)
            if (cache_key, hash_value) not in _EMBEDDING_CACHE
        ]
        try:
            vectors = embedder.embed(
                [query, *[text for _, text in missing]],
                timeout_seconds=TOOL_EMBEDDING_TIMEOUT_SECONDS,
                attempts=1,
            )
        except Exception as exc:
            logger.warning("工具向量检索不可用，回退 BM25：%s", exc)
            _EMBEDDING_DISABLED_UNTIL[cache_key] = (
                time.monotonic() + EMBEDDING_RETRY_SECONDS
            )
            return []
        if len(vectors) != len(missing) + 1:
            logger.warning("工具向量数量不匹配，回退 BM25")
            return []
        query_vector = vectors[0]
        for (hash_value, _), vector in zip(missing, vectors[1:]):
            _EMBEDDING_CACHE[(cache_key, hash_value)] = tuple(vector)
        scored: list[tuple[float, str, Tool]] = []
        for tool, hash_value in zip(tools, hashes):
            vector = _EMBEDDING_CACHE.get((cache_key, hash_value))
            if vector is None:
                continue
            scored.append((_cosine(query_vector, vector), tool.name, tool))
        scored.sort(key=lambda item: (-item[0], item[1]))
        return [(tool, score) for score, _, tool in scored[:limit]]

    def search_payload(self, query: str, *, top_k: int = 6) -> tuple[str, list[str]]:
        matches = self.search(query, top_k=top_k)
        payload = {
            "query": query,
            "matched": [
                {**ToolDescriptor.from_tool(tool).as_dict(), "parameters": tool.parameters}
                for tool in matches
            ],
            "note": (
                "匹配工具已加入下一轮可用工具列表。"
                if matches
                else "没有匹配工具，可以换关键词重试。"
            ),
        }
        return json.dumps(payload, ensure_ascii=False), [tool.name for tool in matches]

    def search_tool(self) -> Tool:
        if self._search_tool is None:
            def run(arguments: dict[str, Any], settings: Any) -> str:
                del settings
                content, _ = self.search_payload(
                    str(arguments.get("query") or ""),
                    top_k=int(arguments.get("top_k") or 6),
                )
                return content

            self._search_tool = Tool(
                name=TOOL_SEARCH_NAME,
                description=(
                    "按关键词检索工具目录（内置、MCP、自定义工具）。当现有工具不够用时先调用它；"
                    "匹配到的工具会在下一轮加入可用列表。"
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "能力关键词，例如 磁盘、日志、echo"},
                        "top_k": {
                            "type": "integer",
                            "description": "最多返回几个工具（1-10）",
                            "minimum": 1,
                            "maximum": 10,
                        },
                    },
                    "required": ["query"],
                },
                runner=run,
                source="builtin",
                domain="meta",
                tags=("meta", "search"),
            )
        return self._search_tool

    def initial_visible_tools(self, question: str | None) -> tuple[dict[str, Tool], list[str]]:
        """返回首轮可见工具与预先加载的延迟工具。

        小目录直接全量暴露，避免为一次简单问答多花一轮检索；目录变大后只保留
        常驻工具，并按用户问题预取少量相关工具，其余交给 search_tools。
        """
        tools = self.all()
        if len(tools) <= DEFERRED_LOADING_THRESHOLD:
            return tools, []
        visible = {name: tool for name, tool in tools.items() if not tool.defer_loading}
        preloaded: list[str] = []
        if question:
            for tool in self.search(question, top_k=PRELOAD_TOP_K, hybrid=False):
                if tool.defer_loading:
                    visible[tool.name] = tool
                    preloaded.append(tool.name)
        if self.has_deferred_tools():
            visible[TOOL_SEARCH_NAME] = self.search_tool()
        return visible, preloaded

    def static_tools(self, question: str | None = None) -> dict[str, Tool]:
        """固定工具集：常驻工具 + 按问题预取的延迟工具，永不含 search_tools。

        用于不支持运行中变更工具列表的模型网关（如 Pipio）。
        """
        tools = self.all()
        if len(tools) <= STATIC_MAX_TOOLS:
            return tools
        visible = {name: tool for name, tool in tools.items() if not tool.defer_loading}
        if question:
            added = 0
            for tool in self.search(
                question, top_k=STATIC_PRELOAD_CANDIDATES, hybrid=False
            ):
                if not tool.defer_loading or tool.name in visible:
                    continue
                visible[tool.name] = tool
                added += 1
                if added >= STATIC_PRELOAD_TOP_K:
                    break
        return visible

    def visible_tools(self, loaded_names: list[str] | tuple[str, ...]) -> dict[str, Tool]:
        tools = self.all()
        if len(tools) <= DEFERRED_LOADING_THRESHOLD:
            return tools
        visible = {name: tool for name, tool in self._tools.items() if not tool.defer_loading}
        for name in loaded_names:
            tool = self._tools.get(name)
            if tool is not None:
                visible[name] = tool
        if self.has_deferred_tools():
            visible[TOOL_SEARCH_NAME] = self.search_tool()
        return visible
