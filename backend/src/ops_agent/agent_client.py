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
import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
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

    # ---------- 后端交互 ----------

    def enroll(self, enrollment_token: str) -> dict[str, Any]:
        payload = _request(
            "POST",
            f"{self.server}/api/agent/enroll",
            {
                "token": enrollment_token,
                "hostname": self.hostname,
                "agent_version": self.agent_version,
                "capabilities": {"platform": sys.platform, "python": sys.version.split()[0]},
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

    def heartbeat(self) -> dict[str, Any]:
        return _request(
            "POST",
            f"{self.server}/api/agent/heartbeat",
            {
                "hostname": self.hostname,
                "agent_version": self.agent_version,
                "capabilities": {"platform": sys.platform},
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

    # ---------- 主循环 ----------

    def execute(self, job: dict[str, Any]) -> dict[str, Any]:
        return run_command(
            str(job.get("command") or ""),
            timeout_seconds=int(job.get("timeout_seconds") or 15),
            max_output_chars=int(job.get("max_output_chars") or 20_000),
            allow_patterns=self.allow,
            deny_patterns=self.deny,
        )

    def run_once(self, wait_seconds: int = DEFAULT_CLAIM_WAIT_SECONDS) -> bool:
        try:
            job = self.claim(wait_seconds)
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
        while True:
            now = time.monotonic()
            if now - last_heartbeat >= max(10, heartbeat_seconds):
                try:
                    self.heartbeat()
                    last_heartbeat = now
                except AgentAuthExpired:
                    raise
                except AgentClientError as exc:
                    print(f"心跳失败：{exc}", file=sys.stderr, flush=True)
            try:
                self.run_once(claim_wait_seconds)
            except AgentAuthExpired:
                raise
            except AgentClientError as exc:
                print(f"领取/上报任务失败：{exc}", file=sys.stderr, flush=True)
                time.sleep(5)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="ops-agent-client", description="Ops Agent 常驻被控端"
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
