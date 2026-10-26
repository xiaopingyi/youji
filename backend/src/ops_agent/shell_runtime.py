"""远端 Shell 方言探测与统一包装。

三条执行出口（系统 SSH / tssh / native_tssh）必须用同一方言解释命令，
否则策略解析结果和实际执行可能不一致。
"""

from __future__ import annotations

import shlex
import threading
import time
from typing import Any

from ops_agent.servers import find_target, run_remote

DIALECT_TTL_SECONDS = 3600
DIALECT_FAILURE_TTL_SECONDS = 60
_PROBE = "command -v bash >/dev/null 2>&1 && printf __OPS_BASH__ || printf __OPS_SH__"

_CACHE: dict[tuple[str, str, str], tuple[float, str]] = {}
_LOCK = threading.Lock()


def _cache_key(settings: Any, host: str) -> tuple[str, str, str]:
    target = find_target(settings, host)
    address = str(getattr(target, "address", None) or "")
    compat = str(getattr(target, "compat_mode", "native") or "native")
    return (host, address, compat)


def probe_shell_dialect(settings: Any, host: str, *, force: bool = False) -> str:
    """返回 bash / sh / unknown；结果按主机缓存。"""
    key = _cache_key(settings, host)
    now = time.time()
    if not force:
        with _LOCK:
            cached = _CACHE.get(key)
        if cached is not None and cached[0] > now:
            return cached[1]
    dialect = "unknown"
    ttl = DIALECT_FAILURE_TTL_SECONDS
    try:
        output = run_remote(
            find_target(settings, host),
            host,
            _PROBE,
            timeout=10,
            max_output_chars=2000,
        )
        if "__OPS_BASH__" in output:
            dialect, ttl = "bash", DIALECT_TTL_SECONDS
        elif "__OPS_SH__" in output:
            dialect, ttl = "sh", DIALECT_TTL_SECONDS
    except Exception:
        dialect, ttl = "unknown", DIALECT_FAILURE_TTL_SECONDS
    with _LOCK:
        _CACHE[key] = (now + ttl, dialect)
    return dialect


def wrap_shell_command(dialect: str, command: str) -> str:
    if dialect == "bash":
        return "/bin/bash --noprofile --norc -c " + shlex.quote(command)
    if dialect == "sh":
        return "/bin/sh -c " + shlex.quote(command)
    raise ValueError("无法确认远端 Shell 方言，已拒绝执行")


def reset_shell_dialect_cache() -> None:
    with _LOCK:
        _CACHE.clear()
