"""交互录制：在本机终端中记录一次菜单登录，生成 InteractionProfile 草稿。"""

from __future__ import annotations

import fcntl
import json
import os
import pty
import re
import select
import shlex
import signal
import struct
import subprocess
import sys
import termios
import time
import tty
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ops_agent.config import ServerTarget
from ops_agent.connect_session import build_terminal_script, python_cli
from core.storage import data_dir
from ops_agent.tssh_compat import find_tssh

_ANSI_OSC = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
_ANSI_CSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
_ANSI_SIMPLE = re.compile(r"\x1b[()][A-Z0-9]")
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_SECRET_PROMPT = re.compile(
    r"(?:(?:password|passwd|passcode|otp|verification code|one-time code)"
    r"[^\n:：]{0,30}[:：]\s*$|"
    r"(?:密码|动态口令|验证码|令牌)[^\n:：]{0,12}[:：]\s*$)",
    re.IGNORECASE,
)
_PROMPT_KEYWORDS = (
    "确认使用已保存的密码连接",
    "选择要访问的设备",
    "选择要访问",
    "请选择",
    "请选择操作",
    "SSH22",
    "用户:",
    "用户：",
    "MFA",
    "OTP",
)
_MAX_SECONDS = 600


class _StopRecording(Exception):
    pass


def recordings_dir() -> Path:
    path = data_dir() / "interaction-recordings"
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


def recording_path(recording_id: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9._-]", "", recording_id)
    if not safe:
        raise ValueError("录制 ID 不合法")
    return recordings_dir() / f"{safe}.json"


def _clean(text: str) -> str:
    text = _ANSI_OSC.sub("", text)
    text = _ANSI_CSI.sub("", text)
    text = _ANSI_SIMPLE.sub("", text)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return _CONTROL.sub("", text)


def _meaningful_lines(text: str) -> list[str]:
    lines: list[str] = []
    for line in _clean(text).splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if set(stripped) <= set("+-| \t"):
            continue
        lines.append(stripped)
    return lines


def _menu_row(text: str, value: str) -> str:
    if not re.fullmatch(r"\d{1,3}", value):
        return ""
    pattern = re.compile(rf"(?<![\d.]){re.escape(value)}[.)]\s*([^\r\n|+<]{{1,80}})")
    matches = pattern.findall(text)
    if not matches:
        return ""
    label = " ".join(matches[-1].split()).strip()
    if not label:
        return ""
    return f"{value}. {label}"[:120]


def _last_keyword(text: str) -> str:
    found = [(text.rfind(keyword), keyword) for keyword in _PROMPT_KEYWORDS]
    hits = [item for item in found if item[0] >= 0]
    return max(hits)[1] if hits else ""


def _extract_prompt(text: str, send: str) -> str:
    value = send.strip()
    if value and value != "{enter}":
        row = _menu_row(text, value)
        if row:
            return row
        if re.search(rf"\d+[.)]\s*{re.escape(value)}", text, re.I):
            match = re.search(
                rf"\d+[.)]\s*{re.escape(value)}[^\r\n|+<]{{0,60}}", text, re.I
            )
            if match:
                return " ".join(match.group(0).split())[:120]
        keyword = _last_keyword(text)
        if keyword:
            return keyword
        prompt = re.search(
            r"(?:用户|用户名|账号|账户|设备|地址|IP)[^\r\n|+<]{0,24}[:：][^\r\n|+<]{0,12}",
            text,
        )
        if prompt:
            return " ".join(prompt.group(0).split())[:120]
        lines = _meaningful_lines(text)[-20:]
        if lines:
            return lines[-1][:120]
        return "shell"
    keyword = _last_keyword(text)
    if keyword:
        return keyword
    lines = _meaningful_lines(text)[-20:]
    for line in reversed(lines):
        if len(line) <= 160 and line.endswith((":", "：")):
            return line[:120]
    return lines[-1][:120] if lines else "shell"


def _is_secret_prompt(text: str) -> str | None:
    lines = _meaningful_lines(text)
    for line in reversed(lines[-6:]):
        if "确认使用已保存的密码" in line:
            continue
        if _SECRET_PROMPT.search(line):
            return "otp" if re.search(r"otp|验证码|令牌|动态口令", line, re.I) else "password"
    return None


