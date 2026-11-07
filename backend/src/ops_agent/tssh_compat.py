"""tssh 兼容通道：旧版主机密钥、堡垒机菜单与动态口令。"""

from __future__ import annotations

import fcntl
import os
import pty
import re
import secrets
import select
import shlex
import shutil
import struct
import signal
import subprocess
import termios
import time
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from ops_agent.config import ServerTarget
from ops_agent.otp import totp_code
from core.storage import data_dir
from core.run_context import CURRENT_REPO, CURRENT_RUN_ID, is_cancelled

_SECRET_KEY = b"THE_UNSAFE_KEY_FOR_ENCODING_ONLY"
_LOGIN_SETTLE_SECONDS = 8.0
_QUIET_SECONDS = 1.2
_PROBE_TIMEOUT_SECONDS = 8
_KNOWN_TSSH_PATHS = (
    "/opt/homebrew/bin/tssh",
    "/usr/local/bin/tssh",
    "/usr/bin/tssh",
)
_ANSI_OSC = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
_ANSI_CSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
_ANSI_SIMPLE = re.compile(r"\x1b[()][A-Z0-9]")
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_PROMPT_BRACKET = re.compile(r"(?m)^\[[^\]\n]{1,160}\][#$]\s?")
_PROMPT_USER_HOST = re.compile(r"(?m)^[\w.-]+@[\w.-]+:[^\n]{0,120}[#$]\s?")
_AUTH_ERRORS = re.compile(
    r"(permission denied|authentication failed|access denied|认证失败|密码错误)",
    re.IGNORECASE,
)
_RESOURCE_AUTH_ERRORS = re.compile(
    r"(验证失败|认证失败|password incorrect|invalid password)",
    re.IGNORECASE,
)
_OTP_ERRORS = re.compile(
    r"((?:otp|令牌|验证码).{0,24}(?:错误|失败|无效|过期|invalid|incorrect|denied|expired))",
    re.IGNORECASE | re.DOTALL,
)
_NETWORK_ERRORS = re.compile(
    r"(connection refused|connection timed out|no route to host|"
    r"host key verification failed|remote host identification has changed)",
    re.IGNORECASE,
)


class TsshError(RuntimeError):
    pass


def find_tssh(path: str | None = None) -> str | None:
    if path:
        candidate = Path(os.path.expanduser(path)).expanduser()
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
        return None
    found = shutil.which("tssh")
    if found:
        return found
    for candidate in _KNOWN_TSSH_PATHS:
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def encode_secret(value: str) -> str:
    nonce = os.urandom(12)
    sealed = nonce + AESGCM(_SECRET_KEY).encrypt(
        nonce, value.encode("utf-8"), None
    )
    return sealed.hex()


def _config_path(value: str) -> str:
    if any(char.isspace() for char in value):
        return f'"{value}"'
    return value


def _host_block(
    alias: str,
    node: ServerTarget,
    *,
    proxy_alias: str | None,
    known_hosts: str,
) -> list[str]:
    if not node.address or not node.ssh_user:
        raise TsshError(f"兼容通道节点 {node.alias} 缺少地址或 SSH 用户")
    lines = [
        f"Host {alias}",
        f"    HostName {node.address}",
        f"    Port {node.ssh_port or 22}",
        f"    User {node.ssh_user}",
        f"    UserKnownHostsFile {_config_path(known_hosts)}",
        "    StrictHostKeyChecking accept-new",
        "    ConnectTimeout 15",
        "    ServerAliveInterval 30",
        "    RequestTTY force",
    ]
    if proxy_alias:
        lines.append(f"    ProxyJump {proxy_alias}")
    auth_method = getattr(node, "auth_method", "agent") or "agent"
    if auth_method == "password":
        if not node.password:
            raise TsshError(f"兼容通道节点 {node.alias} 缺少密码")
        encoded = encode_secret(node.password)
        lines += [
            f"    #!! encPassword {encoded}",
            f"    #!! encQuestionAnswer1 {encoded}",
        ]
    elif auth_method == "key":
        if not node.identity_file:
            raise TsshError(f"兼容通道节点 {node.alias} 缺少私钥路径")
        lines += [
            f"    IdentityFile {_config_path(os.path.expanduser(node.identity_file))}",
            "    IdentitiesOnly yes",
            "    PreferredAuthentications publickey",
            "    BatchMode yes",
        ]
    else:
        lines += ["    PreferredAuthentications publickey", "    BatchMode yes"]
    return lines


