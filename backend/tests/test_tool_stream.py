"""工具输出预览：子进程输出边读边写事件。"""

from __future__ import annotations

import subprocess
import time


class _FakeRepo:
    def __init__(self) -> None:
        self.events: list[tuple[str, dict]] = []

    def append_event(self, run_id: str, kind: str, payload: dict) -> int:
        self.events.append((kind, payload))
        return len(self.events)


def _spawn(script: str) -> subprocess.Popen:
    return subprocess.Popen(
        ["bash", "-c", script],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )


def test_collect_process_output_streams_tail_and_keeps_full_output() -> None:
    from core.tool_stream import collect_process_output, tool_output_scope

    repo = _FakeRepo()
    second = "line-2-" + "x" * 300 + "\n"
    process = _spawn(f"printf 'line-1\\n'; sleep 1.1; printf '{second}'")
    with tool_output_scope(repo, "run-1", "call-1"):
        stdout, stderr, timed_out = collect_process_output(process, timeout=10)

    assert timed_out is False
    assert stdout == f"line-1\n{second}"
    assert stderr == ""
    kinds = {kind for kind, _ in repo.events}
    assert kinds == {"tool_output_delta"}
    assert all(payload["id"] == "call-1" for _, payload in repo.events)
    # 第一条输出在命令结束前就已发出
    assert any(
        "line-1" in payload["content"] and "line-2" not in payload["content"]
        for _, payload in repo.events
    )
    assert "line-2" in repo.events[-1][1]["content"]


def test_collect_process_output_marks_timeout_and_kills() -> None:
    from core.tool_stream import collect_process_output

    process = _spawn("printf 'start\\n'; sleep 30")
    started = time.monotonic()
    stdout, _stderr, timed_out = collect_process_output(process, timeout=1)
    assert timed_out is True
    assert "start" in stdout
    assert time.monotonic() - started < 10


def test_preview_events_are_throttled() -> None:
    from core.tool_stream import tool_output_scope

    repo = _FakeRepo()
    with tool_output_scope(repo, "run-2", "call-2") as _:
        sink = None
        from core.tool_stream import CURRENT_TOOL_STREAM

        sink = CURRENT_TOOL_STREAM.get()
        assert sink is not None
        for index in range(1, 9):
            sink(index * 100, "x" * (index * 100))
    # 0.4s 间隔 + 160 字符增长：同一瞬间连续调用只会写一次
    assert len(repo.events) == 1
    assert len(repo.events[0][1]["content"]) <= 4000