def _normalize_input(data: bytes) -> str | None:
    if data in (b"\r", b"\n", b"\r\n"):
        return "{enter}"
    if data.startswith(b"\x1b"):
        return None
    try:
        text = data.decode("utf-8", "replace")
    except Exception:
        return None
    text = text.replace("\r", "").replace("\n", "")
    if not text or len(text) > 200:
        return None
    if any(ord(char) < 32 for char in text):
        return None
    return text


def _shell_seen(text: str) -> bool:
    for line in _meaningful_lines(text)[-6:]:
        if not line.endswith(("$", "#")):
            continue
        if "@" in line or "~" in line or line.strip() in {"$", "#"}:
            return True
        if re.search(r"\b[\w.-]+@[\w.-]+\b", line):
            return True
    return False


def _prompt_window(screen: str, mark: int) -> str:
    window = screen[max(0, mark - 400) :]
    if len(_meaningful_lines(window)) < 2:
        window = screen[-16000:]
    return window


def _draft_steps(events: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    for event in events:
        prompt = str(event.get("prompt") or "").strip()
        send = str(event.get("send") or "").strip()
        if not prompt or not send:
            continue
        lines.append(f"{prompt} => {send}")
    return "\n".join(lines)


def _write_payload(path: Path, payload: dict[str, Any]) -> None:
    payload["updated_at"] = datetime.now(timezone.utc).isoformat()
    temp = path.with_name(path.name + f".{os.getpid()}.tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
        os.replace(temp, path)
    finally:
        try:
            temp.unlink()
        except OSError:
            pass


def _base_payload(
    recording_id: str, target_id: str | None, target_alias: str
) -> dict[str, Any]:
    now = datetime.now(timezone.utc).isoformat()
    return {
        "recording_id": recording_id,
        "target_id": target_id,
        "target_alias": target_alias,
        "created_at": now,
        "updated_at": now,
        "status": "recording",
        "completed": False,
        "login_detected": False,
        "steps": [],
        "draft_steps": "",
        "error": None,
        "warning": None,
    }


def create_recording(target_id: str, target_alias: str) -> dict[str, Any]:
    recording_id = uuid.uuid4().hex[:16]
    payload = _base_payload(recording_id, target_id, target_alias)
    _write_payload(recording_path(recording_id), payload)
    return payload


def build_recording_spec(target_id: str, recording_id: str) -> dict[str, Any]:
    command = [
        *python_cli("record"),
        "--target-id",
        target_id,
        "--recording-id",
        recording_id,
    ]
    path, content = build_terminal_script(f"record-{recording_id}.command", command)
    return {
        "recording_id": recording_id,
        "command": "bash " + shlex.quote(str(path)),
        "script": content,
        "script_path": str(path),
    }


def fail_recording(recording_id: str, error: str) -> None:
    path = recording_path(recording_id)
    try:
        payload = read_recording(recording_id)
    except (FileNotFoundError, ValueError):
        payload = _base_payload(recording_id, None, "")
    payload.update(
        {
            "status": "failed",
            "completed": True,
            "error": error[:800],
            "steps": payload.get("steps") or [],
            "draft_steps": payload.get("draft_steps") or "",
        }
    )
    _write_payload(path, payload)


def read_recording(recording_id: str) -> dict[str, Any]:
    path = recording_path(recording_id)
    if not path.is_file():
        raise FileNotFoundError("录制不存在或尚未开始")
    try:
        with path.open(encoding="utf-8") as handle:
            payload = json.load(handle)
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError("录制文件无法读取") from exc
    if payload.get("status") == "recording":
        try:
            updated = datetime.fromisoformat(str(payload.get("updated_at")))
            age = (datetime.now(timezone.utc) - updated).total_seconds()
        except (TypeError, ValueError):
            age = 0
        payload["stale"] = age > 180
    return payload


def record_target(
    target: ServerTarget,
    recording_id: str,
    *,
    target_id: str | None = None,
    max_seconds: int = _MAX_SECONDS,
) -> dict[str, Any]:
    if (getattr(target, "compat_mode", "native") or "native") != "native_tssh":
        raise RuntimeError("当前只支持录制使用本机 tssh 配置的服务器")
    executable = find_tssh(getattr(target, "compat_tssh_path", None))
    if executable is None:
        raise RuntimeError("未找到 tssh")
    if not os.isatty(sys.stdin.fileno()):
        raise RuntimeError("录制需要在交互式终端中运行")
    alias = getattr(target, "config_alias", None) or target.alias
    path = recording_path(recording_id)
    payload = _base_payload(recording_id, target_id, target.alias)
    _write_payload(path, payload)

    master_fd, slave_fd = pty.openpty()
    try:
        try:
            size = fcntl.ioctl(
                sys.stdin.fileno(), termios.TIOCGWINSZ, b"\x00" * 8
            )
            fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, size)
        except OSError:
            fcntl.ioctl(
                slave_fd,
                termios.TIOCSWINSZ,
                struct.pack("HHHH", 40, 120, 0, 0),
            )
        env = dict(os.environ)
        env.setdefault("TERM", "xterm-256color")
        process = subprocess.Popen(
            [executable, "--tcp", "-o", "ConnectTimeout=15", alias],
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            env=env,
            close_fds=True,
            start_new_session=True,
        )
    finally:
        os.close(slave_fd)

    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    previous = termios.tcgetattr(stdin_fd)
    screen = ""
    events: list[dict[str, Any]] = []
    mark = 0
    login_done = False
    warning: str | None = None
    error: str | None = None
    started_at = time.time()
    deadline = started_at + max(30, max_seconds)

    def snapshot(status: str = "recording") -> None:
        payload.update(
            {
                "status": status,
                "completed": status != "recording",
                "login_detected": login_done,
                "steps": events,
                "draft_steps": _draft_steps(events),
                "error": error,
                "warning": warning,
            }
        )
        try:
            _write_payload(path, payload)
        except OSError:
            pass

    def pump_master(timeout: float = 0.0) -> None:
        nonlocal screen, login_done
        wait = timeout
        while True:
            try:
                ready, _, _ = select.select([master_fd], [], [], wait)
            except (OSError, ValueError):
                return
            if not ready:
                return
            try:
                data = os.read(master_fd, 65536)
            except OSError:
                return
            if not data:
                return
            os.write(stdout_fd, data)
            screen = (screen + data.decode("utf-8", "replace"))[-60_000:]
            if not login_done and _shell_seen(screen):
                login_done = True
                snapshot()
            wait = 0.01

    def stop(_signum: int, _frame: Any) -> None:
        raise _StopRecording()

    previous_handlers: dict[int, Any] = {}
    for signum in (signal.SIGTERM, signal.SIGHUP):
        try:
            previous_handlers[signum] = signal.getsignal(signum)
            signal.signal(signum, stop)
        except (OSError, ValueError):
            pass
    try:
        tty.setraw(stdin_fd)
        while process.poll() is None and time.time() < deadline:
            try:
                ready, _, _ = select.select([stdin_fd, master_fd], [], [], 0.3)
            except (OSError, ValueError):
                break
            if master_fd in ready:
                pump_master()
            if stdin_fd in ready:
                if not login_done:
                    # 输入可能比输出转发更快，先把已到达的菜单输出读完再提取提示。
                    pump_master(0.02)
                try:
                    data = os.read(stdin_fd, 4096)
                except OSError:
                    break
                if not data:
                    break
                if not login_done:
                    send = _normalize_input(data)
                    if send:
                        window = _clean(_prompt_window(screen, mark))
                        secret = _is_secret_prompt(window)
                        events.append(
                            {
                                "prompt": _extract_prompt(window, send),
                                "send": {
                                    "password": "{password}",
                                    "otp": "{otp}",
                                }.get(secret or "", send),
                                "secret": bool(secret),
                                "at": round(time.time() - started_at, 3),
                            }
                        )
                        mark = len(screen)
                        snapshot()
                try:
                    os.write(master_fd, data)
                except OSError:
                    break
        if time.time() >= deadline and process.poll() is None:
            warning = f"录制达到 {max_seconds // 60} 分钟上限，已自动停止"
        elif not login_done:
            warning = "未检测到远端 Shell，草稿可能只包含登录菜单"
    except _StopRecording:
        warning = "录制终端已关闭，已保存当前草稿"
    except Exception as exc:
        error = str(exc)
    finally:
        for signum, handler in previous_handlers.items():
            try:
                signal.signal(signum, handler)
            except (OSError, ValueError):
                pass
        termios.tcsetattr(stdin_fd, termios.TCSADRAIN, previous)
        try:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=2)
        except Exception:
            try:
                process.kill()
            except Exception:
                pass
        try:
            os.close(master_fd)
        except OSError:
            pass

    snapshot("failed" if error else "completed")
    return payload