def build_tssh_config(
    target: ServerTarget,
    *,
    known_hosts: str | None = None,
) -> tuple[str, str]:
    token = secrets.token_hex(4)
    jump_aliases = [
        f"ops-jump-{index}-{token}" for index in range(len(target.jump_chain))
    ]
    target_alias = f"ops-target-{token}"
    for node in target.jump_chain:
        if getattr(node, "otp_secret", None):
            raise TsshError(
                f"兼容通道暂不支持跳板机 {node.alias} 的动态口令，"
                "请为跳板使用密码或密钥认证"
            )
    known_hosts = known_hosts or str(Path.home() / ".ssh" / "known_hosts")
    blocks: list[list[str]] = []
    previous: str | None = None
    for index, node in enumerate(target.jump_chain):
        alias = jump_aliases[index]
        blocks.append(
            _host_block(
                alias, node, proxy_alias=previous, known_hosts=known_hosts
            )
        )
        previous = alias
    if not target.address or not target.ssh_user:
        raise TsshError(f"兼容通道目标 {target.alias} 缺少地址或 SSH 用户")
    target_lines = _host_block(
        target_alias,
        target,
        proxy_alias=previous,
        known_hosts=known_hosts,
    )
    menu_choice = (target.compat_menu_choice or "").strip()
    menu_pattern = (target.compat_menu_pattern or "OTP").strip()
    otp_pattern = (target.compat_otp_pattern or "OTP").strip()
    has_otp = bool(target.otp_secret)
    otp_code = None
    if has_otp:
        otp_code, _ = totp_code(
            target.otp_secret or "",
            period=target.otp_period,
            digits=target.otp_digits,
            algorithm=target.otp_algorithm,
        )

    def paced_menu() -> str:
        # 堡垒机按单字符读取，数字与回车必须分开发送。
        return "\\|".join([menu_choice, "", "", "", "\\r"])

    def paced_otp(code: str) -> str:
        return "\\|".join([*list(code), "\\r"])

    expect: list[str] = []
    if has_otp and menu_choice:
        send = f"{paced_menu()}\\|{paced_otp(otp_code or '')}"
        expect = [
            "    #!! ExpectCount 1",
            "    #!! ExpectTimeout 90",
            "    #!! ExpectSleepMS 350",
            f"    #!! ExpectPattern1 {menu_pattern}",
            f"    #!! ExpectSendText1 {send}",
        ]
    elif has_otp and otp_pattern:
        expect = [
            "    #!! ExpectCount 1",
            "    #!! ExpectTimeout 90",
            "    #!! ExpectSleepMS 350",
            f"    #!! ExpectPattern1 {otp_pattern}",
            f"    #!! ExpectSendText1 {paced_otp(otp_code or '')}",
        ]
    elif menu_choice:
        expect = [
            "    #!! ExpectCount 1",
            "    #!! ExpectTimeout 90",
            "    #!! ExpectSleepMS 350",
            f"    #!! ExpectPattern1 {menu_pattern}",
            f"    #!! ExpectSendText1 {paced_menu()}",
        ]
    target_lines += expect
    blocks.append(target_lines)
    return "\n\n".join("\n".join(block) for block in blocks) + "\n", target_alias


def _write_private_file(content: str) -> Path:
    directory = data_dir() / "tssh-compat"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = directory / f"session-{secrets.token_hex(8)}.conf"
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(content)
    return path


