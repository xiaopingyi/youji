import json

from core.tool_catalog import (
    DEFERRED_LOADING_THRESHOLD,
    STATIC_MAX_TOOLS,
    STATIC_PRELOAD_TOP_K,
    TOOL_SEARCH_NAME,
    ToolCatalog,
)
from ops_agent.tools import Tool


def make_tool(
    name: str,
    description: str,
    *,
    domain: str | None = None,
    tags: tuple[str, ...] = (),
    defer: bool = False,
    source: str = "builtin",
) -> Tool:
    return Tool(
        name=name,
        description=description,
        parameters={"type": "object", "properties": {"msg": {"type": "string"}}},
        runner=lambda arguments, settings: "ok",
        source=source,
        domain=domain,
        tags=tags,
        defer_loading=defer,
    )


def make_builtins() -> dict[str, Tool]:
    return {
        "check_disk_usage": make_tool("check_disk_usage", "检查磁盘使用率", domain="server"),
        "check_service_status": make_tool(
            "check_service_status", "检查 systemd 服务状态", domain="service"
        ),
        "list_running_services": make_tool(
            "list_running_services", "列出正在运行的服务", domain="service"
        ),
        "restart_service": make_tool("restart_service", "重启 systemd 服务", domain="service"),
    }


def make_external(count: int = 5) -> dict[str, Tool]:
    tools = {}
    for index in range(count):
        name = f"custom__tool_{index}"
        tools[name] = make_tool(
            name,
            f"外部能力 {index}",
            domain="demo",
            tags=("external",),
            defer=True,
            source="custom_http",
        )
    return tools


def test_chinese_search_matches_descriptions_and_tags() -> None:
    catalog = ToolCatalog(make_builtins())

    assert catalog.search("磁盘")[0].name == "check_disk_usage"
    assert catalog.search("列出运行中的服务")[0].name == "list_running_services"
    assert catalog.search("不存在的关键词") == []


def test_bm25_prefers_specific_term_over_common_term() -> None:
    catalog = ToolCatalog(
        {
            "common_service_a": make_tool("common_service_a", "检查服务状态", domain="service"),
            "common_service_b": make_tool("common_service_b", "重启服务", domain="service"),
            "common_service_c": make_tool("common_service_c", "查看服务日志", domain="service"),
            "disk_usage": make_tool("disk_usage", "检查磁盘使用率", domain="server"),
        }
    )

    results = catalog.search("磁盘 服务")

    assert results[0].name == "disk_usage"


def test_small_catalog_is_fully_visible_without_search_tool() -> None:
    catalog = ToolCatalog(make_builtins())

    visible, preloaded = catalog.initial_visible_tools("看看磁盘")

    assert set(visible) == set(make_builtins())
    assert preloaded == []
    assert TOOL_SEARCH_NAME not in visible


def test_small_catalog_keeps_deferred_tools_visible_on_model_turn() -> None:
    external = make_external(1)
    catalog = ToolCatalog(make_builtins(), external)
    initial, preloaded = catalog.initial_visible_tools("查询 MCP 工具")
    assert len(catalog.all()) <= DEFERRED_LOADING_THRESHOLD
    assert preloaded == []
    assert catalog.visible_tools(preloaded) == initial
    assert set(external) <= set(catalog.visible_tools([]))
    assert TOOL_SEARCH_NAME not in catalog.visible_tools([])


def test_large_catalog_defers_external_tools_and_preloads_matches() -> None:
    external = make_external(7)
    external["custom__weather"] = make_tool(
        "custom__weather",
        "查询指定城市天气",
        domain="weather",
        tags=("weather",),
        defer=True,
        source="custom_http",
    )
    catalog = ToolCatalog(make_builtins(), external)
    assert len(catalog.all()) > DEFERRED_LOADING_THRESHOLD

    visible, preloaded = catalog.initial_visible_tools("")

    assert set(visible) == set(make_builtins()) | {TOOL_SEARCH_NAME}
    assert preloaded == []

    visible, preloaded = catalog.initial_visible_tools("查询天气")

    assert "custom__weather" in visible
    assert preloaded == ["custom__weather"]
    assert TOOL_SEARCH_NAME in visible


def test_search_payload_returns_schema_and_loaded_names() -> None:
    external = make_external(1)
    catalog = ToolCatalog(make_builtins(), external)

    content, names = catalog.search_payload("外部能力", top_k=3)

    payload = json.loads(content)
    assert names == ["custom__tool_0"]
    assert payload["matched"][0]["name"] == "custom__tool_0"
    assert payload["matched"][0]["parameters"]["type"] == "object"


