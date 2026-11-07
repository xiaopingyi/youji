"""按运行复用的本地持久 shell，以及远端命令的工作目录跟踪。

本地 workspace_shell 用长驻 bash：命令之间保留 cwd、环境变量和 shell 变量。
远端 run_shell 不做交互式通道，只记住上一条命令结束时的目录，下次自动 cd 过去。
会话与目录状态都按运行隔离，运行结束统一回收。
"""

from __future__ import annotations

import codecs
import logging
import os
import secrets
import selectors
import shlex
import signal
import subprocess
import threading
import time
from collections.abc import Callable
from typing import Any

from core.run_context import is_cancelled
from core.tool_stream import CURRENT_TOOL_STREAM

logger = logging.getLogger(__name__)

_MIN_TIMEOUT = 1.0

_sessions: dict[tuple[str, str], "ShellSession"] = {}
_remote_cwds: dict[tuple[str, str], str] = {}
_registry_lock = threading.Lock()
# 其他实现（如 tssh 兼容通道）注册的运行级清理函数
_run_closers: list[Callable[[str], None]] = []


def add_run_closer(closer: Callable[[str], None]) -> None:
    if closer not in _run_closers:
        _run_closers.append(closer)


class ShellSessionGone(RuntimeError):
    """shell 进程已退出（例如命令里执行了 exit）。"""


class ShellTransport:
    """shell 会话的读写通道。

    本地 / ssh 子进程用 PopenTransport，密码认证走 paramiko 通道；
    会话逻辑只依赖 write / read / poll / close。
    """

    def write(self, data: bytes) -> None:  # pragma: no cover - 接口
        raise NotImplementedError

    def read(self, timeout: float) -> bytes | None:  # pragma: no cover - 接口
        """返回 None=暂无数据，b""=通道关闭，其它=读到的字节。"""
        raise NotImplementedError

    def poll(self) -> int | None:  # pragma: no cover - 接口
        raise NotImplementedError

    def close(self) -> None:  # pragma: no cover - 接口
        raise NotImplementedError


class PopenTransport(ShellTransport):
    def __init__(self, process: subprocess.Popen[bytes]) -> None:
        self.process = process
        self._selector = selectors.DefaultSelector()
        if process.stdout is not None:
            self._selector.register(process.stdout, selectors.EVENT_READ)
        self._fd = process.stdout.fileno() if process.stdout is not None else -1

    def write(self, data: bytes) -> None:
        if self.process.stdin is None:
            raise OSError("stdin 已关闭")
        self.process.stdin.write(data)
        self.process.stdin.flush()

    def read(self, timeout: float) -> bytes | None:
        if self._fd < 0:
            return b""
        if not self._selector.select(timeout=timeout):
            return None
        try:
            chunk = os.read(self._fd, 4096)
        except OSError:
            return b""
        if not chunk:
            try:
                self._selector.unregister(self.process.stdout)
            except Exception:
                pass
            return b""
        return chunk

    def poll(self) -> int | None:
        return self.process.poll()

    def close(self) -> None:
        try:
            self._selector.close()
        except Exception:
            pass
        try:
            os.killpg(self.process.pid, signal.SIGKILL)
        except OSError:
            try:
                self.process.kill()
            except OSError:
                pass
        try:
            self.process.wait(timeout=3)
        except Exception:
            pass