def _clean_text(text: str) -> str:
    text = _ANSI_OSC.sub("", text)
    text = _ANSI_CSI.sub("", text)
    text = _ANSI_SIMPLE.sub("", text)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return _CONTROL.sub("", text)


def _strip_prompts(text: str) -> str:
    text = _PROMPT_BRACKET.sub("", text)
    return _PROMPT_USER_HOST.sub("", text)


def _trace(
    trace: list[dict[str, Any]] | None,
    node: str,
    stage: str,
    status: str,
    detail: str,
) -> None:
    if trace is not None:
        trace.append(
            {
                "node": node,
                "stage": stage,
                "status": status,
                "detail": detail[:600],
            }
        )


class _Session:
    def __init__(self, argv: list[str]) -> None:
        master_fd, slave_fd = pty.openpty()
        fcntl.ioctl(
            slave_fd,
            termios.TIOCSWINSZ,
            struct.pack("HHHH", 50, 500, 0, 0),
        )
        env = dict(os.environ)
        env.setdefault("TERM", "xterm-256color")
        env.setdefault("LANG", "en_US.UTF-8")
        try:
            self.process = subprocess.Popen(
                argv,
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=slave_fd,
                env=env,
                close_fds=True,
                start_new_session=True,
            )
        finally:
            os.close(slave_fd)
        self.master_fd = master_fd
        self.text = ""

    def read(self, timeout: float = 0.2) -> str:
        try:
            ready, _, _ = select.select([self.master_fd], [], [], timeout)
        except (OSError, ValueError):
            return ""
        if not ready:
            return ""
        try:
            chunk = os.read(self.master_fd, 65536)
        except OSError:
            return ""
        if not chunk:
            return ""
        decoded = chunk.decode("utf-8", "replace")
        self.text = (self.text + decoded)[-200_000:]
        return decoded

    def write(self, value: str) -> None:
        os.write(self.master_fd, value.encode("utf-8", "replace"))

    def send_step(self, value: str, *, secret: bool = False) -> None:
        if secret:
            # 部分堡垒机会预填上次密码，先清空输入行再输入。
            self.write("\x15")
            time.sleep(0.2)
            self.write("\x7f" * 40)
            time.sleep(0.3)
        delay = 0.12 if secret else 0.08
        for char in value:
            self.write(char)
            time.sleep(delay)
        time.sleep(1.2)
        self.write("\r")

    def wait_for(
        self,
        pattern: re.Pattern[str],
        deadline: float,
    ) -> re.Match[str] | None:
        while time.time() < deadline:
            if is_cancelled(CURRENT_RUN_ID.get(), CURRENT_REPO.get()):
                self.close()
                from core.loop import AgentCancelled

                raise AgentCancelled("运行已取消，兼容通道已终止")
            self.read(0.2)
            match = pattern.search(_clean_text(self.text))
            if match:
                return match
            if self.process.poll() is not None:
                self.read(0.1)
                match = pattern.search(_clean_text(self.text))
                if match:
                    return match
                break
        return None

    def close(self) -> None:
        try:
            if self.process.poll() is None:
                try:
                    self.write("exit\n")
                except OSError:
                    pass
            try:
                self.process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                # 子进程可能还占着 PTY：杀掉整个进程组，避免关闭时卡住或泄漏 fd
                try:
                    os.killpg(self.process.pid, signal.SIGKILL)
                except OSError:
                    try:
                        self.process.kill()
                    except OSError:
                        pass
                try:
                    self.process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
        finally:
            try:
                os.close(self.master_fd)
            except OSError:
                pass


