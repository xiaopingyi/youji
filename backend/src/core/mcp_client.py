"""最小 MCP stdio 客户端：initialize / tools.list / tools.call。"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import subprocess
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping

from core.secret_store import SecretBox
from core.tools.types import Tool

logger = logging.getLogger(__name__)

MCP_PROTOCOL_VERSION = "2024-11-05"
MAX_OUTPUT_CHARS = 200_000
# 启动失败的 Server 在配置未变时最多每分钟重试一次，避免每个运行都等待超时。
FAILED_RETRY_SECONDS = 60

# MCP Server 以独立进程运行，默认不应继承 Worker 的模型、数据库或 SSH 凭证。
# 只放行运行所需的基础环境；需要更多变量时由管理员在 MCP 配置的 env 中显式注入。
_MCP_ENV_ALLOWLIST = (
    "PATH",
    "HOME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "LC_MESSAGES",
    "TZ",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "NPM_CONFIG_CACHE",
    "npm_config_cache",
    "PIP_CACHE_DIR",
    "UV_CACHE_DIR",
    "PYTHONUTF8",
    "PYTHONIOENCODING",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "NODE_EXTRA_CA_CERTS",
)


# Finder 启动的桌面应用只继承 /usr/bin:/bin 这类最小 PATH，npx/uvx/docker 会找不到。
_EXTRA_BIN_DIRS = (
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "~/.local/bin",
    "~/.cargo/bin",
    "~/.volta/bin",
    "~/.bun/bin",
)


def mcp_search_path(path: str | None, home: str | None = None) -> str:
    """在原 PATH 之后补上本机存在的常见工具目录。"""
    parts = [item for item in (path or "").split(os.pathsep) if item]
    for raw in _EXTRA_BIN_DIRS:
        if raw.startswith("~"):
            if not home:
                continue
            raw = home + raw[1:]
        if raw not in parts and os.path.isdir(raw):
            parts.append(raw)
    return os.pathsep.join(parts)


def mcp_environment(
    explicit: dict[str, str] | None = None,
    *,
    base: dict[str, str] | None = None,
) -> dict[str, str]:
    """构造 MCP 子进程的最小环境，显式配置的变量优先。"""
    source = os.environ if base is None else base
    environment = {key: source[key] for key in _MCP_ENV_ALLOWLIST if key in source}
    environment["PATH"] = mcp_search_path(
        environment.get("PATH"), environment.get("HOME")
    )
    environment.update(
        {str(key): str(value) for key, value in (explicit or {}).items()}
    )
    return environment


def _stable_digest(payload: Any) -> str:
    encoded = json.dumps(
        payload,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def mcp_server_digest(
    record: Any,
    server_info: Mapping[str, Any] | None = None,
    *,
    env_digest: str = "",
) -> str:
    """MCP Server 配置摘要；env 只哈希密文引用，不落明文。"""
    info = server_info or {}
    env_ciphertext = str(getattr(record, "env_ciphertext", "") or "")
    if not env_digest and env_ciphertext:
        env_digest = hashlib.sha256(env_ciphertext.encode("utf-8")).hexdigest()
    return _stable_digest(
        {
            "id": str(getattr(record, "id", "") or ""),
            "name": str(getattr(record, "name", "") or ""),
            "command": str(getattr(record, "command", "") or ""),
            "args": [str(item) for item in (getattr(record, "args", None) or [])],
            "env_sha256": env_digest,
            "approval_mode": str(
                getattr(record, "approval_mode", "auto") or "auto"
            ),
            "allowed_tools": sorted(
                str(item) for item in (getattr(record, "allowed_tools", None) or [])
            ),
            "trust_readonly_annotations": bool(
                getattr(record, "trust_readonly_annotations", False)
            ),
            "timeout_seconds": int(getattr(record, "timeout_seconds", 30) or 30),
            "server_name": str(info.get("name") or ""),
            "server_version": str(info.get("version") or ""),
        }
    )


def mcp_tool_digest(server_digest: str, info: McpToolInfo) -> str:
    """工具摘要：Server 配置、名称、描述、Schema 或注解变化都会失效。"""
    return _stable_digest(
        {
            "server": server_digest,
            "name": info.name,
            "description": info.description,
            "input_schema": info.input_schema,
            "annotations": info.annotations,
        }
    )


def mcp_tool_policy(
    record: Any, info: McpToolInfo
) -> tuple[bool, bool, bool]:
    """返回 (read_only, destructive, requires_approval)。

    MCP annotations 由 Server 自报，只有管理员显式把工具加入 allowed_tools
    并开启 trust_readonly_annotations 时，才视为已审核只读。
    """
    allowed = {str(item) for item in (getattr(record, "allowed_tools", None) or [])}
    declared_read_only = bool(
        info.annotations.get("readOnlyHint")
    ) and not bool(info.annotations.get("destructiveHint"))
    trusted_read_only = (
        declared_read_only
        and info.name in allowed
        and bool(getattr(record, "trust_readonly_annotations", False))
        and getattr(record, "approval_mode", "auto") != "always"
    )
    destructive = bool(info.annotations.get("destructiveHint")) or not trusted_read_only
    requires_approval = (
        getattr(record, "approval_mode", "auto") == "always" or not trusted_read_only
    )
    return trusted_read_only, destructive, requires_approval


class McpError(RuntimeError):
    pass


@dataclass(frozen=True)
class McpToolInfo:
    name: str
    description: str
    input_schema: dict[str, Any] = field(default_factory=dict)
    annotations: dict[str, Any] = field(default_factory=dict)


class McpStdioClient:
    def __init__(
        self,
        command: str,
        args: list[str],
        *,
        env: dict[str, str] | None = None,
        timeout_seconds: int = 30,
    ) -> None:
        self.command = command
        self.args = args
        self.env = env or {}
        self.timeout_seconds = timeout_seconds
        self.server_info: dict[str, Any] = {}
        self._process: subprocess.Popen[str] | None = None
        self._condition = threading.Condition()
        self._pending: dict[int, dict[str, Any]] = {}
        self._next_id = 0
        self._write_lock = threading.Lock()
        self._closed = False
        self._stderr_tail: list[str] = []

    def start(self) -> None:
        environment = mcp_environment(self.env)
        try:
            self._process = subprocess.Popen(
                [self.command, *self.args],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,
                env=environment,
            )
        except OSError as exc:
            raise McpError(f"无法启动 MCP Server：{exc}") from exc
        threading.Thread(target=self._read_stdout, name="mcp-stdout", daemon=True).start()
        threading.Thread(target=self._read_stderr, name="mcp-stderr", daemon=True).start()
        result = self.request(
            "initialize",
            {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "ops-agent", "version": "0.1.0"},
            },
            # 初始化超时封顶 10s：MCP Server 起不来就跳过，不拖住整次运行
            timeout=min(max(self.timeout_seconds, 3), 10),
        )
        if isinstance(result, dict) and isinstance(result.get("serverInfo"), dict):
            self.server_info = dict(result["serverInfo"])
        self.notify("notifications/initialized", {})

    @property
    def alive(self) -> bool:
        return (
            self._process is not None
            and not self._closed
            and self._process.poll() is None
        )

    def request(
        self, method: str, params: dict[str, Any] | None = None, *, timeout: int | None = None
    ) -> Any:
        process = self._process
        if process is None or process.poll() is not None:
            raise McpError(self._failure_detail("MCP Server 未运行"))
        with self._condition:
            self._next_id += 1
            request_id = self._next_id
        self._write({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}})
        deadline = time.monotonic() + (timeout or self.timeout_seconds)
        with self._condition:
            while request_id not in self._pending:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self._pending.pop(request_id, None)
                    raise McpError(f"MCP 调用超时：{method}")
                if self._closed or process.poll() is not None:
                    raise McpError(self._failure_detail(f"MCP Server 已退出，{method} 失败"))
                self._condition.wait(min(remaining, 0.5))
            response = self._pending.pop(request_id)
        if "error" in response:
            error = response["error"]
            message = error.get("message") if isinstance(error, dict) else str(error)
            raise McpError(f"MCP 调用失败：{method}：{message}")
        return response.get("result")

    def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        self._write({"jsonrpc": "2.0", "method": method, "params": params or {}})

    def _write(self, message: dict[str, Any]) -> None:
        process = self._process
        if process is None or process.stdin is None or process.poll() is not None:
            raise McpError(self._failure_detail("MCP Server 未运行"))
        with self._write_lock:
            try:
                process.stdin.write(json.dumps(message, ensure_ascii=False) + "\n")
                process.stdin.flush()
            except OSError as exc:
                raise McpError(self._failure_detail(f"MCP 写入失败：{exc}")) from exc

    def _read_stdout(self) -> None:
        process = self._process
        if process is None or process.stdout is None:
            return
        for line in process.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                logger.debug("忽略 MCP 非 JSON 输出：%s", line[:200])
                continue
            if not isinstance(message, dict):
                continue
            if "id" in message:
                with self._condition:
                    self._pending[int(message["id"])] = message
                    self._condition.notify_all()
            else:
                logger.debug("MCP 通知：%s", message.get("method"))
        with self._condition:
            self._closed = True
            self._condition.notify_all()

    def _read_stderr(self) -> None:
        process = self._process
        if process is None or process.stderr is None:
            return
        for line in process.stderr:
            text = line.rstrip()
            if not text:
                continue
            self._stderr_tail = (self._stderr_tail + [text])[-20:]
            logger.debug("[mcp stderr] %s", text[:500])

    def _failure_detail(self, prefix: str) -> str:
        tail = "\n".join(self._stderr_tail[-5:])
        return f"{prefix}\n{tail}" if tail else prefix

    def list_tools(self) -> list[McpToolInfo]:
        tools: list[McpToolInfo] = []
        cursor: str | None = None
        for _ in range(20):
            params: dict[str, Any] = {}
            if cursor:
                params["cursor"] = cursor
            result = self.request("tools/list", params)
            entries = result.get("tools") if isinstance(result, dict) else []
            for entry in entries or []:
                if not isinstance(entry, dict):
                    continue
                name = str(entry.get("name") or "").strip()
                if not name:
                    continue
                schema = entry.get("inputSchema") or entry.get("input_schema") or {}
                annotations = entry.get("annotations") or {}
                tools.append(
                    McpToolInfo(
                        name=name,
                        description=str(entry.get("description") or ""),
                        input_schema=schema if isinstance(schema, dict) else {},
                        annotations=annotations if isinstance(annotations, dict) else {},
                    )
                )
            cursor = result.get("nextCursor") if isinstance(result, dict) else None
            if not cursor:
                break
        return tools

    def call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        result = self.request(
            "tools/call",
            {"name": name, "arguments": arguments},
            timeout=self.timeout_seconds,
        )
        return result if isinstance(result, dict) else {"content": [], "isError": False}

    def close(self) -> None:
        process = self._process
        self._process = None
        with self._condition:
            self._closed = True
            self._condition.notify_all()
        if process is None:
            return
        try:
            if process.stdin:
                process.stdin.close()
        except OSError:
            pass
        try:
            process.terminate()
            process.wait(timeout=2)
        except Exception:
            try:
                process.kill()
            except Exception:
                pass


def format_tool_result(result: dict[str, Any]) -> str:
    parts: list[str] = []
    for item in result.get("content") or []:
        if not isinstance(item, dict):
            parts.append(str(item))
            continue
        kind = item.get("type")
        if kind == "text":
            parts.append(str(item.get("text") or ""))
        elif kind == "resource":
            resource = item.get("resource") or {}
            text = resource.get("text") if isinstance(resource, dict) else None
            parts.append(str(text or json.dumps(resource, ensure_ascii=False)))
        elif kind == "image":
            parts.append("[图片结果]")
        elif kind == "audio":
            parts.append("[音频结果]")
        else:
            parts.append(json.dumps(item, ensure_ascii=False))
    text = "\n".join(part for part in parts if part).strip() or "(无输出)"
    return text[:MAX_OUTPUT_CHARS]


def _safe_tool_name(server_name: str, tool_name: str, used: set[str]) -> str:
    raw = f"mcp__{server_name}__{tool_name}"
    sanitized = re.sub(r"[^A-Za-z0-9_-]", "_", raw)
    if len(sanitized) > 64:
        digest = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:8]
        sanitized = f"{sanitized[:55]}_{digest}"
    candidate = sanitized
    if candidate in used:
        digest = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:6]
        candidate = f"{sanitized[:56]}_{digest}"
    return candidate


class McpManager:
    """管理 stdio MCP Server 的进程、会话和工具表。

    支持按配置摘要增量重载：未变化的 Server 复用进程，新增/修改的重启，
    删除或停用的关闭。重载只应在两次运行之间调用。
    """

    def __init__(
        self,
        records: list[Any],
        secret_box: SecretBox | None = None,
        repo: Any = None,
    ) -> None:
        self.repo = repo
        self.secret_box = secret_box or SecretBox()
        self.tools: dict[str, Tool] = {}
        self.errors: dict[str, str] = {}
        self.tool_names: dict[str, list[str]] = {}
        self._states: dict[str, dict[str, Any]] = {}
        self._failed: dict[str, tuple[str, float]] = {}
        self._records: list[Any] = list(records)

    def _secret_env(self, record: Any) -> dict[str, str]:
        if self.repo is None:
            return {}
        prefix = f"secret://mcp/{record.id}/"
        stored = self.repo.list_secrets(prefix)
        env: dict[str, str] = {}
        for ref, ciphertext in stored.items():
            key = ref[len(prefix) :]
            if not key or key == "env":
                continue
            try:
                env[key] = self.secret_box.decrypt(ciphertext) or ""
            except Exception:  # noqa: BLE001 - 单个变量损坏不影响其他变量
                continue
        if not env and stored.get(f"{prefix}env"):
            try:
                payload = json.loads(
                    self.secret_box.decrypt(stored[f"{prefix}env"]) or "{}"
                )
            except Exception:  # noqa: BLE001 - 旧密文不可用时按无环境变量处理
                payload = {}
            if isinstance(payload, dict):
                env = {
                    str(key): str(value) for key, value in payload.items()
                }
        return env

    def _env_digest(self, record: Any) -> str:
        if self.repo is None:
            return ""
        return _stable_digest(
            self.repo.list_secrets(f"secret://mcp/{record.id}/")
        )

    def _record_digest(
        self, record: Any, info: Mapping[str, Any] | None = None
    ) -> str:
        return mcp_server_digest(
            record, info, env_digest=self._env_digest(record)
        )

    def start(self) -> None:
        self._sync(self._records)
        for server_id, error in self.errors.items():
            logger.warning("MCP Server %s 启动失败：%s", server_id, error)

    def reload(self, records: list[Any]) -> list[str]:
        """按最新配置增量重载，返回变更说明；无变化时返回空列表。"""
        return self._sync(records)

    def _sync(self, records: list[Any]) -> list[str]:
        desired: dict[str, Any] = {}
        for record in records:
            if getattr(record, "enabled", True):
                desired[str(record.id)] = record

        changes: list[str] = []
        restarted: dict[str, str] = {}
        for server_id in list(self._states):
            record = desired.get(server_id)
            state = self._states[server_id]
            if record is None:
                self._stop(server_id)
                changes.append(f"已卸载 {state['name']}")
            elif self._record_digest(record) != state["config_digest"]:
                self._stop(server_id)
                restarted[server_id] = f"配置变更，重启 {state['name']}"
            elif not state["client"].alive:
                self._stop(server_id)
                restarted[server_id] = f"进程已退出，重启 {state['name']}"

        for server_id in list(self._failed):
            if server_id not in desired:
                self._failed.pop(server_id, None)
                self.errors.pop(server_id, None)

        self._states = {
            server_id: self._states[server_id]
            for server_id in desired
            if server_id in self._states
        }
        self._records = list(desired.values())
        for server_id, record in desired.items():
            if server_id in self._states:
                continue
            digest = self._record_digest(record)
            failed = self._failed.get(server_id)
            if failed and failed[0] == digest and (
                time.monotonic() - failed[1] < FAILED_RETRY_SECONDS
            ):
                continue
            if self._start(record, digest):
                changes.append(
                    restarted.get(server_id)
                    or f"已加载 {getattr(record, 'name', record.id)}"
                )
        self._rebuild_tools()
        return changes

    def _start(self, record: Any, config_digest: str) -> bool:
        server_id = str(record.id)
        name = str(getattr(record, "name", server_id))
        client: McpStdioClient | None = None
        try:
            env = self._secret_env(record)
            client = McpStdioClient(
                str(record.command),
                [str(item) for item in (record.args or [])],
                env=env,
                timeout_seconds=min(int(record.timeout_seconds or 10), 10),
            )
            client.start()
            self._states[server_id] = {
                "name": name,
                "record": record,
                "config_digest": config_digest,
                "server_digest": self._record_digest(record, client.server_info),
                "client": client,
                "infos": client.list_tools(),
            }
            self._failed.pop(server_id, None)
            self.errors.pop(server_id, None)
            return True
        except Exception as exc:
            if client is not None:
                client.close()
            logger.exception("MCP Server %s 启动失败", name)
            self._failed[server_id] = (config_digest, time.monotonic())
            self.errors[server_id] = str(exc)[:500]
            return False

    def _stop(self, server_id: str) -> None:
        state = self._states.pop(server_id, None)
        if state is not None:
            state["client"].close()

    def _rebuild_tools(self) -> None:
        used_names: set[str] = set()
        tools: dict[str, Tool] = {}
        tool_names: dict[str, list[str]] = {}
        for server_id, state in self._states.items():
            record = state["record"]
            allowed = {str(item) for item in (record.allowed_tools or [])}
            internal_names: list[str] = []
            for info in state["infos"]:
                if allowed and info.name not in allowed:
                    continue
                internal = _safe_tool_name(str(record.name), info.name, used_names)
                used_names.add(internal)
                internal_names.append(internal)
                schema = info.input_schema or {"type": "object", "properties": {}}
                trusted_read_only, destructive, requires_approval = mcp_tool_policy(
                    record, info
                )
                description = f"[MCP · {record.name}] {info.description or info.name}"
                if not trusted_read_only:
                    description += "（未审核只读声明，执行前需审批）"
                tools[internal] = Tool(
                    name=internal,
                    description=description,
                    parameters=schema,
                    runner=self._runner(state["client"], info.name),
                    requires_approval=requires_approval,
                    source="mcp",
                    domain="mcp",
                    tags=("mcp", str(record.name)),
                    read_only=trusted_read_only,
                    destructive=destructive,
                    defer_loading=True,
                    config_digest=mcp_tool_digest(state["server_digest"], info),
                )
            tool_names[server_id] = internal_names
        self.tools = tools
        self.tool_names = tool_names

    @staticmethod
    def _runner(client: McpStdioClient, tool_name: str) -> Callable[[dict[str, Any], Any], str]:
        def run(arguments: dict[str, Any], settings: Any) -> str:
            del settings
            result = client.call_tool(tool_name, arguments)
            text = format_tool_result(result)
            if result.get("isError"):
                raise McpError(text)
            return text

        return run

    def close(self) -> None:
        for server_id in list(self._states):
            self._stop(server_id)
        self.tools = {}
        self.tool_names = {}