class ShellSession:
    """一条长驻 shell，命令之间共享 cwd / 环境变量。

    ``transport_factory`` 由调用方提供：本地是 bash，远端是常驻 ssh 或
    paramiko 通道，共用同一套标记协议与输出读取逻辑。
    """

    def __init__(
        self,
        key: tuple[str, str],
        transport_factory: Callable[[], ShellTransport],
        cwd: str = "",
    ) -> None:
        self.key = key
        self.cwd = cwd
        self._factory = transport_factory
        self._lock = threading.Lock()
        self._transport: ShellTransport | None = None
        self._decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self._residual = ""
        self._start()

    def _start(self) -> None:
        self._transport = self._factory()
        self._decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self._residual = ""

    def close(self) -> None:
        transport = self._transport
        self._transport = None
        if transport is None:
            return
        try:
            transport.close()
        except Exception:
            logger.debug("关闭 shell 通道失败", exc_info=True)

    @property
    def alive(self) -> bool:
        transport = self._transport
        return transport is not None and transport.poll() is None

    def run(
        self,
        command: str,
        *,
        timeout: float,
        cwd: str | None = None,
        run_id: str | None = None,
        repo: Any = None,
    ) -> tuple[str, int, bool]:
        """执行一条命令，返回 (输出, 退出码, 是否超时)。"""
        with self._lock:
            if not self.alive:
                raise ShellSessionGone("shell 会话已结束")
            nonce = secrets.token_hex(8)
            start = f"__OPS_{nonce}_START__"
            end = f"__OPS_{nonce}_END__"
            script = [f"printf '\\n{start}\\n'"]
            if cwd:
                script.append(f"cd {shlex.quote(cwd)} 2>/dev/null || cd .")
            script += [
                "{",
                command,
                "} </dev/null 2>&1",
                "__ops_rc=$?",
                f"printf '\\n{end}%s|%s\\n' \"$__ops_rc\" \"$PWD\"",
            ]
            transport = self._transport
            assert transport is not None
            try:
                transport.write(("\n".join(script) + "\n").encode())
            except (BrokenPipeError, OSError) as exc:
                raise ShellSessionGone("shell 会话已结束") from exc

            text, exit_code, timed_out = self._read_until(
                start, end, timeout=timeout, run_id=run_id, repo=repo
            )
            if timed_out:
                # 命令被杀后 shell 里的状态已不可信，直接丢弃会话
                self.close()
            return text, exit_code, timed_out

    def _read_until(
        self,
        start: str,
        end: str,
        *,
        timeout: float,
        run_id: str | None,
        repo: Any,
    ) -> tuple[str, int, bool]:
        transport = self._transport
        assert transport is not None
        sink = CURRENT_TOOL_STREAM.get()
        buffer = self._residual
        self._residual = ""
        started = False
        # collected 是确认过的正文；pending 是可能截断结束标记的尾巴，两块不重叠
        collected: list[str] = []
        pending = ""
        # 没收到结束标记（命令里 exit、shell 崩了）时按 -1 报，避免伪造成成功
        exit_code = -1
        timed_out = False
        deadline = time.monotonic() + max(_MIN_TIMEOUT, timeout)
        last_cancel_check = 0.0

        while True:
            now = time.monotonic()
            if run_id and now - last_cancel_check >= 0.3:
                last_cancel_check = now
                if is_cancelled(run_id, repo):
                    self.close()
                    from core.loop import AgentCancelled

                    raise AgentCancelled("运行已取消，命令已终止")
            if now >= deadline:
                timed_out = True
                self.close()
                break

            eof = False
            chunk = transport.read(0.2)
            if chunk is None:
                pass
            elif not chunk:
                eof = True
            else:
                buffer += self._decoder.decode(chunk)
            if transport.poll() is not None:
                while True:
                    rest = transport.read(0.0)
                    if not rest:
                        break
                    buffer += self._decoder.decode(rest)
                eof = True

            if not started:
                index = buffer.find(start + "\n")
                if index >= 0:
                    buffer = buffer[index + len(start) + 1 :]
                    started = True
                elif eof:
                    break
                else:
                    # 只保留可能的半个标记，丢掉其它内容（上一条命令的后台输出）
                    buffer = buffer[-(len(start) + 2) :]
                    continue

            pending += buffer
            buffer = ""
            index = pending.find("\n" + end)
            if index >= 0:
                collected.append(pending[: index + 1])
                tail = pending[index + 1 + len(end) :]
                line_end = tail.find("\n")
                marker = tail[:line_end] if line_end >= 0 else tail
                self._residual = tail[line_end + 1 :] if line_end >= 0 else ""
                raw_rc, _, raw_cwd = marker.partition("|")
                try:
                    exit_code = int(raw_rc)
                except ValueError:
                    exit_code = -1
                if raw_cwd.startswith("/"):
                    self.cwd = raw_cwd
                pending = ""
                break

            # 标记可能被读成两段：留出重叠再继续找
            keep = len(end) + 8
            if len(pending) > keep:
                collected.append(pending[:-keep])
                pending = pending[-keep:]
            text_so_far = "".join(collected) + pending
            if sink is not None and text_so_far:
                sink(len(text_so_far), text_so_far)
            if eof:
                break

        return "".join(collected) + pending, exit_code, timed_out