def _login_error(text: str) -> str | None:
    if _NETWORK_ERRORS.search(text):
        return f"兼容通道网络/主机密钥错误：{_last_lines(text)}"
    if _RESOURCE_AUTH_ERRORS.search(text):
        return (
            "下游资源认证失败，请检查「下游资源账户/密码」配置："
            + _last_lines(text)
        )
    if _OTP_ERRORS.search(text):
        return f"动态口令被拒绝：{_last_lines(text)}"
    if _AUTH_ERRORS.search(text):
        return f"SSH 认证失败：{_last_lines(text)}"
    return None


def _last_lines(text: str, limit: int = 400) -> str:
    cleaned = " ".join(line.strip() for line in text.splitlines() if line.strip())
    cleaned = re.sub(r"\*{6,}", "******", cleaned)
    return cleaned[-limit:] or "无输出"


def _run_command(
    session: _Session,
    command: str,
    deadline: float,
    tag: str,
) -> tuple[str, int]:
    begin = f"__OPS_BEGIN_{tag}__"
    exit_prefix = f"__OPS_EXIT_{tag}__"
    exit_re = re.compile(rf"{re.escape(exit_prefix)}(\d+)")
    begin_cmd = f"printf '\\n{begin}\\n'"
    exit_cmd = f"printf '\\n{exit_prefix}%s\\n' \"$?\""
    wrapped = f"sh -c {shlex.quote(command)}"
    session.write(begin_cmd + "\n")
    session.write(wrapped + "\n")
    session.write(exit_cmd + "\n")
    match = session.wait_for(exit_re, deadline)
    if match is None:
        raise TsshError(
            "兼容通道命令执行超时；"
            + (f"最近输出：{_last_lines(_clean_text(session.text))}" if session.text else "无输出")
        )
    clean = _clean_text(session.text)
    begin_pos = clean.rfind(begin, 0, match.start())
    body_start = begin_pos + len(begin) if begin_pos >= 0 else 0
    body = _strip_prompts(clean[body_start : match.start()])
    drop = {begin_cmd, wrapped, exit_cmd}
    lines = [line for line in body.splitlines() if line.strip() not in drop]
    output = "\n".join(lines).strip("\n")
    return output, int(match.group(1))


def _match_resource_index(text: str, value: str) -> str | None:
    needle = (value or "").strip().lower()
    if not needle:
        return None
    for line in text.splitlines():
        if needle not in line.lower():
            continue
        match = re.search(r"\[(\d+)\]", line)
        if match:
            return match.group(1)
    return None