def test_visible_tools_adds_loaded_external_tools() -> None:
    external = make_external(DEFERRED_LOADING_THRESHOLD)
    catalog = ToolCatalog(make_builtins(), external)

    visible = catalog.visible_tools(["custom__tool_0", "missing"])

    assert "custom__tool_0" in visible
    assert "custom__tool_1" not in visible
    assert "missing" not in visible
    assert TOOL_SEARCH_NAME in visible


class FakeEmbedder:
    def __init__(self, cache_key: str) -> None:
        self.cache_key = cache_key
        self.calls: list[list[str]] = []

    def embed(self, texts: list[str], **kwargs) -> list[list[float]]:
        self.calls.append(list(texts))
        vectors = []
        for text in texts:
            if "磁盘" in text or "存储" in text:
                vectors.append([1.0, 0.0, 0.0])
            elif "天气" in text:
                vectors.append([0.0, 1.0, 0.0])
            else:
                vectors.append([0.0, 0.0, 1.0])
        return vectors


class FailingEmbedder:
    cache_key = "failing-embedder"

    def embed(self, texts: list[str], **kwargs) -> list[list[float]]:
        raise RuntimeError("embedding down")


def test_hybrid_search_finds_semantic_match_without_lexical_overlap() -> None:
    catalog = ToolCatalog(
        make_builtins(),
        {
            "custom__weather": make_tool(
                "custom__weather", "查询指定城市天气", domain="weather"
            )
        },
        embedder=FakeEmbedder("hybrid-semantic"),
    )

    results = catalog.search("存储空间不足")

    assert results[0].name == "check_disk_usage"


def test_hybrid_search_falls_back_to_bm25_when_embedding_fails() -> None:
    catalog = ToolCatalog(make_builtins(), embedder=FailingEmbedder())

    results = catalog.search("磁盘")

    assert results[0].name == "check_disk_usage"


def test_hybrid_search_caches_tool_embeddings() -> None:
    embedder = FakeEmbedder("hybrid-cache")
    catalog = ToolCatalog(make_builtins(), embedder=embedder)

    catalog.search("磁盘")
    catalog.search("服务")

    assert [len(call) for call in embedder.calls] == [5, 1]


def test_initial_visible_tools_uses_bm25_without_embedding() -> None:
    external = make_external(6)
    external["custom__weather"] = make_tool(
        "custom__weather", "查询指定城市天气", domain="weather", defer=True
    )
    embedder = FakeEmbedder("preload-bm25-only")
    catalog = ToolCatalog(make_builtins(), external, embedder=embedder)

    _, preloaded = catalog.initial_visible_tools("查询天气")

    assert "custom__weather" in preloaded
    assert embedder.calls == []


def test_static_tools_never_expose_search_tool() -> None:
    external = make_external(DEFERRED_LOADING_THRESHOLD)
    external["custom__weather"] = make_tool(
        "custom__weather",
        "查询指定城市天气",
        domain="weather",
        tags=("weather",),
        defer=True,
        source="custom_http",
    )
    catalog = ToolCatalog(make_builtins(), external)

    visible = catalog.static_tools("查询北京天气")

    assert len(catalog.all()) > DEFERRED_LOADING_THRESHOLD
    assert "custom__weather" in visible
    assert TOOL_SEARCH_NAME not in visible
    assert set(visible) == set(catalog.static_tools("查询北京天气"))


def test_static_tools_return_all_for_small_catalog() -> None:
    external = make_external(1)
    catalog = ToolCatalog(make_builtins(), external)

    assert catalog.static_tools("随便问问") == catalog.all()
    assert TOOL_SEARCH_NAME not in catalog.static_tools(None)


def test_static_tools_expose_everything_up_to_limit() -> None:
    external = make_external(20)
    catalog = ToolCatalog(make_builtins(), external)
    assert len(catalog.all()) <= STATIC_MAX_TOOLS

    visible = catalog.static_tools("随便问问")

    assert visible == catalog.all()
    assert TOOL_SEARCH_NAME not in visible


def test_static_tools_prefetch_deferred_when_catalog_is_large() -> None:
    external = make_external(60)
    external["custom__weather"] = make_tool(
        "custom__weather",
        "查询指定城市天气",
        domain="weather",
        tags=("weather",),
        defer=True,
        source="custom_http",
    )
    catalog = ToolCatalog(make_builtins(), external)

    visible = catalog.static_tools("查询北京天气")

    assert len(catalog.all()) > STATIC_MAX_TOOLS
    assert "custom__weather" in visible
    assert len([n for n in visible if n.startswith("custom__tool_")]) <= STATIC_PRELOAD_TOP_K
    assert TOOL_SEARCH_NAME not in visible
