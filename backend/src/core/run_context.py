"""运行级取消信号。

同一进程内用内存 Event 立即打断正在执行的长命令；跨进程时回退到数据库的
``cancel_requested`` 标记。工具通过 contextvar 拿到当前 run_id / repo，
不需要改 Tool 调用签名。
"""

from __future__ import annotations

import logging
import os
import signal
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any

logger = logging.getLogger(__name__)

CURRENT_RUN_ID: ContextVar[str | None] = ContextVar(
    "ops_current_run_id", default=None
)
CURRENT_REPO: ContextVar[Any] = ContextVar("ops_current_repo", default=None)

_lock = threading.Lock()
_events: dict[str, threading.Event] = {}


def _event(run_id: str) -> threading.Event:
    with _lock:
        event = _events.get(run_id)
        if event is None:
            event = threading.Event()
            _events[run_id] = event
        return event


def request_cancel(run_id: str) -> None:
    """取消请求立即置位；线程安全，供 API 与 worker 调用。"""
    _event(run_id).set()


def is_cancelled(run_id: str | None, repo: Any = None) -> bool:
    if not run_id:
        return False
    with _lock:
        event = _events.get(run_id)
    if event is not None and event.is_set():
        return True
    if repo is not None:
        try:
            return bool(repo.is_cancel_requested(run_id))
        except Exception:
            return False
    return False


def clear_cancel(run_id: str) -> None:
    with _lock:
        _events.pop(run_id, None)


@contextmanager
def run_scope(run_id: str, repo: Any) -> Iterator[None]:
    id_token = CURRENT_RUN_ID.set(run_id)
    repo_token = CURRENT_REPO.set(repo)
    try:
        yield
    finally:
        CURRENT_RUN_ID.reset(id_token)
        CURRENT_REPO.reset(repo_token)
        clear_cancel(run_id)
        # 运行结束回收持久 shell 与远端目录记录
        try:
            from core.shell_session import release_run

            release_run(run_id)
        except Exception:
            logger.exception("回收运行 shell 会话失败：%s", run_id)


def watch_process(process: Any, *, interval: float = 0.4) -> tuple[threading.Event, threading.Event]:
    """跟随当前 run 的取消信号，取消时杀掉进程组。

    返回 ``(停止监控, 已取消)`` 两个事件；没有 run 上下文时不启动监控。
    """
    run_id = CURRENT_RUN_ID.get()
    repo = CURRENT_REPO.get()
    stop = threading.Event()
    cancelled = threading.Event()

    def watch() -> None:
        while not stop.wait(interval):
            if not is_cancelled(run_id, repo):
                continue
            cancelled.set()
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except OSError:
                try:
                    process.kill()
                except OSError:
                    pass
            return

    if run_id:
        threading.Thread(
            target=watch, name="run-cancel-watch", daemon=True
        ).start()
    return stop, cancelled