def _run_post_steps(
    session: _Session,
    target: ServerTarget,
    deadline: float,
    trace: list[dict[str, Any]] | None,
) -> None:
    steps = getattr(target, "compat_post_steps", ())
    if not steps:
        return
    cursor = 0
    for index, (pattern, raw_send) in enumerate(steps, 1):
        wait_deadline = min(deadline, time.time() + 12)
        segment_start = cursor
        found = -1
        text = ""
        while time.time() < wait_deadline:
            session.read(0.2)
            text = _clean_text(session.text)
            position = text.lower().find(pattern.lower(), cursor)
            if position >= 0:
                found = position + len(pattern)
                break
            if session.process.poll() is not None:
                break
        if found < 0:
            raise TsshError(
                f"兼容通道未等到登录提示「{pattern}」；最近输出：{_last_lines(text)}"
            )
        segment = text[segment_start:found]
        value = raw_send
        if index == 1 and getattr(target, "compat_resource_strategy", "index") == "match":
            match_value = (
                getattr(target, "compat_expected_address", None)
                or getattr(target, "compat_resource_value", "")
                or raw_send
            )
            matched = _match_resource_index(segment, match_value)
            if matched is None:
                raise TsshError(
                    f"堡垒机资源菜单中未找到与 {match_value} 匹配的条目；"
                    "请检查连接链路的资源匹配值、菜单提示或目标地址"
                )
            value = matched
        elif index == 1 and getattr(
            target, "compat_expected_address", None
        ):
            expected = str(target.compat_expected_address)
            if expected.lower() not in segment.lower():
                raise TsshError(
                    f"堡垒机资源菜单中没有出现目标地址 {expected}；"
                    "请检查资源菜单提示或目标地址"
                )
        cursor = found
        for placeholder, answer in (
            ("{resource_user}", target.compat_user or target.ssh_user or ""),
            ("{resource_password}", target.compat_password or target.password or ""),
            ("{user}", target.ssh_user or ""),
            ("{password}", target.password or ""),
        ):
            value = value.replace(placeholder, answer)
        if not value:
            raise TsshError(f"登录后交互步骤「{pattern}」的发送内容为空")
        if value.strip().lower() in {"{enter}", "<enter>"}:
            time.sleep(0.4)
            session.write("\r")
            time.sleep(1.0)
            session.read(0.2)
            _trace(
                trace,
                target.alias,
                "login",
                "running",
                f"已响应第 {index} 个登录提示：{pattern}（确认）",
            )
            continue
        time.sleep(0.4)
        secret = (
            "{resource_password}" in raw_send
            or "{password}" in raw_send
            or "密码" in pattern
            or "password" in pattern.lower()
        )
        session.send_step(value, secret=secret)
        time.sleep(5.0 if secret else 1.5)
        session.read(0.2)
        after = _clean_text(session.text)
        if _RESOURCE_AUTH_ERRORS.search(after):
            raise TsshError(
                "下游资源认证失败，请检查「下游资源账户/密码」配置："
                + _last_lines(after)
            )
        detail = f"已响应第 {index} 个登录提示：{pattern}"
        if index == 1 and value.isdigit():
            detail += f"（资源序号 {value}）"
        _trace(
            trace,
            target.alias,
            "login",
            "running",
            detail,
        )
    time.sleep(3.0)


def run_tssh(
    target: ServerTarget,
    command: str,
    *,
    timeout: int = 15,
    trace: list[dict[str, Any]] | None = None,
) -> tuple[str, str]:
    if (target.compat_mode or "native") != "tssh":
        raise TsshError("该服务器未启用 tssh 兼容通道")
    executable = find_tssh(target.compat_tssh_path)
    if executable is None:
        raise TsshError(
            "未找到 tssh。请先安装 trzsz-ssh（brew install trzsz-ssh），"
            "或在服务器配置中填写 tssh 可执行文件路径"
        )
    if target.otp_secret:
        _, remaining = totp_code(
            target.otp_secret,
            period=target.otp_period,
            digits=target.otp_digits,
            algorithm=target.otp_algorithm,
        )
        if remaining < 10:
            time.sleep(remaining + 1)
    config, alias = build_tssh_config(target)
    config_path = _write_private_file(config)
    jump_count = len(target.jump_chain)
    _trace(
        trace,
        target.alias,
        "compat",
        "ok",
        f"兼容配置已生成（跳板 {jump_count} 级，"
        f"{'启用' if target.otp_secret else '未启用'}自动口令）",
    )
    argv = [
        executable,
        "-F",
        str(config_path),
        "--tcp",
        "-o",
        "ConnectTimeout=15",
        alias,
    ]
    session: _Session | None = None
    tag = secrets.token_hex(6)
    overall_deadline = time.time() + max(60, timeout + 40)
    started = time.time()
    try:
        ssh_dir = Path.home() / ".ssh"
        ssh_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        session = _Session(argv)
        _trace(
            trace,
            target.alias,
            "tssh",
            "ok",
            f"已启动 tssh 兼容会话（{Path(executable).name}）",
        )
        ready_re = re.compile(rf"(?m)^__OPS_READY_{tag}__$")
        steps = getattr(target, "compat_post_steps", ())
        if steps:
            _trace(
                trace,
                target.alias,
                "login",
                "running",
                f"按配置处理 {len(steps)} 个登录后交互步骤",
            )
            _run_post_steps(session, target, overall_deadline, trace)
        ready = None
        attempts = 3
        for attempt in range(attempts):
            quiet_deadline = min(overall_deadline, time.time() + 10)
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
            session.write(
                f"stty -echo 2>/dev/null; printf '__OPS_READY_{tag}__\\n'\n"
            )
            ready = session.wait_for(
                ready_re,
                min(overall_deadline, time.time() + _PROBE_TIMEOUT_SECONDS),
            )
            if ready:
                break
        if ready is None:
            error = _login_error(_clean_text(session.text))
            raise TsshError(
                error
                or (
                    "兼容通道未能进入远端 Shell，可能在等待菜单/动态口令；"
                    + f"最近输出：{_last_lines(_clean_text(session.text))}"
                )
            )
        _trace(
            trace,
            target.alias,
            "login",
            "ok",
            "堡垒机菜单/动态口令交互完成，已进入远端 Shell",
        )
        _trace(trace, target.alias, "exec", "running", "执行远端命令")
        output, code = _run_command(
            session, command, min(overall_deadline, time.time() + max(5, timeout)), tag
        )
        _trace(
            trace,
            target.alias,
            "exec",
            "ok" if code == 0 else "failed",
            f"命令执行完成（exit {code}）",
        )
        stderr = "" if code == 0 else f"\n[exit code {code}]"
        return output, stderr
    except TsshError:
        raise
    except Exception as exc:
        raise TsshError(f"tssh 兼容通道异常：{exc}") from exc
    finally:
        if session is not None:
            session.close()
        try:
            config_path.unlink()
        except OSError:
            pass


