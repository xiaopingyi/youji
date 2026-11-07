"""tssh 兼容通道的持久会话：过一次堡垒机菜单，后续命令复用同一个远端 shell。

tssh 本身负责菜单 / 动态口令 / 加密口令，这里只负责：
登录完成后保持 PTY、按标记执行命令、把输出清洗成纯文本。
"""

from __future__ import annotations

import logging
import re
import secrets
import shlex
import time
from pathlib import Path
from typing import Any

from core.run_context import CURRENT_REPO, CURRENT_RUN_ID, is_cancelled
from core.shell_session import add_run_closer
from ops_agent.tssh_compat import (
    _LOGIN_SETTLE_SECONDS,
    _NATIVE_SHELL_PROMPT,
    _PROBE_TIMEOUT_SECONDS,
    _QUIET_SECONDS,
    _Session,
    _clean_text,
    _last_lines,
    _login_error,
    _run_post_steps,
    _strip_prompts,
    _write_private_file,
    build_tssh_config,
    find_tssh,
)
from ops_agent.tssh_compat import TsshError

logger = logging.getLogger(__name__)

_KEEP_TEXT = 6000

_sessions: dict[tuple[str, str], "TsshPersistentSession"] = {}
_failures: dict[str, float] = {}
_FAILURE_TTL_SECONDS = 600.0


def mark_tssh_session_failed(alias: str) -> None:
    _failures[alias] = time.monotonic()


def mark_tssh_session_ok(alias: str) -> None:
    _failures.pop(alias, None)


def tssh_session_recently_failed(alias: str) -> bool:
    at = _failures.get(alias)
    if at is None:
        return False
    if time.monotonic() - at < _FAILURE_TTL_SECONDS:
        return True
    _failures.pop(alias, None)
    return False


class TsshSessionGone(TsshError):
    """会话已退出，需要重建。"""


class TsshSessionTimeout(TsshError):
    """命令超时；会话状态不可信，已关闭。"""

    def __init__(self, message: str, partial: str = "") -> None:
        super().__init__(message)
        self.partial = partial


def is_tssh_compat(target: Any) -> bool:
    return getattr(target, "compat_mode", "native") in ("tssh", "native_tssh")


def _login(
    target: Any, *, login_timeout: float = 90.0
) -> tuple[_Session, Path | None]:
    executable = find_tssh(target.compat_tssh_path)
    if executable is None:
        raise TsshError(
            "未找到 tssh。请先安装 trzsz-ssh（brew install trzsz-ssh），"
            "或在服务器配置中填写 tssh 可执行文件路径"
        )
    if getattr(target, "otp_secret", None):
        from ops_agent.otp import totp_code

        _, remaining = totp_code(
            target.otp_secret,
            period=target.otp_period,
            digits=target.otp_digits,
            algorithm=target.otp_algorithm,
        )
        if remaining < 10:
            time.sleep(remaining + 1)
    if getattr(target, "compat_mode", "native") == "tssh":
        config, alias = build_tssh_config(target)
        config_path: Path | None = _write_private_file(config)
        argv = [
            executable,
            "-F",
            str(config_path),
            "--tcp",
            "-o",
            "ConnectTimeout=15",
            alias,
        ]
    else:
        config_path = None
        argv = [
            executable,
            "--tcp",
            "-o",
            "ConnectTimeout=15",
            getattr(target, "config_alias", None) or target.alias,
        ]

    tag = secrets.token_hex(6)
    session = _Session(argv)
    deadline = time.time() + max(30.0, login_timeout)
    ready_re = re.compile(rf"__OPS_READY_{tag}__")
    try:
        steps = getattr(target, "compat_post_steps", ())
        if steps:
            _run_post_steps(session, target, deadline, None)
        if getattr(target, "compat_mode", "native") != "tssh":
            # 本机 tssh 配置：等原生 shell 提示符出现，再接管输入
            prompt_found = False
            while time.time() < deadline:
                session.read(0.25)
                if _NATIVE_SHELL_PROMPT.search(_clean_text(session.text)):
                    prompt_found = True
                    break
                if session.process.poll() is not None:
                    break
            if not prompt_found:
                raise TsshError(
                    "未能进入远端 Shell：" + _last_lines(_clean_text(session.text))
                )
            session.write("stty -echo 2>/dev/null\n")
            time.sleep(0.3)
            session.write(f"printf '__OPS_READY_{tag}__\\n'\n")
            if session.wait_for(
                ready_re, min(deadline, time.time() + _PROBE_TIMEOUT_SECONDS)
            ) is None:
                raise TsshError(
                    "远端 Shell 未响应探测标记：" + _last_lines(_clean_text(session.text))
                )
            session.text = ""
            return session, config_path
        ready = None
        started = time.time()
        for attempt in range(3):
            quiet_deadline = min(deadline, time.time() + 10)
            last_change = time.time()
            while time.time() < quiet_deadline:
                before = len(session.text)
                session.read(0.2)
                if len(session.text) != before:
                    last_change = time.time()
                if (
                    time.time() - last_change >= _QUIET_SECONDS
                    and time.time() - started >= _LOGIN_SETTLE_SECONDS
                ):
                    break
                if session.process.poll() is not None:
                    break
            error = _login_error(_clean_text(session.text))
            if error:
                raise TsshError(error)
            if session.process.poll() is not None:
                raise TsshError(
                    "tssh 会话在进入远端 Shell 前退出："
                    + _last_lines(_clean_text(session.text))
                )
            session.write("\n" if attempt else "")
            session.write(f"stty -echo 2>/dev/null; printf '__OPS_READY_{tag}__\\n'\n")
            ready = session.wait_for(
                ready_re,
                min(deadline, time.time() + _PROBE_TIMEOUT_SECONDS),
            )
            if ready:
                break
        if ready is None:
            raise TsshError(
                _login_error(_clean_text(session.text))
                or "兼容通道未能进入远端 Shell，可能在等待菜单/动态口令："
                + _last_lines(_clean_text(session.text))
            )
        # 登录横幅不计入第一条命令的输出
        session.text = ""
        return session, config_path
    except Exception:
        session.close()
        if config_path is not None:
            try:
                config_path.unlink()
            except OSError:
                pass
        raise