# -- 会话注册表 -------------------------------------------------------


def get_session(root: str, *, run_id: str | None) -> ShellSession:
    if not run_id:
        raise ShellSessionGone("没有运行上下文")
    key = (run_id, root)
    with _registry_lock:
        session = _sessions.get(key)
        if session is None or not session.alive:
            session = ShellSession(key, _local_spawn(root), cwd=root)
            _sessions[key] = session
        return session


def _local_spawn(root: str) -> Callable[[], ShellTransport]:
    def spawn() -> ShellTransport:
        return PopenTransport(
            subprocess.Popen(
                ["/bin/bash", "--noprofile", "--norc"],
                cwd=root,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        )

    return spawn


def get_remote_session(
    *,
    run_id: str,
    host: str,
    transport_factory: Callable[[], ShellTransport],
) -> ShellSession:
    """一条按运行复用的远端 shell（长驻 ssh / paramiko 通道）。"""
    key = (run_id, f"remote:{host}")
    with _registry_lock:
        session = _sessions.get(key)
        if session is None or not session.alive:
            session = ShellSession(key, transport_factory)
            _sessions[key] = session
        return session


def forget_remote_session(run_id: str, host: str) -> None:
    key = (run_id, f"remote:{host}")
    with _registry_lock:
        session = _sessions.pop(key, None)
    if session is not None:
        session.close()


def remember_remote_cwd(run_id: str | None, host: str, cwd: str) -> None:
    if not run_id or not cwd.startswith("/"):
        return
    with _registry_lock:
        _remote_cwds[(run_id, host)] = cwd


def remote_cwd(run_id: str | None, host: str) -> str | None:
    if not run_id:
        return None
    with _registry_lock:
        return _remote_cwds.get((run_id, host))


def release_run(run_id: str) -> None:
    """运行结束：关掉本地会话并清掉远端目录记录。"""
    with _registry_lock:
        keys = [key for key in _sessions if key[0] == run_id]
        sessions = [_sessions.pop(key) for key in keys]
        for key in [key for key in _remote_cwds if key[0] == run_id]:
            _remote_cwds.pop(key, None)
    for session in sessions:
        session.close()
    for closer in list(_run_closers):
        try:
            closer(run_id)
        except Exception:
            logger.debug("运行级会话清理失败", exc_info=True)


# -- 远端命令的 cwd 包装 ---------------------------------------------


def wrap_remote_cwd(command: str, cwd: str | None, token: str) -> str:
    """把命令包成「先 cd 到工作目录，结束时回报 cwd 和退出码」。"""
    body = command
    if cwd:
        body = (
            f"cd {shlex.quote(cwd)} 2>/dev/null || "
            f"{{ echo '目录不存在，按原目录执行：{cwd}' >&2; }}; "
            + "{\n"
            + command
            + "\n}"
        )
    return body + f"\n__ops_rc=$?; printf '\\n{token}%s|%s\\n' \"$__ops_rc\" \"$PWD\""


def split_remote_cwd(output: str, token: str) -> tuple[str, str | None, int | None]:
    """从输出尾部取回 cwd 与退出码，并把标记行去掉。"""
    index = output.rfind("\n" + token)
    if index < 0:
        return output, None, None
    head = output[: index + 1]
    tail = output[index + 1 :]
    line_end = tail.find("\n")
    line = tail[:line_end] if line_end >= 0 else tail
    remainder = tail[line_end + 1 :] if line_end >= 0 else ""
    raw = line[len(token) :]
    raw_rc, _, raw_cwd = raw.partition("|")
    try:
        exit_code: int | None = int(raw_rc)
    except ValueError:
        exit_code = None
    cwd = raw_cwd.strip() if raw_cwd.strip().startswith("/") else None
    return head + remainder, cwd, exit_code
