"""上下文工具：按 ref 取回大工具结果、检索本会话历史。"""

from __future__ import annotations

from typing import Any

from core.context_store import ContextStore
from core.tools.types import (
    READ_CONTEXT_REF_TOOL,
    SEARCH_SESSION_HISTORY_TOOL,
    Tool,
)

DEFAULT_MAX_CHARS = 6000
MAX_RETURN_CHARS = 8000


def build_context_tools(
    repo: Any,
    store: ContextStore,
    session_id: str,
    *,
    has_history: bool = False,
    has_refs: bool = False,
    run_id: str | None = None,
) -> dict[str, Tool]:
    tools: dict[str, Tool] = {}

    if has_refs:

        def read_ref(arguments: dict[str, Any], settings: Any) -> str:
            del settings
            ref = str(arguments.get("ref") or "").strip()
            content = store.read(ref, session_id=session_id)
            offset = max(0, int(arguments.get("offset") or 0))
            max_chars = int(arguments.get("max_chars") or DEFAULT_MAX_CHARS)
            max_chars = max(500, min(max_chars, MAX_RETURN_CHARS))
            chunk = content[offset : offset + max_chars]
            end = offset + len(chunk)
            return (
                f"[ref={ref}，原文 {len(content)} 字符，本次返回 {offset}-{end}]\n"
                f"{chunk}"
                + ("\n…（还有更多内容，可用 offset 继续读取）" if end < len(content) else "")
            )

        tools[READ_CONTEXT_REF_TOOL] = Tool(
            name=READ_CONTEXT_REF_TOOL,
            description=(
                "按 ref 读取被折叠/存档的工具结果原文，可分页。"
                "当上下文中的工具结果只显示预览或折叠提示时使用。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "ref": {"type": "string", "description": "上下文引用编号，例如 ctx_..."},
                    "offset": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "起始字符位置，默认 0",
                    },
                    "max_chars": {
                        "type": "integer",
                        "minimum": 500,
                        "maximum": MAX_RETURN_CHARS,
                        "description": "本次最多返回字符数，默认 6000",
                    },
                },
                "required": ["ref"],
            },
            runner=read_ref,
            source="builtin",
            domain="context",
            tags=("context", "history", "readonly"),
        )

    if has_history:

        def search_history(arguments: dict[str, Any], settings: Any) -> str:
            del settings
            query = str(arguments.get("query") or "").strip()
            limit = int(arguments.get("limit") or 5)
            results = repo.search_session_events(
                session_id,
                query,
                limit=max(1, min(limit, 10)),
                exclude_run_id=run_id,
            )
            if not results:
                return "没有在本会话历史中找到匹配内容。"
            lines = ["本会话历史检索结果："]
            for item in results:
                tag = item.get("kind") or ""
                name = item.get("tool_name") or item.get("role") or ""
                ref = f" · ref={item['ref']}" if item.get("ref") else ""
                lines.append(
                    f"- [event {item.get('event_id')} · {tag} · {name}{ref}] "
                    f"{item.get('snippet') or ''}"
                )
            lines.append("提示：需要完整工具结果时调用 read_context_ref。")
            return "\n".join(lines)

        tools[SEARCH_SESSION_HISTORY_TOOL] = Tool(
            name=SEARCH_SESSION_HISTORY_TOOL,
            description=(
                "按关键词检索本会话较早的用户问题、回答和工具结果。"
                "当压缩摘要信息不足、需要找回之前排查细节时使用。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "检索关键词"},
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 10,
                        "description": "返回条数，默认 5",
                    },
                },
                "required": ["query"],
            },
            runner=search_history,
            source="builtin",
            domain="context",
            tags=("context", "history", "search", "readonly"),
        )

    return tools
