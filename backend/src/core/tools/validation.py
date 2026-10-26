"""通用参数校验。

内核只校验 Schema 与通用约束；主机白名单、服务名、命令语法等
由工具通过 ``Tool.validator`` 自带。不可信来源（MCP/HTTP）只做
JSON Schema 校验，避免用内核的内部规则误伤第三方工具。
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import datetime
from typing import Any
from urllib.parse import urlsplit

from jsonschema import Draft202012Validator, FormatChecker
from jsonschema.exceptions import SchemaError

from core.tools.types import (
    READ_CONTEXT_REF_TOOL,
    SEARCH_SESSION_HISTORY_TOOL,
    Tool,
    UNTRUSTED_SOURCES,
)

_FORMAT_CHECKER = FormatChecker()


@_FORMAT_CHECKER.checks("date-time")
def _check_date_time(value: Any) -> bool:
    if not isinstance(value, str):
        return True
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


@_FORMAT_CHECKER.checks("uri")
def _check_uri(value: Any) -> bool:
    if not isinstance(value, str):
        return True
    return bool(urlsplit(value).scheme)


def tool_schemas(registry: Mapping[str, Tool]) -> list[dict[str, Any]]:
    return [
        {
            "type": "function",
            "function": {
                "name": tool.name,
                "description": tool.description,
                "parameters": tool.parameters,
            },
        }
        for tool in registry.values()
    ]


def validate_json_schema(tool: Tool, arguments: Mapping[str, Any]) -> list[str]:
    schema = tool.parameters if isinstance(tool.parameters, dict) else {}
    try:
        Draft202012Validator.check_schema(schema)
    except SchemaError as exc:
        return [f"工具 Schema 配置无效：{exc.message}"]
    validator = Draft202012Validator(schema, format_checker=_FORMAT_CHECKER)
    try:
        errors = sorted(
            validator.iter_errors(dict(arguments)),
            key=lambda error: (list(error.absolute_path), error.message),
        )
    except Exception as exc:
        return [f"参数校验失败：Schema 无法解析（{exc}）"]
    problems: list[str] = []
    for error in errors[:5]:
        path = ".".join(str(item) for item in error.absolute_path)
        if path:
            problems.append(f"参数 {path}：{error.message}")
        else:
            problems.append(f"参数校验失败：{error.message}")
    return problems


def _core_specific_problems(
    tool: Tool, arguments: Mapping[str, Any]
) -> list[str]:
    problems: list[str] = []
    if tool.name == "search_knowledge":
        query = arguments.get("query")
        if isinstance(query, str) and not query.strip():
            problems.append("query 不能为空")
        top_k = arguments.get("top_k")
        if top_k is not None and (
            not isinstance(top_k, int) or isinstance(top_k, bool) or not 1 <= top_k <= 10
        ):
            problems.append("top_k 必须是 1-10 的整数")
    if tool.name == READ_CONTEXT_REF_TOOL:
        ref = arguments.get("ref")
        if not isinstance(ref, str) or not ref.strip():
            problems.append("ref 不能为空")
        offset = arguments.get("offset")
        if offset is not None and (
            not isinstance(offset, int) or isinstance(offset, bool) or offset < 0
        ):
            problems.append("offset 必须是非负整数")
        max_chars = arguments.get("max_chars")
        if max_chars is not None and (
            not isinstance(max_chars, int)
            or isinstance(max_chars, bool)
            or not 500 <= max_chars <= 8000
        ):
            problems.append("max_chars 必须是 500-8000 的整数")
    if tool.name == SEARCH_SESSION_HISTORY_TOOL:
        query = arguments.get("query")
        if not isinstance(query, str) or not query.strip():
            problems.append("query 不能为空")
        limit = arguments.get("limit")
        if limit is not None and (
            not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 10
        ):
            problems.append("limit 必须是 1-10 的整数")
    return problems


def validate_arguments(
    tool: Tool, arguments: Mapping[str, Any], settings: Any
) -> list[str]:
    if tool.source in UNTRUSTED_SOURCES:
        return validate_json_schema(tool, arguments)

    problems: list[str] = []
    properties = tool.parameters.get("properties", {})
    for key in tool.parameters.get("required", []):
        if key not in arguments or arguments[key] in (None, ""):
            problems.append(f"缺少必填参数 {key}")
    for key, value in arguments.items():
        if key not in properties:
            problems.append(f"未知参数 {key}")
        elif properties[key].get("type") == "string" and not isinstance(value, str):
            problems.append(f"参数 {key} 应为字符串")
    problems.extend(_core_specific_problems(tool, arguments))
    if tool.validator is not None:
        problems.extend(tool.validator(arguments, settings))
    return problems