def _bridge_session(session: _Session) -> None:
    """把已经完成登录自动化的 PTY 会话交给本地终端。"""
    import select as _select
    import signal
    import sys
    import termios
    import tty

    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    if not os.isatty(stdin_fd):
        raise TsshError("Agent 托管连接需要交互式终端")
    original = termios.tcgetattr(stdin_fd)
    resized = False
    previous_handler = signal.getsignal(signal.SIGWINCH)

    def on_resize(_signum: int, _frame: Any) -> None:
        nonlocal resized
        resized = True

    def sync_size() -> None:
        try:
            size = fcntl.ioctl(stdin_fd, termios.TIOCGWINSZ, b"\x00" * 8)
            fcntl.ioctl(session.master_fd, termios.TIOCSWINSZ, size)
        except OSError:
            pass

    signal.signal(signal.SIGWINCH, on_resize)
    try:
        tty.setraw(stdin_fd)
        sync_size()
        buffered = session.text[-8000:]
        if buffered:
            os.write(stdout_fd, buffered.encode("utf-8", "replace"))
        while session.process.poll() is None:
            if resized:
                resized = False
                sync_size()
            try:
                ready, _, _ = _select.select(
                    [stdin_fd, session.master_fd], [], [], 0.5
                )
            except (OSError, ValueError):
                break
            if stdin_fd in ready:
                data = os.read(stdin_fd, 4096)
                if not data:
                    break
                try:
                    os.write(session.master_fd, data)
                except OSError:
                    break
            if session.master_fd in ready:
                try:
                    data = os.read(session.master_fd, 65536)
                except OSError:
                    break
                if not data:
                    break
                os.write(stdout_fd, data)
    finally:
        signal.signal(signal.SIGWINCH, previous_handler)
        termios.tcsetattr(stdin_fd, termios.TCSADRAIN, original)


def interactive_connect(target: ServerTarget) -> None:
    """登录链路、执行登录后交互步骤，然后把 PTY 交给本地终端。"""
    executable = find_tssh(target.compat_tssh_path)
    if executable is None:
        raise TsshError("未找到 tssh")
    if target.otp_secret:
        _, remaining = totp_code(
            target.otp_secret,
            period=target.otp_period,
            digits=target.otp_digits,
            algorithm=target.otp_algorithm,
        )
        if remaining < 10:
            time.sleep(remaining + 1)
    config, alias = build_tssh_config(target)
    config_path = _write_private_file(config)
    session: _Session | None = None
    try:
        session = _Session(
            [
                executable,
                "-F",
                str(config_path),
                "--tcp",
                "-o",
                "ConnectTimeout=15",
                alias,
            ]
        )
        steps = getattr(target, "compat_post_steps", ())
        if steps:
            _run_post_steps(
                session,
                target,
                time.time() + 120,
                None,
            )
        _bridge_session(session)
    finally:
        if session is not None:
            session.close()
        try:
            config_path.unlink()
        except OSError:
            pass