class TsshPersistentSession:
    """一条登录完成、按运行复用的 tssh 会话。"""

    def __init__(self, run_id: str, target: Any, *, login_timeout: float = 90.0):
        self.run_id = run_id
        self.target = target
        self.cwd = ""
        self._tag = secrets.token_hex(6)
        self._session, self._config_path = _login(target, login_timeout=login_timeout)

    @property
    def alive(self) -> bool:
        return self._session.process.poll() is None

    def close(self) -> None:
        try:
            self._session.close()
        finally:
            if self._config_path is not None:
                try:
                    self._config_path.unlink()
                except OSError:
                    pass

    def run(
        self,
        command: str,
        *,
        cwd: str | None = None,
        timeout: float = 60.0,
    ) -> tuple[str, int, bool]:
        """执行一条命令，返回 (输出, 退出码, 是否超时)。"""
        if not self.alive:
            raise TsshSessionGone("tssh 会话已结束")
        session = self._session
        base = len(_clean_text(session.text))
        begin = f"__OPS_BEGIN_{self._tag}__"
        end_prefix = f"__OPS_END_{self._tag}__"
        end_re = re.compile(rf"{re.escape(end_prefix)}(\d+)\|([^\r\n]*)")
        begin_cmd = f"printf '\\n{begin}\\n'"
        end_cmd = f"printf '\\n{end_prefix}%s|%s\\n' \"$__ops_rc\" \"$PWD\""
        lines_in: list[str] = [begin_cmd]
        if cwd:
            lines_in.append(f"cd {shlex.quote(cwd)} 2>/dev/null || true")
        lines_in += [
            "{",
            command,
            "} </dev/null 2>&1",
            "__ops_rc=$?",
            end_cmd,
        ]
        session.write("\n".join(lines_in) + "\n")

        deadline = time.time() + max(1.0, timeout)
        while time.time() < deadline:
            if is_cancelled(CURRENT_RUN_ID.get() or self.run_id, CURRENT_REPO.get()):
                self.close()
                from core.loop import AgentCancelled

                raise AgentCancelled("运行已取消，兼容通道已终止")
            session.read(0.2)
            window = _clean_text(session.text)[base:]
            match = end_re.search(window)
            if match:
                begin_pos = window.rfind(begin, 0, match.start())
                body_start = begin_pos + len(begin) if begin_pos >= 0 else 0
                text = _strip_prompts(window[body_start : match.start()])
                drop = {begin_cmd, end_cmd, "__ops_rc=$?"}
                lines = [
                    line for line in text.splitlines() if line.strip() not in drop
                ]
                raw_cwd = match.group(2).strip()
                if raw_cwd.startswith("/"):
                    self.cwd = raw_cwd
                self._trim(session)
                return "\n".join(lines).strip("\n"), int(match.group(1)), False
            if session.process.poll() is not None:
                break

        # 超时或会话退出：状态不可信，关掉交给调用方重建
        window = _clean_text(session.text)[base:]
        begin_pos = window.rfind(begin)
        partial = _strip_prompts(
            window[begin_pos + len(begin) :] if begin_pos >= 0 else window
        ).strip("\n")
        self.close()
        if time.time() >= deadline:
            raise TsshSessionTimeout("兼容通道命令执行超时", partial)
        raise TsshSessionGone(
            "tssh 会话在命令执行期间退出：" + _last_lines(partial or "无输出")
        )

    @staticmethod
    def _trim(session: _Session) -> None:
        """控制累积文本，避免长会话越滚越大。"""
        if len(session.text) > _KEEP_TEXT * 2:
            session.text = session.text[-_KEEP_TEXT:]


def get_tssh_session(run_id: str, target: Any) -> TsshPersistentSession:
    key = (run_id, target.alias)
    session = _sessions.get(key)
    if session is not None and session.alive:
        return session
    if session is not None:
        session.close()
    session = TsshPersistentSession(run_id, target)
    _sessions[key] = session
    return session


def forget_tssh_session(run_id: str, alias: str) -> None:
    key = (run_id, alias)
    session = _sessions.pop(key, None)
    if session is not None:
        session.close()


def release_tssh_sessions(run_id: str) -> None:
    keys = [key for key in _sessions if key[0] == run_id]
    sessions = [_sessions.pop(key) for key in keys]
    for session in sessions:
        try:
            session.close()
        except Exception:
            logger.debug("关闭 tssh 会话失败", exc_info=True)


add_run_closer(release_tssh_sessions)
