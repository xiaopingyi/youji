"""工具错误分类：决定"能不能重试"。

为什么必须分类：模型看到 ``执行失败：xxx`` 时只能靠猜——同一个措辞可能是网络抖动
（换一次就好），也可能是命令不存在（重试一万次也一样）。让模型猜的结果是
要么无脑重试烧预算，要么一次失败就放弃。

四类错误，处置方式不同：

| 类别 | 含义 | 是否自动重试 | 模型该怎么处理 |
|---|---|---|---|
| ``transient`` | 超时、连接重置、限流、对端 5xx | 只读工具会重试 | 可原样重试或换参数 |
| ``permanent`` | 参数错、命令不存在、路径越界 | 否 | 换参数或换思路，不要原样重试 |
| ``policy`` | 权限闸门 / 策略拒绝 | 否 | 停下来向用户说明，禁止绕过 |
| ``budget`` | 运行预算用尽 | 否 | 收口总结 |

**未知异常一律归为 permanent**：重试一个来路不明的失败，可能让有副作用的操作
执行两次。宁可少重试，也不要重复执行。
"""

from __future__ import annotations

import errno
import socket
import subprocess
from typing import Any

TRANSIENT = "transient"
PERMANENT = "permanent"
POLICY = "policy"
BUDGET = "budget"

ERROR_CLASSES = (TRANSIENT, PERMANENT, POLICY, BUDGET)

_TRANSIENT_ERRNOS = {
    errno.ECONNABORTED,
    errno.ECONNREFUSED,
    errno.ECONNRESET,
    errno.EHOSTUNREACH,
    errno.ENETDOWN,
    errno.ENETRESET,
    errno.ENETUNREACH,
    errno.ETIMEDOUT,
    errno.EPIPE,
}

# 远端（SSH / 容器运行时）报错是散文，只能匹配关键短语。
_TRANSIENT_PHRASES = (
    "connection reset",
    "connection refused",
    "connection timed out",
    "timed out",
    "timeout",
    "temporarily unavailable",
    "no existing session",
    "server not found",
    "socket is closed",
    "broken pipe",
    "rate limit",
    "too many requests",
    "server overloaded",
)


def classify_exception(exc: BaseException) -> str:
    """把异常映射到四类之一；未知异常按 permanent 处理（不重试）。"""
    if isinstance(exc, subprocess.TimeoutExpired):
        return TRANSIENT
    if isinstance(exc, (TimeoutError, socket.timeout)):
        return TRANSIENT
    if isinstance(exc, ConnectionError):
        return TRANSIENT
    if isinstance(exc, OSError) and getattr(exc, "errno", None) in _TRANSIENT_ERRNOS:
        return TRANSIENT

    status = getattr(exc, "status_code", None)
    if status in {408, 409, 425, 429, 500, 502, 503, 504}:
        return TRANSIENT

    message = str(exc).strip().lower()
    if any(phrase in message for phrase in _TRANSIENT_PHRASES):
        return TRANSIENT
    return PERMANENT


def marker(error_class: str, error_code: str = "") -> str:
    """给模型看的结构化标记：``[tool_error:transient/timeout]``。"""
    kind = error_class if error_class in ERROR_CLASSES else PERMANENT
    code = f"/{error_code}" if error_code else ""
    return f"[tool_error:{kind}{code}]"


def annotate(content: str, error_class: str, error_code: str = "") -> str:
    """把标记写在结果前面；模型据此决定下一步，不必解析自然语言。"""
    return f"{marker(error_class, error_code)} {content}"


def hint(error_class: str) -> str:
    """给模型的一句话处置建议（拼在标记后面）。"""
    if error_class == TRANSIENT:
        return "可原样重试一次；仍然失败就换参数或如实说明。"
    if error_class == PERMANENT:
        return "不要原样重试，需要换参数或换思路。"
    if error_class == POLICY:
        return "不要绕过权限，向用户说明并给出替代方案。"
    if error_class == BUDGET:
        return "预算已用尽，收口总结已确认的信息。"
    return ""


def is_transient_model_error(exc: BaseException) -> bool:
    """模型调用是否属于"换一次就可能有结果"的失败。

    按状态码与类名判断，不硬依赖 openai SDK 的异常类层次
    （SDK 版本迭代时类名会变，import 失败会把降级路径一起弄坏）。
    """
    status = getattr(exc, "status_code", None)
    if status in {408, 409, 425, 429, 500, 502, 503, 504}:
        return True
    name = type(exc).__name__
    if name in {
        "APIConnectionError",
        "APITimeoutError",
        "RateLimitError",
        "InternalServerError",
        "StreamTimeout",
    }:
        return True
    message = str(exc).strip().lower()
    return any(
        phrase in message
        for phrase in (
            "rate limit",
            "too many requests",
            "server overloaded",
            "overloaded",
            "timed out",
            "timeout",
            "connection reset",
            "connection error",
            "502",
            "503",
            "504",
        )
    )


def describe(exc: Any) -> str:
    """日志用的一句话描述，避免把整段堆栈塞进事件。"""
    text = str(exc).strip().replace("\n", " ")
    return text[:200] or type(exc).__name__


__all__ = [
    "BUDGET",
    "ERROR_CLASSES",
    "PERMANENT",
    "POLICY",
    "TRANSIENT",
    "annotate",
    "classify_exception",
    "describe",
    "hint",
    "is_transient_model_error",
    "marker",
]
