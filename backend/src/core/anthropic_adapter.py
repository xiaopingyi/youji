"""Anthropic Messages 协议适配。

对外暴露与 OpenAI SDK 相同的 ``chat.completions.create`` 调用面，内部把
messages/tools/thinking 转成 Anthropic Messages API，并把流式事件翻译回
OpenAI 兼容的 chunk，供 ``core.streaming`` 复用同一套解析与取消逻辑。
"""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any, Iterator

import httpx

ANTHROPIC_VERSION = "2023-06-01"
DEFAULT_TIMEOUT_SECONDS = 120.0
_EFFORT_BUDGETS = {
    "low": 1024,
    "medium": 4096,
    "high": 8192,
    "xhigh": 16384,
}
_FINISH_REASONS = {
    "end_turn": "stop",
    "stop_sequence": "stop",
    "tool_use": "tool_calls",
    "max_tokens": "length",
    "pause_turn": "stop",
    "refusal": "content_filter",
}


class AnthropicAPIError(RuntimeError):
    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        body: Any = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.body = body


def _text_content(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts: list[str] = []
        for item in value:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict) and item.get("type") == "text":
                parts.append(str(item.get("text") or ""))
        return "".join(parts)
    return str(value)


def _parse_arguments(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if not isinstance(raw, str) or not raw.strip():
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _merge_same_role(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    merged: list[dict[str, Any]] = []
    for message in messages:
        if merged and merged[-1]["role"] == message["role"]:
            previous = merged[-1]["content"]
            current = message["content"]
            if isinstance(previous, str) and isinstance(current, str):
                merged[-1]["content"] = f"{previous}\n{current}"
                continue
            if isinstance(previous, str):
                previous = [{"type": "text", "text": previous}]
            if isinstance(current, str):
                current = [{"type": "text", "text": current}]
            merged[-1]["content"] = list(previous) + list(current)
            continue
        merged.append(dict(message))
    return merged


def convert_messages(messages: list[dict[str, Any]]) -> tuple[str, list[dict[str, Any]]]:
    system_parts: list[str] = []
    converted: list[dict[str, Any]] = []
    for message in messages or []:
        role = str(message.get("role") or "user")
        if role in {"system", "developer"}:
            text = _text_content(message.get("content"))
            if text:
                system_parts.append(text)
            continue
        if role == "tool":
            block = {
                "type": "tool_result",
                "tool_use_id": str(message.get("tool_call_id") or ""),
                "content": _text_content(message.get("content")),
            }
            if (
                converted
                and converted[-1]["role"] == "user"
                and isinstance(converted[-1]["content"], list)
                and all(
                    isinstance(item, dict) and item.get("type") == "tool_result"
                    for item in converted[-1]["content"]
                )
            ):
                converted[-1]["content"].append(block)
            else:
                converted.append({"role": "user", "content": [block]})
            continue
        if role == "assistant":
            blocks: list[dict[str, Any]] = []
            text = _text_content(message.get("content"))
            if text:
                blocks.append({"type": "text", "text": text})
            for call in message.get("tool_calls") or []:
                function = call.get("function") or {}
                blocks.append(
                    {
                        "type": "tool_use",
                        "id": str(call.get("id") or ""),
                        "name": str(function.get("name") or ""),
                        "input": _parse_arguments(function.get("arguments")),
                    }
                )
            if blocks:
                converted.append({"role": "assistant", "content": blocks})
            continue
        content = message.get("content")
        if isinstance(content, list):
            blocks = []
            for item in content:
                if isinstance(item, str) and item:
                    blocks.append({"type": "text", "text": item})
                elif isinstance(item, dict) and item.get("type") == "text":
                    text = str(item.get("text") or "")
                    if text:
                        blocks.append({"type": "text", "text": text})
            if blocks:
                converted.append({"role": "user", "content": blocks})
        else:
            text = _text_content(content)
            if text:
                converted.append({"role": "user", "content": text})
    return "\n\n".join(system_parts), _merge_same_role(converted)


def convert_tools(tools: Any) -> list[dict[str, Any]]:
    converted: list[dict[str, Any]] = []
    for tool in tools or []:
        if not isinstance(tool, dict):
            continue
        kind = tool.get("type")
        if kind not in (None, "function"):
            continue
        function = tool.get("function") if isinstance(tool.get("function"), dict) else tool
        name = str(function.get("name") or "").strip()
        if not name:
            continue
        item: dict[str, Any] = {
            "name": name,
            "input_schema": function.get("parameters")
            or {"type": "object", "properties": {}},
        }
        description = str(function.get("description") or "").strip()
        if description:
            item["description"] = description
        converted.append(item)
    return converted


def _usage(prompt: int, completion: int) -> Any:
    return SimpleNamespace(
        prompt_tokens=max(0, int(prompt or 0)),
        completion_tokens=max(0, int(completion or 0)),
        total_tokens=max(0, int(prompt or 0)) + max(0, int(completion or 0)),
    )


def _reasoning_budget(options: dict[str, Any]) -> int:
    budget = int(options.get("reasoning_budget_tokens") or 0)
    if budget > 0:
        return budget
    effort = str(options.get("reasoning_effort") or "").lower()
    return _EFFORT_BUDGETS.get(effort, 0)


def build_payload(options: dict[str, Any]) -> dict[str, Any]:
    system, messages = convert_messages(options.get("messages") or [])
    max_tokens = max(1, int(options.get("max_tokens") or 4096))
    payload: dict[str, Any] = {
        "model": str(options.get("model") or ""),
        "max_tokens": max_tokens,
        "messages": messages,
    }
    if system:
        payload["system"] = system
    if options.get("temperature") is not None:
        payload["temperature"] = options["temperature"]
    tools = convert_tools(options.get("tools"))
    if tools:
        payload["tools"] = tools
    extra = options.get("extra_body")
    if isinstance(extra, dict):
        payload.update(extra)
    budget = _reasoning_budget(options)
    explicit_budget = int(options.get("reasoning_budget_tokens") or 0) > 0
    if budget > 0 and not explicit_budget and max_tokens > 1024:
        # 强度档位按输出上限收敛，避免把 max_tokens 顶到模型上限之外。
        budget = min(budget, max_tokens - 1024)
    if budget > 0 and "thinking" not in payload:
        payload["thinking"] = {"type": "enabled", "budget_tokens": budget}
    if isinstance(payload.get("thinking"), dict) and payload["thinking"].get("type") == "enabled":
        payload["max_tokens"] = max(
            int(payload["max_tokens"]), budget + 1024 if budget else 1024
        )
        # Anthropic 扩展思考只接受 temperature=1。
        if payload.get("temperature") not in (None, 1, 1.0):
            payload["temperature"] = 1
    return payload


def _chunk(
    *,
    content: str | None = None,
    reasoning: str | None = None,
    tool_calls: list[dict[str, Any]] | None = None,
    finish_reason: str | None = None,
    usage: Any = None,
) -> Any:
    delta = SimpleNamespace(
        content=content,
        reasoning_content=reasoning,
        reasoning=reasoning,
        tool_calls=[
            SimpleNamespace(
                index=item["index"],
                id=item.get("id"),
                type="function",
                function=SimpleNamespace(
                    name=item.get("name"),
                    arguments=item.get("arguments"),
                ),
            )
            for item in (tool_calls or [])
        ],
    )
    return SimpleNamespace(
        choices=[
            SimpleNamespace(index=0, delta=delta, finish_reason=finish_reason)
        ],
        usage=usage,
    )


class AnthropicClient:
    """与 OpenAI SDK 对齐的最小客户端。"""

    def __init__(
        self,
        base_url: str | None,
        api_key: str | None,
        *,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.base_url = str(base_url or "").rstrip("/")
        self.api_key = str(api_key or "")
        self.timeout = float(timeout)
        self.extra_headers = dict(extra_headers or {})
        completions = _Completions(self)
        self.chat = SimpleNamespace(completions=completions)

    def _url(self) -> str:
        if self.base_url.endswith("/v1"):
            return f"{self.base_url}/messages"
        return f"{self.base_url or 'https://api.anthropic.com'}/v1/messages"

    def _headers(self) -> dict[str, str]:
        headers = {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "anthropic-version": ANTHROPIC_VERSION,
        }
        if self.api_key:
            headers["x-api-key"] = self.api_key
        headers.update(self.extra_headers)
        return headers

    @staticmethod
    def _error(response: httpx.Response) -> AnthropicAPIError:
        try:
            response.read()
        except Exception:
            pass
        try:
            body: Any = response.json()
        except Exception:
            try:
                body = response.text
            except Exception:
                body = ""
        message = ""
        if isinstance(body, dict):
            error = body.get("error")
            if isinstance(error, dict):
                message = str(error.get("message") or "")
            message = message or str(body.get("message") or "")
        message = message or response.text or "Anthropic 请求失败"
        return AnthropicAPIError(
            f"HTTP {response.status_code}：{message}"[:500],
            status_code=response.status_code,
            body=body,
        )

    def _complete(self, payload: dict[str, Any], timeout: float) -> Any:
        try:
            response = httpx.post(
                self._url(),
                headers=self._headers(),
                json=payload,
                timeout=timeout,
            )
        except httpx.HTTPError as exc:
            raise AnthropicAPIError(f"无法连接 Anthropic：{exc}") from exc
        if response.status_code >= 400:
            raise self._error(response)
        data = response.json()
        blocks = data.get("content") or []
        text_parts: list[str] = []
        thinking_parts: list[str] = []
        tool_calls: list[Any] = []
        for block in blocks:
            if not isinstance(block, dict):
                continue
            kind = block.get("type")
            if kind == "text":
                text_parts.append(str(block.get("text") or ""))
            elif kind == "thinking":
                thinking_parts.append(str(block.get("thinking") or ""))
            elif kind == "tool_use":
                tool_calls.append(
                    SimpleNamespace(
                        id=str(block.get("id") or ""),
                        function=SimpleNamespace(
                            name=str(block.get("name") or ""),
                            arguments=json.dumps(
                                block.get("input") or {}, ensure_ascii=False
                            ),
                        ),
                        type="function",
                    )
                )
        usage = data.get("usage") or {}
        message = SimpleNamespace(
            content="".join(text_parts),
            reasoning_content="".join(thinking_parts),
            tool_calls=tool_calls,
        )
        return SimpleNamespace(
            choices=[
                SimpleNamespace(
                    message=message,
                    finish_reason=_FINISH_REASONS.get(
                        str(data.get("stop_reason") or ""), "stop"
                    ),
                )
            ],
            usage=_usage(
                int(usage.get("input_tokens") or 0),
                int(usage.get("output_tokens") or 0),
            ),
        )

    def _stream(self, payload: dict[str, Any], timeout: float) -> Iterator[Any]:
        tools: dict[int, int] = {}
        tool_count = 0
        prompt_tokens = 0
        output_tokens = 0
        usage = _usage(0, 0)
        stream_payload = {**payload, "stream": True}
        try:
            with httpx.Client(timeout=timeout) as client:
                with client.stream(
                    "POST",
                    self._url(),
                    headers=self._headers(),
                    json=stream_payload,
                ) as response:
                    if response.status_code >= 400:
                        raise self._error(response)
                    for line in response.iter_lines():
                        if not line.startswith("data:"):
                            continue
                        raw = line[5:].strip()
                        if not raw or raw == "[DONE]":
                            continue
                        try:
                            event = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        kind = str(event.get("type") or "")
                        if kind == "message_start":
                            message = event.get("message") or {}
                            current = message.get("usage") or {}
                            prompt_tokens = int(current.get("input_tokens") or 0)
                            usage = _usage(
                                prompt_tokens,
                                int(current.get("output_tokens") or 0),
                            )
                        elif kind == "content_block_start":
                            index = int(event.get("index") or 0)
                            block = event.get("content_block") or {}
                            if block.get("type") == "tool_use":
                                tools[index] = tool_count
                                tool_count += 1
                                yield _chunk(
                                    tool_calls=[
                                        {
                                            "index": tools[index],
                                            "id": str(block.get("id") or ""),
                                            "name": str(block.get("name") or ""),
                                            "arguments": "",
                                        }
                                    ]
                                )
                        elif kind == "content_block_delta":
                            index = int(event.get("index") or 0)
                            delta = event.get("delta") or {}
                            delta_type = str(delta.get("type") or "")
                            if delta_type == "text_delta":
                                yield _chunk(content=str(delta.get("text") or ""))
                            elif delta_type == "thinking_delta":
                                yield _chunk(
                                    reasoning=str(delta.get("thinking") or "")
                                )
                            elif delta_type == "input_json_delta":
                                yield _chunk(
                                    tool_calls=[
                                        {
                                            "index": tools.get(index, 0),
                                            "arguments": str(
                                                delta.get("partial_json") or ""
                                            ),
                                        }
                                    ]
                                )
                        elif kind == "message_delta":
                            delta = event.get("delta") or {}
                            current = event.get("usage") or {}
                            output_tokens = int(current.get("output_tokens") or 0)
                            usage = _usage(prompt_tokens, output_tokens)
                            yield _chunk(
                                finish_reason=_FINISH_REASONS.get(
                                    str(delta.get("stop_reason") or ""), None
                                ),
                                usage=usage,
                            )
                        elif kind == "error":
                            error = event.get("error") or {}
                            raise AnthropicAPIError(
                                str(error.get("message") or "Anthropic 流式错误"),
                                status_code=500,
                                body=event,
                            )
        except httpx.HTTPError as exc:
            raise AnthropicAPIError(f"无法连接 Anthropic：{exc}") from exc

    def _create(self, options: dict[str, Any]) -> Any:
        options = dict(options)
        timeout = float(options.pop("timeout", self.timeout) or self.timeout)
        payload = build_payload(options)
        if options.get("stream"):
            return self._stream(payload, timeout)
        return self._complete(payload, timeout)


class _Completions:
    def __init__(self, client: AnthropicClient) -> None:
        self._client = client

    def create(self, **options: Any) -> Any:
        return self._client._create(options)


__all__ = [
    "AnthropicAPIError",
    "AnthropicClient",
    "build_payload",
    "convert_messages",
    "convert_tools",
]
