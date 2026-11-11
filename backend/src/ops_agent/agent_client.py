"""常驻被控端（Agent 插件）客户端。

运行在只能反向出网的被控机上：

1. 用一次性注册令牌换取 24 小时会话令牌；
2. 定期心跳；
3. 长轮询领取任务；
4. 本地执行命令（超时杀进程组、输出截断、可选的本地允许/拒绝正则）；
5. 上报结果。

示例：

    python -m ops_agent.agent_client \\
        --server http://ops.example.com:8000 \\
        --enrollment-token <一次性令牌>

会话令牌保存在 ``~/.ops-agent/agent/session.json``（0600）。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import selectors
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

TRUNCATION_MARKER = "\n...[输出已截断]"
DEFAULT_STATE_DIR = "~/.ops-agent/agent"
DEFAULT_HEARTBEAT_SECONDS = 60
DEFAULT_CLAIM_WAIT_SECONDS = 25
DEFAULT_DENY_PATTERNS = (
    r"\brm\s+[^\n]*\s/(?:\s|$|\*)",
    r"\bmkfs(\.\w+)?\b",
    r"\b(shutdown|reboot|halt|poweroff)\b",
    r":\s*\(\s*\)\s*\{.*\};?\s*:",
)


class AgentClientError(RuntimeError):
    pass


class AgentAuthExpired(AgentClientError):
    pass


class _UploadCancelled(AgentClientError):
    pass


def _truncate(value: str, limit: int) -> tuple[str, bool]:
    if len(value) <= limit:
        return value, False
    if limit <= len(TRUNCATION_MARKER):
        return value[:limit], True
    return value[: limit - len(TRUNCATION_MARKER)] + TRUNCATION_MARKER, True


def _compile_patterns(patterns: Iterable[str]) -> list[re.Pattern[str]]:
    compiled: list[re.Pattern[str]] = []
    for pattern in patterns:
        try:
            compiled.append(re.compile(pattern))
        except re.error as exc:
            raise AgentClientError(f"本地命令策略正则无效：{pattern}（{exc}）") from exc
    return compiled


def command_denied(
    command: str,
    *,
    allow_patterns: Iterable[re.Pattern[str]] = (),
    deny_patterns: Iterable[re.Pattern[str]] = (),
) -> str | None:
    """返回拒绝原因；允许执行时返回 None。拒绝优先于允许。"""
    for pattern in deny_patterns:
        if pattern.search(command):
            return f"命令命中本地拒绝规则：{pattern.pattern}"
    allow = list(allow_patterns)
    if allow and not any(pattern.search(command) for pattern in allow):
        return "命令不在本地允许规则内"
    return None


def run_command(
    command: str,
    *,
    timeout_seconds: int,
    max_output_chars: int,
    allow_patterns: Iterable[re.Pattern[str]] = (),
    deny_patterns: Iterable[re.Pattern[str]] = (),
    cwd: str | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, Any]:
    """执行一条命令并返回上报结果；不抛业务异常。"""
    reason = command_denied(
        command, allow_patterns=allow_patterns, deny_patterns=deny_patterns
    )
    if reason is not None:
        return {
            "status": "failed",
            "exit_code": None,
            "stdout": "",
            "stderr": "",
            "error": reason,
            "truncated": False,
        }
    timeout = max(1, int(timeout_seconds or 15))
    limit = max(1, int(max_output_chars or 20_000))
    try:
        process = subprocess.Popen(
            command,
            shell=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=cwd,
            start_new_session=True,
        )
    except OSError as exc:
        return {
            "status": "failed",
            "exit_code": None,
            "stdout": "",
            "stderr": "",
            "error": f"启动命令失败：{exc}",
            "truncated": False,
        }
    if cancel_event is not None:

        def watch() -> None:
            while process.poll() is None:
                if not cancel_event.wait(0.2):
                    continue
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    try:
                        process.kill()
                    except OSError:
                        pass
                return

        threading.Thread(
            target=watch, name="agent-cancel-watch", daemon=True
        ).start()
    try:
        stdout, stderr = process.communicate(timeout=timeout)
        status = "succeeded" if process.returncode == 0 else "failed"
        error = None if status == "succeeded" else f"退出码 {process.returncode}"
        exit_code = process.returncode
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            process.kill()
        stdout, stderr = process.communicate()
        status = "timeout"
        error = f"命令执行超时（超过 {timeout} 秒），已终止进程组"
        exit_code = None
    if cancel_event is not None and cancel_event.is_set():
        status = "cancelled"
        error = "命令已取消，已终止进程组"
        exit_code = None
    safe_stdout, cut_stdout = _truncate(stdout or "", limit)
    safe_stderr, cut_stderr = _truncate(stderr or "", limit)
    return {
        "status": status,
        "exit_code": exit_code,
        "stdout": safe_stdout,
        "stderr": safe_stderr,
        "error": error,
        "truncated": bool(cut_stdout or cut_stderr),
    }


class _OutputStreamer:
    """把会话输出按时间/大小节流后上报，避免每个读块一次 HTTP。"""

    def __init__(self, send: Any, *, interval: float = 0.4, size: int = 4096):
        self.send = send
        self.interval = interval
        self.size = size
        self.buffer = ""
        self.last = 0.0

    def push(self, text: str) -> None:
        if not text:
            return
        self.buffer += text
        now = time.monotonic()
        if len(self.buffer) >= self.size or now - self.last >= self.interval:
            self.flush()
            self.last = now

    def flush(self) -> None:
        if not self.buffer:
            return
        chunk, self.buffer = self.buffer, ""
        try:
            self.send(chunk)
        except Exception:  # noqa: BLE001 - 流式失败不能影响命令
            pass


class PersistentShell:
    """被控端持久 shell：cwd/env 跨命令保留，超时杀掉整个进程组。"""

    def __init__(self, shell: str = "/bin/bash") -> None:
        self.shell = shell
        self.last_used = time.monotonic()
        self.process = subprocess.Popen(
            [shell, "--noprofile", "--norc"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            bufsize=0,
            start_new_session=True,
        )

    @property
    def alive(self) -> bool:
        return self.process.poll() is None

    def exec(
        self,
        command: str,
        *,
        timeout_seconds: int,
        max_output_chars: int,
        on_output: Any = None,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        if not self.alive or self.process.stdin is None or self.process.stdout is None:
            return _session_failure("会话已退出")
        timeout = max(1, int(timeout_seconds or 15))
        limit = max(1, int(max_output_chars or 20_000))
        marker = f"__OPS_AGENT_DONE_{uuid.uuid4().hex}__".encode()
        script = (
            f"{command}\nprintf '\\n{marker.decode()}%s:%s\\n' \"$?\" \"$PWD\"\n"
        ).encode("utf-8", errors="replace")
        try:
            self.process.stdin.write(script)
            self.process.stdin.flush()
        except OSError as exc:
            return _session_failure(f"写入会话失败：{exc}")
        deadline = time.monotonic() + timeout
        output = bytearray()
        emitted = 0
        keep = len(marker) + 2

        def emit(data: bytes) -> None:
            if on_output is None or not data:
                return
            try:
                on_output(data.decode("utf-8", errors="replace"))
            except Exception:  # noqa: BLE001 - 输出回调失败不影响命令
                pass
        selector = selectors.DefaultSelector()
        selector.register(self.process.stdout, selectors.EVENT_READ)
        try:
            while True:
                if cancel_event is not None and cancel_event.is_set():
                    self.close()
                    return {
                        **_session_failure("命令已取消，会话已重置"),
                        "status": "cancelled",
                    }
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self.close()
                    return {
                        **_session_failure(
                            f"命令执行超时（超过 {timeout} 秒），会话已重置"
                        ),
                        "status": "timeout",
                    }
                if self.process.poll() is not None:
                    break
                if not selector.select(min(remaining, 0.2)):
                    continue
                chunk = os.read(self.process.stdout.fileno(), 65536)
                if not chunk:
                    break
                output.extend(chunk)
                index = output.find(marker)
                if index >= 0:
                    if index > emitted:
                        emit(bytes(output[emitted:index]))
                        emitted = index
                    tail = output[index + len(marker) :]
                    end = tail.find(b"\n")
                    if end < 0:
                        continue
                    meta = tail[:end].decode("utf-8", errors="replace")
                    exit_text, _, cwd = meta.partition(":")
                    text = output[:index].decode("utf-8", errors="replace")
                    if text.endswith("\n"):
                        text = text[:-1]
                    try:
                        exit_code = int(exit_text)
                    except ValueError:
                        exit_code = None
                    safe, cut = _truncate(text, limit)
                    self.last_used = time.monotonic()
                    return {
                        "status": "succeeded" if exit_code == 0 else "failed",
                        "exit_code": exit_code,
                        "stdout": safe,
                        "stderr": "",
                        "error": (
                            None
                            if exit_code == 0
                            else f"退出码 {exit_code}"
                        ),
                        "truncated": cut,
                        "cwd": cwd,
                    }
                safe_end = max(0, len(output) - keep)
                if safe_end > emitted:
                    emit(bytes(output[emitted:safe_end]))
                    emitted = safe_end
        finally:
            selector.close()
        text = output.decode("utf-8", errors="replace")
        safe, cut = _truncate(text, limit)
        return {
            "status": "failed",
            "exit_code": None,
            "stdout": safe,
            "stderr": "",
            "error": "会话在命令完成前退出",
            "truncated": cut,
        }

    def close(self) -> None:
        if self.process.poll() is None:
            try:
                os.killpg(self.process.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                try:
                    self.process.kill()
                except OSError:
                    pass
            try:
                self.process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass


def _session_failure(message: str) -> dict[str, Any]:
    return {
        "status": "failed",
        "exit_code": None,
        "stdout": "",
        "stderr": "",
        "error": message,
        "truncated": False,
    }


# ---------- HTTP ----------


def _request(
    method: str,
    url: str,
    payload: dict[str, Any] | None = None,
    *,
    token: str | None = None,
    timeout: float = 30.0,
) -> dict[str, Any]:
    data = None
    headers = {"Accept": "application/json"}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        if exc.code in (401, 403):
            raise AgentAuthExpired(f"HTTP {exc.code}：{detail}") from exc
        raise AgentClientError(f"HTTP {exc.code}：{detail}") from exc
    except urllib.error.URLError as exc:
        raise AgentClientError(f"无法连接后端：{exc.reason}") from exc
    try:
        parsed = json.loads(raw) if raw else {}
    except json.JSONDecodeError as exc:
        raise AgentClientError("后端返回的不是 JSON") from exc
    if not isinstance(parsed, dict):
        raise AgentClientError("后端返回结构不合法")
    return parsed


def _write_state(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".session-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def _read_state(path: Path) -> dict[str, Any]:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise AgentClientError(f"读取会话文件失败：{exc}") from exc
    if not isinstance(payload, dict) or not payload.get("session_token"):
        raise AgentClientError("会话文件缺少 session_token")
    return payload


class AgentClient:
    def __init__(
        self,
        *,
        server: str,
        session_token: str,
        endpoint_id: str | None = None,
        state_dir: str | Path = DEFAULT_STATE_DIR,
        allow_patterns: Iterable[str] = (),
        deny_patterns: Iterable[str] = DEFAULT_DENY_PATTERNS,
        enrollment_token: str | None = None,
        hostname: str | None = None,
        agent_version: str = "0.1.0",
    ) -> None:
        self.server = server.rstrip("/")
        self.session_token = session_token
        self.endpoint_id = endpoint_id
        self.state_path = Path(state_dir).expanduser() / "session.json"
        self.allow = _compile_patterns(allow_patterns)
        self.deny = _compile_patterns(deny_patterns)
        self.enrollment_token = enrollment_token
        self.hostname = hostname or socket.gethostname()
        self.agent_version = agent_version
        self.sessions: dict[str, PersistentShell] = {}
        self.session_idle_seconds = 30 * 60

    # ---------- 状态 ----------

    @classmethod
    def from_state(
        cls, state_dir: str | Path = DEFAULT_STATE_DIR, **kwargs: Any
    ) -> "AgentClient":
        path = Path(state_dir).expanduser() / "session.json"
        state = _read_state(path)
        fallback_server = str(kwargs.pop("server", ""))
        return cls(
            server=str(state.get("server") or fallback_server),
            session_token=str(state["session_token"]),
            endpoint_id=state.get("endpoint_id"),
            state_dir=state_dir,
            **kwargs,
        )

    def save_state(self) -> None:
        _write_state(
            self.state_path,
            {
                "server": self.server,
                "session_token": self.session_token,
                "endpoint_id": self.endpoint_id,
                "saved_at": int(time.time()),
            },
        )

    def _capabilities(self) -> dict[str, Any]:
        return {
            "platform": sys.platform,
            "python": sys.version.split()[0],
            "shell_session": True,
            "shell": "/bin/bash",
            "file_upload": True,
        }

    # ---------- 后端交互 ----------

    def enroll(self, enrollment_token: str) -> dict[str, Any]:
        payload = _request(
            "POST",
            f"{self.server}/api/agent/enroll",
            {
                "token": enrollment_token,
                "hostname": self.hostname,
                "agent_version": self.agent_version,
                "capabilities": self._capabilities(),
            },
        )
        endpoint = payload.get("endpoint") or {}
        self.session_token = str(payload.get("session_token") or "")
        if not self.session_token:
            raise AgentClientError("注册响应缺少 session_token")
        self.endpoint_id = endpoint.get("id")
        self.enrollment_token = None
        self.save_state()
        return payload

    def refresh(self) -> dict[str, Any]:
        payload = _request(
            "POST",
            f"{self.server}/api/agent/refresh",
            {},
            token=self.session_token,
        )
        token = str(payload.get("session_token") or "")
        if not token:
            raise AgentClientError("刷新响应缺少 session_token")
        self.session_token = token
        self.save_state()
        return payload

    def _token_expiring(self, payload: dict[str, Any]) -> bool:
        endpoint = payload.get("endpoint") or {}
        raw = endpoint.get("token_expires_at") if isinstance(endpoint, dict) else None
        if not raw:
            return False
        try:
            expires = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        except ValueError:
            return False
        if expires.tzinfo is None:
            expires = expires.replace(tzinfo=timezone.utc)
        return (expires - datetime.now(timezone.utc)).total_seconds() < 3600

    def heartbeat(self) -> dict[str, Any]:
        return _request(
            "POST",
            f"{self.server}/api/agent/heartbeat",
            {
                "hostname": self.hostname,
                "agent_version": self.agent_version,
                "capabilities": self._capabilities(),
            },
            token=self.session_token,
        )

    def claim(self, wait_seconds: int = DEFAULT_CLAIM_WAIT_SECONDS) -> dict[str, Any] | None:
        payload = _request(
            "POST",
            f"{self.server}/api/agent/jobs/claim",
            {"wait_seconds": max(0, min(int(wait_seconds), 25))},
            token=self.session_token,
            timeout=max(30.0, wait_seconds + 10.0),
        )
        job = payload.get("job")
        return job if isinstance(job, dict) else None

    def report(self, job_id: str, result: dict[str, Any]) -> dict[str, Any]:
        return _request(
            "POST",
            f"{self.server}/api/agent/jobs/{job_id}/result",
            result,
            token=self.session_token,
        )

    def report_output(self, job_id: str, chunk: str) -> None:
        if not chunk:
            return
        _request(
            "POST",
            f"{self.server}/api/agent/jobs/{job_id}/output",
            {"chunk": chunk},
            token=self.session_token,
            timeout=5,
        )

    def upload_manifest(self, job_id: str) -> dict[str, Any]:
        payload = _request(
            "GET",
            f"{self.server}/api/agent/jobs/{job_id}/upload",
            token=self.session_token,
            timeout=10,
        )
        upload = payload.get("upload")
        return upload if isinstance(upload, dict) else {}

    def report_upload_progress(self, job_id: str, uploaded: int) -> None:
        try:
            _request(
                "POST",
                f"{self.server}/api/agent/jobs/{job_id}/progress",
                {"uploaded": max(0, int(uploaded))},
                token=self.session_token,
                timeout=5,
            )
        except Exception:  # noqa: BLE001 - 进度上报失败不影响上传
            pass

    def _download_upload(self, job_id: str, offset: int, sink: Any) -> None:
        url = (
            f"{self.server}/api/agent/jobs/{job_id}/data"
            f"?offset={max(0, int(offset))}"
        )
        request = urllib.request.Request(
            url,
            headers={
                "Accept": "application/octet-stream",
                "Authorization": f"Bearer {self.session_token}",
            },
            method="GET",
        )
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                while True:
                    chunk = response.read(256 * 1024)
                    if not chunk:
                        return
                    sink(chunk)
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")
            if exc.code in (401, 403):
                raise AgentAuthExpired(f"HTTP {exc.code}：{detail}") from exc
            raise AgentClientError(f"HTTP {exc.code}：{detail}") from exc
        except urllib.error.URLError as exc:
            raise AgentClientError(f"下载上传数据失败：{exc.reason}") from exc

    def _execute_upload(self, job: dict[str, Any]) -> dict[str, Any]:
        job_id = str(job.get("id") or "")
        if not job_id:
            return _session_failure("上传任务缺少 id")
        try:
            manifest = self.upload_manifest(job_id)
        except AgentClientError as exc:
            return _session_failure(f"读取上传清单失败：{exc}")
        remote_path = str(manifest.get("remote_path") or "")
        temp_path = str(manifest.get("temp_path") or "")
        total = int(manifest.get("total_bytes") or 0)
        expected = str(manifest.get("sha256") or "").lower()
        resume = bool(manifest.get("resume"))
        mode = int(manifest.get("mode") or 0o644)
        if (
            not remote_path.startswith("/")
            or not temp_path.startswith(remote_path + ".upload-")
            or temp_path == remote_path
        ):
            return _session_failure("上传目标路径不合法")
        if total < 0:
            return _session_failure("上传大小不合法")

        offset = 0
        if resume:
            try:
                size = os.path.getsize(temp_path)
                offset = size if 0 <= size <= total else 0
            except OSError:
                offset = 0
        written = offset
        last_progress = offset
        digest = hashlib.sha256()
        stop_watch, cancelled = self._watch_job(job_id)
        try:
            if offset:
                self.report_upload_progress(job_id, offset)
            if offset:
                with open(temp_path, "rb") as existing:
                    while True:
                        chunk = existing.read(256 * 1024)
                        if not chunk:
                            break
                        digest.update(chunk)
                handle = open(temp_path, "ab")
            else:
                handle = open(temp_path, "wb")

            def sink(chunk: bytes) -> None:
                nonlocal written, last_progress
                if cancelled.is_set():
                    raise _UploadCancelled("上传已取消")
                handle.write(chunk)
                written += len(chunk)
                digest.update(chunk)
                if written - last_progress >= 4 * 1024 * 1024:
                    last_progress = written
                    self.report_upload_progress(job_id, written)

            with handle:
                self._download_upload(job_id, offset, sink)
                handle.flush()
            if cancelled.is_set():
                raise _UploadCancelled("上传已取消")
            actual_size = os.path.getsize(temp_path)
            if actual_size != total:
                try:
                    os.remove(temp_path)
                except OSError:
                    pass
                raise AgentClientError(
                    f"上传后大小不一致：期望 {total}，实际 {actual_size}"
                )
            if expected and digest.hexdigest() != expected:
                try:
                    os.remove(temp_path)
                except OSError:
                    pass
                raise AgentClientError("上传后 sha256 校验失败")
            os.chmod(temp_path, mode & 0o777)
            os.replace(temp_path, remote_path)
            self.report_upload_progress(job_id, total)
            return {
                "status": "succeeded",
                "exit_code": 0,
                "stdout": f"uploaded {total} bytes",
                "stderr": "",
                "error": None,
                "truncated": False,
            }
        except _UploadCancelled as exc:
            return {
                **_session_failure(str(exc)),
                "status": "cancelled",
            }
        except Exception as exc:  # noqa: BLE001 - 上传失败统一上报
            return _session_failure(f"文件上传失败：{exc}")
        finally:
            stop_watch.set()

    def job_status(self, job_id: str) -> dict[str, Any]:
        payload = _request(
            "GET",
            f"{self.server}/api/agent/jobs/{job_id}",
            token=self.session_token,
            timeout=5,
        )
        job = payload.get("job")
        return job if isinstance(job, dict) else {}

    def _watch_job(
        self, job_id: str, *, interval: float = 0.5
    ) -> tuple[threading.Event, threading.Event]:
        """执行期间轮询任务状态，服务端取消时置位。"""
        stop = threading.Event()
        cancelled = threading.Event()
        if not job_id or not self.server:
            return stop, cancelled

        def watch() -> None:
            while not stop.is_set():
                try:
                    status = str(self.job_status(job_id).get("status") or "")
                except AgentAuthExpired:
                    return
                except Exception:  # noqa: BLE001 - 查询失败继续执行，不能误杀命令
                    status = ""
                if status == "cancelled":
                    cancelled.set()
                    return
                if stop.wait(interval):
                    return

        threading.Thread(
            target=watch, name="agent-cancel-watch", daemon=True
        ).start()
        return stop, cancelled

    # ---------- 主循环 ----------

    def execute(self, job: dict[str, Any]) -> dict[str, Any]:
        kind = str(job.get("kind") or "command")
        session_key = str(job.get("session_key") or "")
        if kind == "session_open":
            if not session_key:
                return _session_failure("缺少 session_key")
            old = self.sessions.pop(session_key, None)
            if old is not None:
                old.close()
            try:
                shell = PersistentShell()
            except OSError as exc:
                return _session_failure(f"无法启动持久 shell：{exc}")
            if not shell.alive:
                return _session_failure("无法启动持久 shell")
            self.sessions[session_key] = shell
            return {
                "status": "succeeded",
                "exit_code": 0,
                "stdout": "session opened",
                "stderr": "",
                "error": None,
                "truncated": False,
            }
        if kind == "session_exec":
            shell = self.sessions.get(session_key)
            if shell is None or not shell.alive:
                self.sessions.pop(session_key, None)
                return _session_failure("会话不存在或已关闭")
            command = str(job.get("command") or "")
            reason = command_denied(
                command,
                allow_patterns=self.allow,
                deny_patterns=self.deny,
            )
            if reason is not None:
                return _session_failure(reason)
            job_id = str(job.get("id") or "")
            streamer = _OutputStreamer(
                lambda chunk: self.report_output(job_id, chunk)
            )
            stop_watch, cancelled = self._watch_job(job_id)
            try:
                result = shell.exec(
                    command,
                    timeout_seconds=int(job.get("timeout_seconds") or 15),
                    max_output_chars=int(job.get("max_output_chars") or 20_000),
                    on_output=streamer.push,
                    cancel_event=cancelled,
                )
            finally:
                stop_watch.set()
                streamer.flush()
            if cancelled.is_set():
                self.sessions.pop(session_key, None)
            return result
        if kind == "file_upload":
            return self._execute_upload(job)
        if kind == "session_close":
            shell = self.sessions.pop(session_key, None)
            if shell is not None:
                shell.close()
            return {
                "status": "succeeded",
                "exit_code": 0,
                "stdout": "session closed",
                "stderr": "",
                "error": None,
                "truncated": False,
            }
        job_id = str(job.get("id") or "")
        stop_watch, cancelled = self._watch_job(job_id)
        try:
            return run_command(
                str(job.get("command") or ""),
                timeout_seconds=int(job.get("timeout_seconds") or 15),
                max_output_chars=int(job.get("max_output_chars") or 20_000),
                allow_patterns=self.allow,
                deny_patterns=self.deny,
                cancel_event=cancelled,
            )
        finally:
            stop_watch.set()

    def _reap_sessions(self) -> None:
        now = time.monotonic()
        for key, shell in list(self.sessions.items()):
            if now - shell.last_used > self.session_idle_seconds or not shell.alive:
                shell.close()
                self.sessions.pop(key, None)

    def close_sessions(self) -> None:
        for shell in self.sessions.values():
            shell.close()
        self.sessions.clear()

    def run_once(self, wait_seconds: int = DEFAULT_CLAIM_WAIT_SECONDS) -> bool:
        try:
            job = self.claim(wait_seconds)
        except AgentAuthExpired:
            try:
                self.refresh()
            except AgentAuthExpired:
                if not self.enrollment_token:
                    raise
                self.enroll(self.enrollment_token)
            job = self.claim(0)
        if job is None:
            return False
        result = self.execute(job)
        self.report(str(job["id"]), result)
        return True

    def run_forever(
        self,
        *,
        heartbeat_seconds: int = DEFAULT_HEARTBEAT_SECONDS,
        claim_wait_seconds: int = DEFAULT_CLAIM_WAIT_SECONDS,
    ) -> None:
        last_heartbeat = 0.0
        try:
            while True:
                self._reap_sessions()
                now = time.monotonic()
                if now - last_heartbeat >= max(10, heartbeat_seconds):
                    try:
                        payload = self.heartbeat()
                        if self._token_expiring(payload):
                            self.refresh()
                        last_heartbeat = now
                    except AgentAuthExpired:
                        self.refresh()
                    except AgentClientError as exc:
                        print(f"心跳失败：{exc}", file=sys.stderr, flush=True)
                try:
                    self.run_once(claim_wait_seconds)
                except AgentAuthExpired:
                    raise
                except AgentClientError as exc:
                    print(f"领取/上报任务失败：{exc}", file=sys.stderr, flush=True)
                    time.sleep(5)
        finally:
            self.close_sessions()

def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="ops-agent-client", description="YOUJI常驻被控端"
    )
    parser.add_argument("--server", default="", help="后端地址，例如 http://127.0.0.1:8000")
    parser.add_argument(
        "--enrollment-token", default=None, help="一次性注册令牌（首次注册或轮换后使用）"
    )
    parser.add_argument(
        "--state-dir", default=DEFAULT_STATE_DIR, help="会话文件目录（默认 ~/.ops-agent/agent）"
    )
    parser.add_argument("--allow", action="append", default=[], help="本地允许正则，可重复")
    parser.add_argument(
        "--deny", action="append", default=None, help="本地拒绝正则，可重复；覆盖默认拒绝规则"
    )
    parser.add_argument("--once", action="store_true", help="只领取并执行一个任务后退出")
    parser.add_argument(
        "--heartbeat-seconds", type=int, default=DEFAULT_HEARTBEAT_SECONDS
    )
    parser.add_argument("--claim-wait-seconds", type=int, default=DEFAULT_CLAIM_WAIT_SECONDS)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    deny = DEFAULT_DENY_PATTERNS if args.deny is None else tuple(args.deny)
    state_path = Path(args.state_dir).expanduser() / "session.json"
    try:
        if args.enrollment_token:
            server = args.server or os.environ.get("OPS_AGENT_SERVER", "")
            if not server:
                print("首次注册需要 --server", file=sys.stderr)
                return 2
            client = AgentClient(
                server=server,
                session_token="",
                state_dir=args.state_dir,
                allow_patterns=args.allow,
                deny_patterns=deny,
            )
            client.enroll(args.enrollment_token)
        elif state_path.exists():
            client = AgentClient.from_state(
                args.state_dir,
                allow_patterns=args.allow,
                deny_patterns=deny,
                server=args.server,
            )
        else:
            print(
                "没有会话文件，请提供 --enrollment-token 完成首次注册",
                file=sys.stderr,
            )
            return 2
        if args.once:
            executed = client.run_once(0)
            print("已执行 1 个任务" if executed else "没有待执行任务", flush=True)
            return 0
        print(
            f"Agent 已启动：{client.server}（端点 {client.endpoint_id or '未知'}）",
            flush=True,
        )
        client.run_forever(
            heartbeat_seconds=args.heartbeat_seconds,
            claim_wait_seconds=args.claim_wait_seconds,
        )
    except KeyboardInterrupt:
        return 0
    except AgentClientError as exc:
        print(f"Agent 客户端错误：{exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())


__all__ = [
    "AgentAuthExpired",
    "AgentClient",
    "AgentClientError",
    "DEFAULT_DENY_PATTERNS",
    "command_denied",
    "main",
    "run_command",
]
