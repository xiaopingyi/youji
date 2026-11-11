"""Anthropic Messages 适配：消息/tools/thinking 转换与流式解析。"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from core.anthropic_adapter import (
    AnthropicAPIError,
    AnthropicClient,
    build_payload,
)
from core.config import Settings
from core.llm import (
    apply_model_options,
    build_chat_client,
    model_tools_enabled,
)
from core.streaming import create_model_turn


def _serve(behavior):
    captured: list[dict[str, object]] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("content-length") or 0)
            body = json.loads(self.rfile.read(length) or b"{}")
            captured.append(
                {
                    "path": self.path,
                    "headers": {key.lower(): value for key, value in self.headers.items()},
                    "body": body,
                }
            )
            status, content_type, payload = behavior(body)
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format: str, *args) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread, captured


def _stop(server, thread) -> None:
    server.shutdown()
    server.server_close()
    thread.join(timeout=3)


def test_build_payload_converts_messages_tools_and_thinking() -> None:
    payload = build_payload(
        {
            "model": "claude-sonnet",
            "max_tokens": 256,
            "temperature": 0,
            "messages": [
                {"role": "system", "content": "系统提示"},
                {"role": "user", "content": "你好"},
                {
                    "role": "assistant",
                    "content": "调用工具",
                    "tool_calls": [
                        {
                            "id": "toolu_1",
                            "type": "function",
                            "function": {
                                "name": "run_shell",
                                "arguments": '{"command": "uptime"}',
                            },
                        }
                    ],
                },
                {"role": "tool", "tool_call_id": "toolu_1", "content": "load 1"},
                {"role": "user", "content": "继续"},
            ],
            "tools": [
                {
                    "type": "function",
                    "function": {
                        "name": "run_shell",
                        "description": "执行命令",
                        "parameters": {
                            "type": "object",
                            "properties": {"command": {"type": "string"}},
                        },
                    },
                }
            ],
            "reasoning_budget_tokens": 4096,
            "extra_body": {"metadata": {"user_id": "u1"}},
        }
    )

    assert payload["model"] == "claude-sonnet"
    assert payload["system"] == "系统提示"
    assert payload["thinking"] == {"type": "enabled", "budget_tokens": 4096}
    assert payload["max_tokens"] >= 4096 + 1024
    assert payload["temperature"] == 1
    assert payload["metadata"] == {"user_id": "u1"}
    assert payload["tools"][0]["name"] == "run_shell"
    assert payload["tools"][0]["input_schema"]["type"] == "object"

    messages = payload["messages"]
    assert messages[0] == {"role": "user", "content": "你好"}
    assistant = messages[1]
    assert assistant["role"] == "assistant"
    assert assistant["content"][0] == {"type": "text", "text": "调用工具"}
    assert assistant["content"][1] == {
        "type": "tool_use",
        "id": "toolu_1",
        "name": "run_shell",
        "input": {"command": "uptime"},
    }
    assert messages[2]["role"] == "user"
    assert messages[2]["content"][0] == {
        "type": "tool_result",
        "tool_use_id": "toolu_1",
        "content": "load 1",
    }
    assert messages[2]["content"][1] == {"type": "text", "text": "继续"}


def test_effort_maps_to_thinking_budget_and_extra_body_can_override() -> None:
    payload = build_payload(
        {
            "model": "claude",
            "max_tokens": 100,
            "reasoning_effort": "high",
            "messages": [{"role": "user", "content": "hi"}],
        }
    )
    assert payload["thinking"]["budget_tokens"] == 8192
    assert payload["max_tokens"] >= 8192 + 1024

    bounded = build_payload(
        {
            "model": "claude",
            "max_tokens": 4096,
            "reasoning_effort": "high",
            "messages": [{"role": "user", "content": "hi"}],
        }
    )
    assert bounded["thinking"]["budget_tokens"] == 3072
    assert bounded["max_tokens"] == 4096

    overridden = build_payload(
        {
            "model": "claude",
            "max_tokens": 100,
            "reasoning_effort": "high",
            "messages": [{"role": "user", "content": "hi"}],
            "extra_body": {"thinking": {"type": "disabled"}},
        }
    )
    assert overridden["thinking"] == {"type": "disabled"}


def test_stream_turn_parses_text_thinking_and_tool_calls() -> None:
    events = [
        {
            "type": "message_start",
            "message": {"usage": {"input_tokens": 11, "output_tokens": 0}},
        },
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text"}},
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "text_delta", "text": "你好"},
        },
        {"type": "content_block_stop", "index": 0},
        {
            "type": "content_block_start",
            "index": 1,
            "content_block": {"type": "thinking"},
        },
        {
            "type": "content_block_delta",
            "index": 1,
            "delta": {"type": "thinking_delta", "thinking": "先想一想"},
        },
        {"type": "content_block_stop", "index": 1},
        {
            "type": "content_block_start",
            "index": 2,
            "content_block": {
                "type": "tool_use",
                "id": "toolu_2",
                "name": "run_shell",
                "input": {},
            },
        },
        {
            "type": "content_block_delta",
            "index": 2,
            "delta": {"type": "input_json_delta", "partial_json": '{"command":'},
        },
        {
            "type": "content_block_delta",
            "index": 2,
            "delta": {"type": "input_json_delta", "partial_json": '"uptime"}'},
        },
        {"type": "content_block_stop", "index": 2},
        {
            "type": "message_delta",
            "delta": {"stop_reason": "tool_use"},
            "usage": {"output_tokens": 7},
        },
        {"type": "message_stop"},
    ]

    def behavior(body):
        assert body["stream"] is True
        sse = "".join(
            f"event: {event['type']}\ndata: {json.dumps(event)}\n\n"
            for event in events
        ).encode()
        return 200, "text/event-stream", sse

    server, thread, captured = _serve(behavior)
    try:
        client = AnthropicClient(
            f"http://127.0.0.1:{server.server_port}", "test-key"
        )
        turn = create_model_turn(
            client,
            {
                "model": "claude-sonnet",
                "messages": [{"role": "user", "content": "检查负载"}],
                "tools": [
                    {
                        "type": "function",
                        "function": {
                            "name": "run_shell",
                            "parameters": {"type": "object", "properties": {}},
                        },
                    }
                ],
                "max_tokens": 256,
                "stream": True,
            },
        )
    finally:
        _stop(server, thread)

    assert turn.content == "你好"
    assert turn.reasoning == "先想一想"
    assert turn.tool_calls == [
        {
            "id": "toolu_2",
            "type": "function",
            "function": {"name": "run_shell", "arguments": '{"command":"uptime"}'},
        }
    ]
    assert turn.finish_reason == "tool_calls"
    assert turn.usage.prompt_tokens == 11
    assert turn.usage.completion_tokens == 7
    assert turn.usage.total_tokens == 18
    request = captured[0]
    assert request["path"] == "/v1/messages"
    assert request["headers"]["x-api-key"] == "test-key"
    assert request["headers"]["anthropic-version"] == "2023-06-01"


def test_non_stream_completion_and_http_error() -> None:
    def completion(body):
        assert not body.get("stream")
        data = {
            "content": [
                {"type": "thinking", "thinking": "推理"},
                {"type": "text", "text": "完成"},
                {
                    "type": "tool_use",
                    "id": "toolu_3",
                    "name": "run_shell",
                    "input": {"command": "id"},
                },
            ],
            "stop_reason": "tool_use",
            "usage": {"input_tokens": 5, "output_tokens": 3},
        }
        return 200, "application/json", json.dumps(data).encode()

    server, thread, _captured = _serve(completion)
    try:
        client = AnthropicClient(
            f"http://127.0.0.1:{server.server_port}", "test-key"
        )
        response = client.chat.completions.create(
            model="claude",
            messages=[{"role": "user", "content": "hi"}],
            max_tokens=64,
        )
    finally:
        _stop(server, thread)
    message = response.choices[0].message
    assert message.content == "完成"
    assert message.reasoning_content == "推理"
    assert message.tool_calls[0].function.name == "run_shell"
    assert message.tool_calls[0].function.arguments == '{"command": "id"}'
    assert response.usage.prompt_tokens == 5

    def failure(body):
        return 401, "application/json", b'{"error": {"message": "bad key"}}'

    server, thread, _captured = _serve(failure)
    try:
        client = AnthropicClient(
            f"http://127.0.0.1:{server.server_port}", "bad"
        )
        with pytest.raises(AnthropicAPIError) as excinfo:
            client.chat.completions.create(
                model="claude",
                messages=[{"role": "user", "content": "hi"}],
                max_tokens=8,
            )
    finally:
        _stop(server, thread)
    assert excinfo.value.status_code == 401
    assert "bad key" in str(excinfo.value)


def test_build_chat_client_and_model_options() -> None:
    anthropic = build_chat_client(
        SimpleNamespace(
            base_url="https://api.anthropic.com",
            api_key="k",
            model_protocol="anthropic",
        )
    )
    assert isinstance(anthropic, AnthropicClient)
    assert anthropic._url() == "https://api.anthropic.com/v1/messages"

    settings = SimpleNamespace(
        model_protocol="anthropic",
        reasoning_effort="low",
        reasoning_budget_tokens=2048,
        extra_body={"top_k": 5},
        supports_tools=False,
    )
    options: dict[str, object] = {}
    apply_model_options(settings, options)
    assert options == {
        "reasoning_effort": "low",
        "reasoning_budget_tokens": 2048,
        "extra_body": {"top_k": 5},
    }
    openai_options: dict[str, object] = {}
    apply_model_options(
        SimpleNamespace(
            model_protocol="openai",
            reasoning_budget_tokens=1024,
            extra_body={"top_k": 5},
        ),
        openai_options,
    )
    assert openai_options == {
        "extra_body": {"top_k": 5, "reasoning_budget_tokens": 1024}
    }
    assert model_tools_enabled(settings) is False
    assert model_tools_enabled(SimpleNamespace(supports_tools=None)) is True
    openai_client = build_chat_client(
        Settings(
            base_url="http://127.0.0.1/v1",
            api_key="k",
            model="m",
        )
    )
    assert not isinstance(openai_client, AnthropicClient)
    assert hasattr(openai_client, "chat")


def test_streaming_http_error_reads_response_body() -> None:
    def failure(body):
        return 400, "application/json", b'{"error": {"message": "stream rejected"}}'

    server, thread, _captured = _serve(failure)
    try:
        client = AnthropicClient(
            f"http://127.0.0.1:{server.server_port}", "test-key"
        )
        with pytest.raises(AnthropicAPIError) as excinfo:
            create_model_turn(
                client,
                {
                    "model": "claude",
                    "messages": [{"role": "user", "content": "hi"}],
                    "max_tokens": 8,
                    "stream": True,
                },
            )
    finally:
        _stop(server, thread)
    assert excinfo.value.status_code == 400
    assert "stream rejected" in str(excinfo.value)
