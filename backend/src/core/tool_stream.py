"""工具执行期间的输出预览：边跑边把输出尾部写成事件。

命令输出只在 tool_result 里落一次全文；这里额外按固定节流发
``tool_output_delta``（payload 为最近若干字符），供界面显示「最新输出预览」。
事件在下一次工具调用开始后自然过期，tool_result 落库时再清一次。
"""

from __future__ import annotations

import codecs
import logging
import os
import selectors
import signal
import threading
import time
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Callable

logger = logging.getLogger(__name__)

EVENT_KIND = "tool_output_delta"
PREVIEW_CHARS = 4000
_TAIL_KEEP = 8000
_MIN_INTERVAL_SECONDS = 0.4
_MIN_GROWTH_CHARS = 160
_MAX_IDLE_SECONDS = 1.0
_DRAIN_AFTER_KILL_SECONDS = 2.0
_PIPE_GRACE_AFTER_EXIT = 1.0

# 当前正在执行的工具调用：(已读总字符数, 输出尾部) -> None
CURRENT_TOOL_STREAM: ContextVar[Callable[[int, str], None] | None] = ContextVar(
    "ops_tool_stream", default=None
)
CURRENT_TOOL_PROGRESS: ContextVar[Callable[[dict], None] | None] = ContextVar(
    "ops_tool_progress", default=None
)


def _preview_sink(
    repo: Any, run_id: str, call_id: str
) -> Callable[[int, str], None]:
    lock = threading.Lock()
    state = {"at": 0.0, "chars": 0, "tail": ""}

    def emit(total: int, tail: str) -> None:
        now = time.monotonic()
        with lock:
            if now - state["at"] < _MIN_INTERVAL_SECONDS:
                return
            growth = total - state["chars"]
            # 首条输出立刻可见；之后攒够字符数或静默超过 1 秒再更新
            if state["chars"] > 0 and growth < _MIN_GROWTH_CHARS and (
                now - state["at"] < _MAX_IDLE_SECONDS
            ):
                return
            if tail == state["tail"]:
                return
            state["at"] = now
            state["chars"] = total
            state["tail"] = tail
        try:
            repo.append_event(
                run_id, EVENT_KIND, {"id": call_id, "content": tail[-PREVIEW_CHARS:]}
            )
        except Exception:
            # 预览失败不能影响命令本身
            logger.debug(
                "写入工具输出预览失败：run=%s call=%s", run_id, call_id, exc_info=True
            )

    return emit


@contextmanager
def tool_output_scope(repo: Any, run_id: str | None, call_id: str | None):
    """标出当前执行的工具调用，子进程输出会挂到它名下。"""
    if repo is None or not run_id or not call_id:
        yield
        return
    def emit_progress(payload: dict) -> None:
        try:
            repo.append_event(
                run_id,
                "tool_progress",
                {"id": call_id, **payload},
            )
        except Exception:
            logger.debug(
                "写入工具进度失败：run=%s call=%s", run_id, call_id, exc_info=True
            )

    token = CURRENT_TOOL_STREAM.set(_preview_sink(repo, run_id, call_id))
    progress_token = CURRENT_TOOL_PROGRESS.set(emit_progress)
    try:
        yield
    finally:
        CURRENT_TOOL_PROGRESS.reset(progress_token)
        CURRENT_TOOL_STREAM.reset(token)


def _kill(process: Any) -> None:
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except OSError:
        try:
            process.kill()
        except OSError:
            pass


def emit_tool_output(total: int, tail: str) -> None:
    sink = CURRENT_TOOL_STREAM.get()
    if sink is not None:
        sink(total, tail)


def emit_tool_progress(payload: dict) -> None:
    sink = CURRENT_TOOL_PROGRESS.get()
    if sink is not None:
        sink(payload)


def collect_process_output(
    process: Any, *, timeout: float
) -> tuple[str, str, bool]:
    """读取子进程输出，边读边发预览；返回 (stdout, stderr, 是否超时)。"""
    sink = CURRENT_TOOL_STREAM.get()
    selector = selectors.DefaultSelector()
    decoders: dict[int, Any] = {}
    buffers: dict[int, list[str]] = {}
    for stream in (process.stdout, process.stderr):
        if stream is None:
            continue
        fd = stream.fileno()
        selector.register(stream, selectors.EVENT_READ)
        decoders[fd] = codecs.getincrementaldecoder("utf-8")("replace")
        buffers[fd] = []

    tail = ""
    total = 0
    timed_out = False
    deadline = time.monotonic() + max(1.0, timeout)
    exit_at: float | None = None
    while True:
        for key, _ in selector.select(timeout=0.2):
            fd = key.fileobj.fileno()
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                chunk = b""
            if not chunk:
                selector.unregister(key.fileobj)
                continue
            text = decoders[fd].decode(chunk)
            if not text:
                continue
            buffers[fd].append(text)
            total += len(text)
            tail = (tail + text)[-_TAIL_KEEP:]
            if sink is not None:
                sink(total, tail)

        if process.poll() is not None:
            exit_at = exit_at or time.monotonic()
            if not selector.get_map() or (
                time.monotonic() - exit_at >= _PIPE_GRACE_AFTER_EXIT
            ):
                break

        now = time.monotonic()
        if not timed_out and now >= deadline:
            timed_out = True
            _kill(process)
            deadline = now + _DRAIN_AFTER_KILL_SECONDS
        elif timed_out and now >= deadline:
            break

    selector.close()
    stdout = "".join(buffers.get(process.stdout.fileno(), [])) if process.stdout else ""
    stderr = "".join(buffers.get(process.stderr.fileno(), [])) if process.stderr else ""
    return stdout, stderr, timed_out
