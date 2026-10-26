"""错误分类、重试策略与模型降级。

关键约束只有一条：**写操作永远不自动重试**。读操作重试失败最多多读一次，
写操作重试失败可能是多删一次、多重启一次。所有断言都围绕这条展开。
"""

from __future__ import annotations

import subprocess
from types import SimpleNamespace

import pytest

from fakes import FakeRepo  # noqa: F401  （确保 tests 目录在 sys.path）

from core.llm import run_model_turn
from core.loop import dispatch_tool_call, retry_plan, run_tool
from core.tools.errors import (
    PERMANENT,
    TRANSIENT,
    classify_exception,
    is_transient_model_error,
)
from core.tools.types import Tool, failed
from ops_agent.config import Settings


def make_settings(**overrides) -> Settings:
    values = {
        "base_url": "https://llm.example/v1",
        "api_key": "k",
        "model": "primary-model",
        "tool_retry_attempts": 3,
        "tool_retry_base_delay_seconds": 0.0,
    }
    values.update(overrides)
    return Settings(**values)


def make_tool(runner, *, read_only: bool = True, destructive: bool = False) -> Tool:
    return Tool(
        name="probe",
        description="测试用工具",
        parameters={"type": "object", "properties": {}},
        runner=runner,
        read_only=read_only,
        destructive=destructive,
    )


class Counter:
    def __init__(self, failures: int, error: BaseException, result: str = "ok") -> None:
        self.calls = 0
        self._failures = failures
        self._error = error
        self._result = result

    def __call__(self, arguments, settings):
        self.calls += 1
        if self.calls <= self._failures:
            raise self._error
        return self._result


class ServerError(Exception):
    status_code = 503


# ---------- 分类 ----------


def test_classify_transient_errors() -> None:
    assert classify_exception(subprocess.TimeoutExpired(cmd="ssh", timeout=1)) == TRANSIENT
    assert classify_exception(TimeoutError("timed out")) == TRANSIENT
    assert classify_exception(ConnectionResetError("reset by peer")) == TRANSIENT
    assert classify_exception(ServerError("503 Service Unavailable")) == TRANSIENT


def test_classify_permanent_errors() -> None:
    assert classify_exception(ValueError("命令不在白名单内")) == PERMANENT
    assert classify_exception(KeyError("host")) == PERMANENT
    assert classify_exception(RuntimeError("服务名格式不合法")) == PERMANENT


def test_unknown_exception_is_permanent() -> None:
    # 未知失败不重试：可能已经执行了一半，重放会放大副作用
    class Weird(Exception):
        pass

    assert classify_exception(Weird("??? boom")) == PERMANENT


def test_failed_result_carries_marker_and_advice() -> None:
    execution = failed("参数校验失败：缺少 host", error_code="invalid_arguments")
    assert execution.ok is False
    assert execution.error_class == PERMANENT
    assert execution.error_code == "invalid_arguments"
    assert execution.content.startswith("[tool_error:permanent/invalid_arguments]")
    assert "处置建议" in execution.content
    assert execution.retryable is False


def test_transient_result_is_retryable() -> None:
    execution = failed("命令执行超时", error_class=TRANSIENT, error_code="timeout")
    assert execution.retryable is True


# ---------- 重试策略 ----------


def test_retry_plan_only_for_read_only_tools() -> None:
    settings = make_settings()
    assert retry_plan(make_tool(lambda a, s: "ok"), settings) == (3, 0.0)
    assert retry_plan(make_tool(lambda a, s: "ok", read_only=False), settings) == (1, 0.0)
    assert (
        retry_plan(make_tool(lambda a, s: "ok", destructive=True), settings) == (1, 0.0)
    )


def test_retry_plan_respects_attempt_floor() -> None:
    settings = make_settings(tool_retry_attempts=0)
    assert retry_plan(make_tool(lambda a, s: "ok"), settings)[0] == 1


def test_read_only_tool_retries_transient_failure() -> None:
    counter = Counter(failures=1, error=TimeoutError("timed out"))
    execution = run_tool(make_tool(counter), {}, make_settings())

    assert execution.ok is True
    assert execution.content == "ok"
    assert counter.calls == 2


def test_read_only_tool_gives_up_after_attempts() -> None:
    counter = Counter(failures=5, error=TimeoutError("timed out"))
    execution = run_tool(make_tool(counter), {}, make_settings())

    assert execution.ok is False
    assert execution.error_class == TRANSIENT
    assert counter.calls == 3  # 最多尝试 3 次，不无限重试


def test_write_tool_is_never_retried() -> None:
    counter = Counter(failures=1, error=TimeoutError("timed out"))
    execution = run_tool(
        make_tool(counter, read_only=False), {}, make_settings()
    )

    assert execution.ok is False
    assert counter.calls == 1


def test_permanent_error_is_not_retried() -> None:
    counter = Counter(failures=1, error=ValueError("命令不在白名单内"))
    execution = run_tool(make_tool(counter), {}, make_settings())

    assert execution.ok is False
    assert execution.error_class == PERMANENT
    assert counter.calls == 1


# ---------- dispatch ----------


def test_dispatch_unknown_tool_is_permanent() -> None:
    execution = dispatch_tool_call("nope", "{}", tools={}, settings=make_settings())
    assert execution.error_class == PERMANENT
    assert execution.error_code == "unknown_tool"
    assert "[tool_error:permanent" in execution.content


def test_dispatch_invalid_arguments_is_permanent() -> None:
    tool = make_tool(lambda a, s: "ok")
    execution = dispatch_tool_call(
        "probe", "{not-json", tools={"probe": tool}, settings=make_settings()
    )
    assert execution.error_class == PERMANENT
    assert execution.error_code == "invalid_json"
    assert "JSON" in execution.content


# ---------- 模型降级 ----------


def response(text: str = "ok") -> SimpleNamespace:
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=text, tool_calls=None))]
    )


class FlakyClient:
    def __init__(self, *items) -> None:
        self.models: list[str | None] = []
        self._items = list(items)
        self.chat = SimpleNamespace(completions=self)

    def create(self, **options):
        self.models.append(options.get("model"))
        item = self._items.pop(0)
        if isinstance(item, BaseException):
            raise item
        return item


def test_model_fallback_on_transient_error() -> None:
    client = FlakyClient(ServerError("503"), response("来自备用模型"))
    events: list[tuple[str, str]] = []

    turn = run_model_turn(
        client,
        {"model": "primary-model", "messages": [{"role": "user", "content": "hi"}]},
        settings=make_settings(fallback_model="backup-model"),
        on_fallback=lambda primary, fallback: events.append((primary, fallback)),
    )

    assert turn.content == "来自备用模型"
    assert client.models == ["primary-model", "backup-model"]
    assert events == [("primary-model", "backup-model")]


def test_model_fallback_not_used_for_permanent_error() -> None:
    client = FlakyClient(ValueError("bad request"))
    with pytest.raises(ValueError):
        run_model_turn(
            client,
            {"model": "primary-model", "messages": []},
            settings=make_settings(fallback_model="backup-model"),
        )
    assert client.models == ["primary-model"]


def test_model_fallback_requires_configured_model() -> None:
    client = FlakyClient(ServerError("503"))
    with pytest.raises(ServerError):
        run_model_turn(
            client,
            {"model": "primary-model", "messages": []},
            settings=make_settings(),
        )
    assert client.models == ["primary-model"]


def test_model_error_classification() -> None:
    assert is_transient_model_error(ServerError("503")) is True
    assert is_transient_model_error(RuntimeError("rate limit exceeded")) is True
    assert is_transient_model_error(ValueError("invalid parameter")) is False