_NATIVE_SHELL_PROMPT = re.compile(r"(?m)[^\n]*[#$]\s*$")


def run_native_target(
    target: ServerTarget,
    command: str,
    *,
    timeout: int = 15,
    trace: list[dict[str, Any]] | None = None,
) -> tuple[str, str]:
    """通过本机 tssh 配置执行命令；支持原生菜单交互步骤。"""
    executable = find_tssh(target.compat_tssh_path)
    if executable is None:
        raise TsshError("未找到 tssh")
    alias = target.config_alias or target.alias
    session: _Session | None = None
    try:
        session = _Session(
            [
                executable,
                "--tcp",
                "-o",
                "ConnectTimeout=15",
                alias,
            ]
        )
        _trace(trace, target.alias, "tssh", "ok", "使用本机 tssh 配置")
        if getattr(target, "compat_post_steps", ()):
            _run_post_steps(
                session,
                target,
                time.time() + max(90, timeout + 60),
                trace,
            )
        login_deadline = time.time() + max(45, timeout + 20)
        prompt_found = False
        while time.time() < login_deadline:
            session.read(0.25)
            text = _clean_text(session.text)
            if _NATIVE_SHELL_PROMPT.search(text):
                prompt_found = True
                break
            if session.process.poll() is not None:
                break
        if not prompt_found:
            raise TsshError(
                "未能进入远端 Shell："
                + _last_lines(_clean_text(session.text))
            )
        _trace(trace, target.alias, "shell", "ok", "已进入远端 Shell")
        tag = secrets.token_hex(4)
        begin = f"__OPS_NATIVE_BEGIN_{tag}__"
        end = f"__OPS_NATIVE_END_{tag}__"
        session.write("stty -echo 2>/dev/null\n")
        time.sleep(0.3)
        session.write(f"printf '{begin}\\n'\n")
        session.write(command.rstrip("\n") + "\n")
        session.write(f"printf '\\n{end}:%s\\n' \"$?\"\n")
        marker = re.compile(rf"(?m)^{end}:(\d+)\s*$")
        match = session.wait_for(marker, time.time() + timeout)
        if match is None:
            raise TsshError(
                "远端命令执行超时："
                + _last_lines(_clean_text(session.text))
            )
        text = _clean_text(session.text)
        start = text.rfind(begin)
        if start < 0:
            raise TsshError("远端命令没有返回结果标记")
        output = text[start + len(begin) : match.start()]
        output = output.replace("\r", "").strip("\n")
        code = int(match.group(1))
        if code != 0:
            output += f"\n(exit {code})"
        return output, ""
    finally:
        if session is not None:
            session.close()


def interactive_native_connect(target: ServerTarget) -> None:
    """本机 tssh 配置 + 原生菜单步骤，然后把 PTY 交给本地终端。"""
    executable = find_tssh(target.compat_tssh_path)
    if executable is None:
        raise TsshError("未找到 tssh")
    alias = target.config_alias or target.alias
    session: _Session | None = None
    try:
        session = _Session(
            [
                executable,
                "--tcp",
                "-o",
                "ConnectTimeout=15",
                alias,
            ]
        )
        if getattr(target, "compat_post_steps", ()):
            _run_post_steps(
                session,
                target,
                time.time() + 120,
                None,
            )
        _bridge_session(session)
    finally:
        if session is not None:
            session.close()