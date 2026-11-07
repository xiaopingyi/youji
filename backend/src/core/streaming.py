"""OpenAI 兼容流式调用：统一处理 content、reasoning 与 tool_calls 增量。"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable

from openai import BadRequestError

logger = logging.getLogger(__name__)

SNAPSHOT_INTERVAL_SECONDS = 0.1
SNAPSHOT_CHARS = 24
CANCEL_CHECK_SECONDS = 0.5
STREAM_IDLE_TIMEOUT_SECONDS = 120.0
STREAM_MAX_SECONDS = 300.0

# 明确拒绝过 parallel_tool_calls 的模型：后续请求不再携带该参数
_PARALLEL_UNSUPPORTED: set[str] = set()


def supports_parallel_tool_calls(model: str) -> bool:
    return bool(model) and model not in _PARALLEL_UNSUPPORTED


def note_parallel_tool_calls_unsupported(model: str) -> None:
    if model:
        _PARALLEL_UNSUPPORTED.add(model)


def _request_stream(client: Any, request_options: dict[str, Any]) -> Any:
    try:
        return _open_stream(client, request_options)
    except BadRequestError as exc:
        model = str(request_options.get("model") or "")
        if request_options.get("parallel_tool_calls") and (
            "parallel_tool_calls" in str(exc).lower()
        ):
            # 有些 OpenAI 兼容网关不认这个参数：去掉后重试，并记住该模型
            note_parallel_tool_calls_unsupported(model)
            logger.info("模型 %s 不支持 parallel_tool_calls，已去掉该参数重试", model)
            retry = {
                key: value
                for key, value in request_options.items()
                if key != "parallel_tool_calls"
            }
            return _open_stream(client, retry)
        raise


class StreamAborted(Exception):
    """流式过程中检测到取消。"""


class StreamTimeout(Exception):
    """模型流长时间无新内容或单次调用超过上限。"""


@dataclass
class ModelTurn:
    content: str = ""
    reasoning: str = ""
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    usage: Any | None = None
    finish_reason: str | None = None
    streamed: bool = False


def _looks_like_full_response(response: Any) -> bool:
    choices = getattr(response, "choices", None)
    if not choices:
        return False
    return hasattr(choices[0], "message")


def _tool_calls_from_message(message: Any) -> list[dict[str, Any]]:
    calls: list[dict[str, Any]] = []
    for call in getattr(message, "tool_calls", None) or []:
        calls.append(
            {
                "id": call.id,
                "type": "function",
                "function": {
                    "name": call.function.name,
                    "arguments": call.function.arguments,
                },
            }
        )
    return calls


def _close_stream(stream: Any) -> None:
    close = getattr(stream, "close", None)
    if not callable(close):
        return
    try:
        close()
    except Exception:
        logger.debug("关闭模型流失败", exc_info=True)


def _open_stream(client: Any, request_options: dict[str, Any]) -> Any:
    attempts: list[dict[str, Any]] = [
        {**request_options, "stream": True, "stream_options": {"include_usage": True}},
        {**request_options, "stream": True},
        {**request_options, "stream": False},
    ]
    last_error: Exception | None = None
    for index, options in enumerate(attempts):
        try:
            return client.chat.completions.create(**options)
        except BadRequestError as exc:
            last_error = exc
            message = str(exc).lower()
            can_retry = any(word in message for word in ("stream", "option", "usage"))
            if index < len(attempts) - 1 and can_retry:
                continue
            raise
    if last_error is not None:
        raise last_error
    raise RuntimeError("模型调用失败")


class _SnapshotEmitter:
    def __init__(self, callback: Callable[[str], None] | None) -> None:
        self.callback = callback
        self.last_length = 0
        self.last_time = 0.0

    def emit(self, text: str, *, force: bool = False) -> None:
        if self.callback is None or len(text) <= self.last_length:
            return
        now = time.monotonic()
        if (
            force
            or len(text) - self.last_length >= SNAPSHOT_CHARS
            or now - self.last_time >= SNAPSHOT_INTERVAL_SECONDS
        ):
            self.callback(text)
            self.last_length = len(text)
            self.last_time = now


class SnapshotWriter:
    """把高频流式快照合并成低频 DB 写入，避免远端数据库拖慢模型流。"""

    def __init__(
        self,
        write: Callable[[str, str], None],
        *,
        interval: float = 0.5,
    ) -> None:
        self._write = write
        self._interval = interval
        self._condition = threading.Condition()
        self._pending: dict[str, str] = {}
        self._closed = False
        self._thread = threading.Thread(target=self._run, name="snapshot-writer", daemon=True)
        self._thread.start()

    def submit(self, kind: str, text: str) -> None:
        with self._condition:
            if self._closed:
                return
            self._pending[kind] = text
            self._condition.notify()

    def close(self) -> None:
        with self._condition:
            self._closed = True
            self._condition.notify_all()
        self._thread.join(timeout=15)

    def _run(self) -> None:
        while True:
            with self._condition:
                while not self._pending and not self._closed:
                    self._condition.wait()
                if not self._pending and self._closed:
                    return
                pending = self._pending
                self._pending = {}
            for kind, text in pending.items():
                try:
                    self._write(kind, text)
                except Exception:
                    logger.exception("写入流式快照失败：%s", kind)
            if self._closed:
                continue
            time.sleep(self._interval)


def create_model_turn(
    client: Any,
    request_options: dict[str, Any],
    *,
    on_content: Callable[[str], None] | None = None,
    on_reasoning: Callable[[str], None] | None = None,
    should_stop: Callable[[], bool] | None = None,
) -> ModelTurn:
    response = _request_stream(client, request_options)
    if _looks_like_full_response(response):
        choice = response.choices[0]
        message = choice.message
        return ModelTurn(
            content=message.content or "",
            reasoning=str(
                getattr(message, "reasoning_content", None)
                or getattr(message, "reasoning", None)
                or ""
            ),
            tool_calls=_tool_calls_from_message(message),
            usage=getattr(response, "usage", None),
            finish_reason=getattr(choice, "finish_reason", None),
            streamed=False,
        )

    content_parts: list[str] = []
    reasoning_parts: list[str] = []
    tool_calls: dict[int, dict[str, Any]] = {}
    usage: Any | None = None
    finish_reason: str | None = None
    content_emitter = _SnapshotEmitter(on_content)
    reasoning_emitter = _SnapshotEmitter(on_reasoning)
    last_cancel_check = 0.0

    stream = response
    stream_started = time.monotonic()
    last_activity = stream_started
    stop_reason: str | None = None
    finished = threading.Event()

    def watch_stream() -> None:
        nonlocal stop_reason
        while not finished.wait(0.5):
            if should_stop is not None:
                try:
                    if should_stop():
                        stop_reason = "cancelled"
                        _close_stream(stream)
                        return
                except Exception:
                    logger.exception("检查模型流取消状态失败")
            now = time.monotonic()
            if now - last_activity >= STREAM_IDLE_TIMEOUT_SECONDS:
                stop_reason = "idle_timeout"
                _close_stream(stream)
                return
            if now - stream_started >= STREAM_MAX_SECONDS:
                stop_reason = "max_duration"
                _close_stream(stream)
                return

    watcher = threading.Thread(
        target=watch_stream, name="model-stream-watchdog", daemon=True
    )
    watcher.start()
    stream_error: Exception | None = None
    try:
        for chunk in stream:
            now = time.monotonic()
            if should_stop is not None and now - last_cancel_check >= CANCEL_CHECK_SECONDS:
                last_cancel_check = now
                if should_stop():
                    raise StreamAborted("运行已被取消")

            meaningful = False
            chunk_usage = getattr(chunk, "usage", None)
            if chunk_usage is not None:
                usage = chunk_usage
            choices = getattr(chunk, "choices", None) or []
            if not choices:
                continue
            choice = choices[0]
            finish_reason = getattr(choice, "finish_reason", None) or finish_reason
            delta = choice.delta

            reasoning = getattr(delta, "reasoning", None) or getattr(
                delta, "reasoning_content", None
            )
            if reasoning:
                reasoning_parts.append(str(reasoning))
                reasoning_emitter.emit("".join(reasoning_parts))
                meaningful = True

            content = getattr(delta, "content", None)
            if content:
                content_parts.append(str(content))
                content_emitter.emit("".join(content_parts))
                meaningful = True

            for call_delta in getattr(delta, "tool_calls", None) or []:
                meaningful = True
                index = getattr(call_delta, "index", 0) or 0
                call = tool_calls.setdefault(
                    index,
                    {
                        "id": "",
                        "type": "function",
                        "function": {"name": "", "arguments": ""},
                    },
                )
                call_id = getattr(call_delta, "id", None)
                if call_id:
                    call["id"] = call_id
                function = getattr(call_delta, "function", None)
                if function is not None:
                    name = getattr(function, "name", None)
                    arguments = getattr(function, "arguments", None)
                    if name:
                        call["function"]["name"] += name
                    if arguments:
                        call["function"]["arguments"] += arguments
            if meaningful:
                last_activity = time.monotonic()
    except Exception as exc:
        stream_error = exc
    finally:
        finished.set()
        watcher.join(timeout=2)
        _close_stream(stream)

    if stop_reason == "cancelled":
        raise StreamAborted("运行已被取消") from stream_error
    if stop_reason == "idle_timeout":
        raise StreamTimeout(
            f"模型流连续 {int(STREAM_IDLE_TIMEOUT_SECONDS)} 秒没有新内容，"
            "连接可能已停滞；已中止本次模型调用"
        ) from stream_error
    if stop_reason == "max_duration":
        raise StreamTimeout(
            f"模型调用超过 {int(STREAM_MAX_SECONDS)} 秒仍未结束；"
            "已中止本次模型调用"
        ) from stream_error
    if stream_error is not None:
        raise stream_error

    content_text = "".join(content_parts)
    reasoning_text = "".join(reasoning_parts)
    content_emitter.emit(content_text, force=True)
    reasoning_emitter.emit(reasoning_text, force=True)
    return ModelTurn(
        content=content_text,
        reasoning=reasoning_text,
        tool_calls=list(tool_calls.values()),
        usage=usage,
        finish_reason=finish_reason,
        streamed=True,
    )
