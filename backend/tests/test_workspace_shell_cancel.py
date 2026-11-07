"""停止运行时应立即终止正在执行的本地命令，而不是等满工具超时。"""

from __future__ import annotations

import threading
import time
from pathlib import Path
from types import SimpleNamespace

from agent_ext_workspace.tools import WorkspaceAccess, _workspace_shell
from core.loop import AgentCancelled
from core.run_context import request_cancel, run_scope


class _Repo:
    def is_cancel_requested(self, run_id: str) -> bool:
        return False


def _access(tmp_path: Path) -> WorkspaceAccess:
    workspace = SimpleNamespace(
        name="取消测试", folders=[str(tmp_path)], instructions=None
    )
    return WorkspaceAccess(workspace)


def test_workspace_shell_is_killed_on_cancel(tmp_path: Path) -> None:
    access = _access(tmp_path)
    outcome: dict[str, BaseException] = {}

    def run() -> None:
        # contextvars 不跨线程继承，线程内自己进入 run_scope
        with run_scope("run-cancel-test", _Repo()):
            try:
                _workspace_shell({"command": "sleep 30"}, access)
            except BaseException as exc:  # noqa: BLE001 - 断言异常类型
                outcome["exc"] = exc

    thread = threading.Thread(target=run)
    thread.start()
    time.sleep(0.6)
    started = time.perf_counter()
    request_cancel("run-cancel-test")
    thread.join(timeout=5)
    elapsed = time.perf_counter() - started

    assert not thread.is_alive()
    assert isinstance(outcome.get("exc"), AgentCancelled)
    assert elapsed < 3


def test_workspace_shell_returns_output_without_cancel(tmp_path: Path) -> None:
    output = _workspace_shell({"command": "echo hello-cancel"}, _access(tmp_path))
    assert "hello-cancel" in output


def test_watch_process_kills_on_cancel() -> None:
    import subprocess

    from core.run_context import watch_process

    process = subprocess.Popen(["sleep", "30"], start_new_session=True)
    with run_scope("run-watch-test", _Repo()):
        stop, cancelled = watch_process(process)
        time.sleep(0.3)
        started = time.perf_counter()
        request_cancel("run-watch-test")
        process.wait(timeout=5)
        stop.set()
    assert cancelled.is_set()
    assert time.perf_counter() - started < 3
