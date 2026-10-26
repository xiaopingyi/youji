"""Safe local launching for configured external desktop tools."""

from __future__ import annotations

import glob
import ipaddress
import json
import os
import re
import shlex
import shutil
import string
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request

from ops_agent.api_deps import ApiDeps
from ops_agent.api_models import (
    ExternalToolLaunchRequest,
    ExternalToolLaunchResponse,
    ExternalToolsConfigRequest,
)
from ops_agent.config import Settings
from core.storage import data_dir
from agent_ext_workspace.workspaces import WorkspaceError, workspace_folders

CATEGORIES = {"terminal", "sftp", "editor"}
ACTION_CATEGORIES = {
    "open_workspace": "editor",
    "ssh": "terminal",
    "sftp": "sftp",
}
PLACEHOLDERS = {
    "terminal": {"host", "user", "port", "ssh_destination", "ssh_argv"},
    "sftp": {"host", "user", "port", "sftp_url"},
    "editor": {"path"},
}
_BLOCKED_EXECUTABLES = {"bash", "dash", "fish", "ksh", "osascript", "sh", "zsh"}
_CONFIG_LOCK = threading.Lock()
_FORMATTER = string.Formatter()

_PRESETS: tuple[dict[str, Any], ...] = (
    {
        "id": "iterm2",
        "name": "iTerm2",
        "category": "terminal",
        "candidates": [
            "/Applications/iTerm 2.app",
            "/Applications/iTerm.app",
            "~/Applications/iTerm 2.app",
            "~/Applications/iTerm.app",
        ],
        "argv_template": ["{ssh_argv}"],
    },
    {
        "id": "warp-terminal",
        "name": "Warp",
        "category": "terminal",
        "candidates": ["/Applications/Warp.app", "~/Applications/Warp.app"],
        "argv_template": ["{ssh_argv}"],
    },
    {
        "id": "termius-terminal",
        "name": "Termius",
        "category": "terminal",
        "candidates": ["/Applications/Termius.app", "~/Applications/Termius.app"],
        "argv_template": ["{ssh_argv}"],
    },
    {
        "id": "filezilla",
        "name": "FileZilla",
        "category": "sftp",
        "candidates": ["/Applications/FileZilla.app", "~/Applications/FileZilla.app"],
        "argv_template": ["{sftp_url}"],
    },
    {
        "id": "termius-sftp",
        "name": "Termius",
        "category": "sftp",
        "candidates": ["/Applications/Termius.app", "~/Applications/Termius.app"],
        "argv_template": ["{sftp_url}"],
    },
    {
        "id": "finder",
        "name": "Finder",
        "category": "editor",
        "candidates": ["/System/Library/CoreServices/Finder.app"],
        "argv_template": ["{path}"],
    },
    {
        "id": "vscode",
        "name": "Visual Studio Code",
        "category": "editor",
        "candidates": [
            "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
            "/Applications/Visual Studio Code.app",
            "~/Applications/Visual Studio Code.app",
        ],
        "argv_template": ["{path}"],
    },
    {
        "id": "qoder",
        "name": "Qoder IDE",
        "category": "editor",
        "candidates": [
            "/Applications/Qoder IDE.app",
            "/Applications/Qoder.app",
            "~/Applications/Qoder IDE.app",
            "~/Applications/Qoder.app",
        ],
        "argv_template": ["{path}"],
    },
)
_PRESET_BY_ID = {item["id"]: item for item in _PRESETS}
_DEFAULT_IDS = {"terminal": "iterm2", "sftp": "filezilla", "editor": "finder"}


class ExternalToolError(ValueError):
    pass


class ExternalToolNotFound(ExternalToolError):
    pass


def _expanded_path(value: str) -> Path:
    return Path(value).expanduser()


def _detected_path(preset: dict[str, Any]) -> str | None:
    for candidate in preset["candidates"]:
        path = _expanded_path(candidate)
        if path.exists():
            return str(path)
    return None


def _loopback_host(host: str, *, allow_localhost: bool = False) -> bool:
    if allow_localhost and host.lower() == "localhost":
        return True
    try:
        address = ipaddress.ip_address(host)
        if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
            address = address.ipv4_mapped
        return address.is_loopback
    except ValueError:
        return False


def _local_request(request: Request | None) -> bool:
    if request is None or request.client is None or not _loopback_host(request.client.host):
        return False
    # Forwarding headers cannot establish locality; only direct loopback clients qualify.
    if any(header in request.headers for header in ("forwarded", "x-forwarded-for", "x-real-ip")):
        return False
    origin = request.headers.get("origin")
    if origin is None or origin == "null":
        return True
    if any(char.isspace() or ord(char) < 32 for char in origin):
        return False
    try:
        parsed = urlsplit(origin)
        _ = parsed.port  # Reject malformed ports as well as malformed URLs.
        return (
            parsed.scheme in {"http", "https"}
            and parsed.hostname is not None
            and _loopback_host(parsed.hostname, allow_localhost=True)
            and parsed.username is None
            and parsed.password is None
            and not parsed.path
            and not parsed.query
            and not parsed.fragment
        )
    except ValueError:
        return False


def _require_local_request(request: Request | None) -> None:
    if not _local_request(request):
        raise ExternalToolError("外部工具配置和启动仅允许直连回环客户端及本地 Origin")


def _run_picker(argv: list[str]) -> str | None:
    try:
        result = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            timeout=300,
            check=False,
        )
    except OSError as exc:
        raise ExternalToolError(f"无法打开系统文件选择器：{exc}") from exc
    except subprocess.TimeoutExpired as exc:
        raise ExternalToolError("文件选择器等待超时") from exc
    if result.returncode != 0:
        message = (result.stderr or result.stdout or "").strip()
        if "cancel" in message.lower():
            return None
        raise ExternalToolError(message or "文件选择器异常退出")
    path = result.stdout.strip()
    if not path:
        return None
    return path if path == "/" else path.rstrip("/")


def select_local_path() -> str | None:
    """Open the OS file picker on the backend host; return None when cancelled."""
    if sys.platform == "darwin":
        script = (
            'POSIX path of (choose file with prompt "选择应用或可执行文件" '
            "default location (path to applications folder))"
        )
        return _run_picker(["/usr/bin/osascript", "-e", script])
    if sys.platform.startswith("win"):
        script = (
            "Add-Type -AssemblyName System.Windows.Forms; "
            "$d = New-Object System.Windows.Forms.OpenFileDialog; "
            "$d.Title = '选择应用或可执行文件'; "
            "$d.Filter = '应用程序 (*.exe;*.bat;*.cmd)|*.exe;*.bat;*.cmd|所有文件 (*.*)|*.*'; "
            "if ($d.ShowDialog() -eq 'OK') { $d.FileName }"
        )
        return _run_picker(["powershell", "-NoProfile", "-STA", "-Command", script])
    zenity = shutil.which("zenity")
    if zenity:
        return _run_picker([zenity, "--file-selection", "--title=选择应用或可执行文件"])
    kdialog = shutil.which("kdialog")
    if kdialog:
        return _run_picker([kdialog, "--getopenfilename", ".", "*"])
    raise ExternalToolError("当前系统不支持图形文件选择，请手动填写绝对路径")


def _tool_capability(tool: dict[str, Any]) -> dict[str, Any]:
    path = _expanded_path(tool["executable_path"])
    preset_id = tool.get("preset_id")
    name = path.name.lower()
    category = tool["category"]
    reason = None
    mode = "configured_argv"
    if preset_id in {"warp-terminal", "termius-terminal", "termius-sftp"} or (
        category in {"terminal", "sftp"} and name in {"warp.app", "termius.app"}
    ):
        # Registered warp:/termius: schemes alone do not document a connection protocol.
        reason = "未验证此应用的 SSH/SFTP 连接深链接或原生 CLI 协议"
    elif name.endswith(".app"):
        if category == "editor":
            mode = "open_document"
        elif category == "terminal" and (
            preset_id == "iterm2" or name in {"iterm.app", "iterm 2.app"}
        ):
            mode = "iterm_new_window"
            if any(ord(char) < 32 for char in str(path)):
                reason = "iTerm 应用路径不能包含控制字符"
        elif category == "sftp" and (preset_id == "filezilla" or name == "filezilla.app"):
            mode = "open_cli_args"
        else:
            reason = "未验证此应用的连接启动协议，请配置已知原生可执行文件及参数模板"
    elif category == "editor" and str(path) == "/usr/bin/open":
        mode = "open_document"
    return {"supported": reason is None, "launch_mode": mode if reason is None else None, "reason": reason}


def preset_payloads(request: Request | None = None) -> list[dict[str, Any]]:
    result = []
    local = sys.platform == "darwin" and _local_request(request)
    for preset in _PRESETS:
        detected = _detected_path(preset)
        capability = _tool_capability({
            **preset,
            "preset_id": preset["id"],
            "executable_path": detected or preset["candidates"][0],
        })
        result.append(
            {
                "id": preset["id"],
                "name": preset["name"],
                "category": preset["category"],
                "argv_template": list(preset["argv_template"]),
                "detected_path": detected,
                **capability,
                "available": local and detected is not None and capability["supported"],
            }
        )
    return result


def default_config() -> dict[str, Any]:
    tools = []
    for preset in _PRESETS:
        executable = _detected_path(preset) or str(_expanded_path(preset["candidates"][0]))
        if preset["id"] == "finder":
            executable = "/usr/bin/open"
        tools.append(
            {
                "id": preset["id"],
                "name": preset["name"],
                "category": preset["category"],
                "preset_id": preset["id"],
                "executable_path": executable,
                "argv_template": list(preset["argv_template"]),
            }
        )
    return {"tools": tools, "defaults": dict(_DEFAULT_IDS)}


def _validate_template(category: str, template: list[str]) -> None:
    if not template:
        raise ExternalToolError("参数模板不能为空")
    for argument in template:
        if not isinstance(argument, str) or not argument or "\x00" in argument:
            raise ExternalToolError("每个参数模板必须是非空字符串")
        try:
            parsed = list(_FORMATTER.parse(argument))
        except ValueError as exc:
            raise ExternalToolError("参数模板包含无效的大括号") from exc
        for _literal, field, format_spec, conversion in parsed:
            if field is None:
                continue
            if field not in PLACEHOLDERS[category]:
                raise ExternalToolError(f"{category} 不支持占位符 {{{field}}}")
            if format_spec or conversion:
                raise ExternalToolError("占位符不支持格式转换")
            if field == "ssh_argv" and argument != "{ssh_argv}":
                raise ExternalToolError("{ssh_argv} 必须独占一个参数")


def validate_config(payload: dict[str, Any]) -> dict[str, Any]:
    tools = payload.get("tools")
    defaults = payload.get("defaults")
    if not isinstance(tools, list) or not tools:
        raise ExternalToolError("至少配置一个外部工具")
    if not isinstance(defaults, dict) or set(defaults) != CATEGORIES:
        raise ExternalToolError("必须为 terminal、sftp、editor 分别设置默认工具")

    normalized: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in tools:
        item = dict(raw)
        tool_id = str(item.get("id") or "")
        category = str(item.get("category") or "")
        if tool_id in seen:
            raise ExternalToolError(f"工具 ID 重复：{tool_id}")
        seen.add(tool_id)
        if category not in CATEGORIES:
            raise ExternalToolError(f"未知工具类别：{category}")
        preset_id = item.get("preset_id")
        if preset_id:
            preset = _PRESET_BY_ID.get(str(preset_id))
            if preset is None:
                raise ExternalToolError(f"未知预设：{preset_id}")
            if preset["category"] != category:
                raise ExternalToolError("预设类别与工具类别不一致")
        executable = str(item.get("executable_path") or "").strip()
        path = _expanded_path(executable)
        if not path.is_absolute() or "\x00" in executable:
            raise ExternalToolError("可执行文件或应用路径必须是绝对路径")
        if path.name.lower() in _BLOCKED_EXECUTABLES:
            raise ExternalToolError("不能把 shell 或脚本解释器配置为外部工具")
        template = item.get("argv_template")
        if not isinstance(template, list) or len(template) > 32:
            raise ExternalToolError("参数模板必须是最多 32 项的列表")
        _validate_template(category, template)
        normalized.append(
            {
                "id": tool_id,
                "name": str(item.get("name") or "").strip(),
                "category": category,
                "preset_id": str(preset_id) if preset_id else None,
                "executable_path": str(path),
                "argv_template": list(template),
            }
        )
    by_id = {item["id"]: item for item in normalized}
    for category, tool_id in defaults.items():
        selected = by_id.get(str(tool_id))
        if selected is None:
            raise ExternalToolError(f"默认工具不存在：{tool_id}")
        if selected["category"] != category:
            raise ExternalToolError(f"默认工具 {tool_id} 不属于 {category}")
    return {"tools": normalized, "defaults": {key: str(value) for key, value in defaults.items()}}


class ExternalToolService:
    def __init__(self, config_path: Path | None = None) -> None:
        self.config_path = config_path or data_dir() / "external-tools.json"

    def availability(self, request: Request | None = None) -> dict[str, Any]:
        storage_mode = Settings.from_env().storage or "auto"
        local = _local_request(request)
        available = local and sys.platform == "darwin"
        return {
            "available": available,
            "local": local,
            "execution_scope": "api_host",
            "storage_mode": storage_mode,
            "reason": (
                "外部应用启动仅允许本地回环客户端及本地 Origin" if not local
                else None if available else "外部应用启动仅支持 macOS API 主机"
            ),
        }

    def load_config(self) -> dict[str, Any]:
        if not self.config_path.exists():
            return default_config()
        try:
            payload = json.loads(self.config_path.read_text(encoding="utf-8"))
            return validate_config(payload)
        except (OSError, json.JSONDecodeError, ExternalToolError) as exc:
            raise ExternalToolError(f"外部工具配置无效：{exc}") from exc

    def save_config(
        self, payload: dict[str, Any], http_request: Request | None = None
    ) -> dict[str, Any]:
        _require_local_request(http_request)
        normalized = validate_config(payload)
        self.config_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temporary = self.config_path.with_suffix(".tmp")
        with _CONFIG_LOCK:
            temporary.write_text(
                json.dumps(normalized, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            os.chmod(temporary, 0o600)
            temporary.replace(self.config_path)
        return normalized

    def config_payload(self, request: Request | None = None) -> dict[str, Any]:
        config = self.load_config()
        availability = self.availability(request)
        capabilities = {}
        for item in config["tools"]:
            capability = _tool_capability(item)
            executable = _expanded_path(item["executable_path"])
            capability["available"] = bool(
                availability["available"] and capability["supported"] and executable.exists()
                and (executable.name.endswith(".app") or os.access(executable, os.X_OK))
            )
            capabilities[item["id"]] = capability
        return {
            **config,
            "availability": availability,
            "tool_availability": {
                tool_id: capability["available"] for tool_id, capability in capabilities.items()
            },
            "tool_capabilities": capabilities,
        }

    def launch(
        self, request: ExternalToolLaunchRequest, repo: Any, http_request: Request | None = None
    ) -> dict[str, Any]:
        _require_local_request(http_request)
        category = ACTION_CATEGORIES[request.action]
        config = self.load_config()
        tool_id = request.tool_id or config["defaults"][category]
        tool = next((item for item in config["tools"] if item["id"] == tool_id), None)
        if tool is None:
            raise ExternalToolNotFound("外部工具不存在")
        if tool["category"] != category:
            raise ExternalToolError("所选工具类别与启动操作不一致")
        capability = _tool_capability(tool)
        if not capability["supported"]:
            raise ExternalToolError(capability["reason"])
        values: dict[str, Any]
        display_target: str
        if request.action == "open_workspace":
            if request.server_target_id or request.environment_alias:
                raise ExternalToolError("打开工作区不能指定服务器目标")
            if not request.workspace_id:
                raise ExternalToolError("打开工作区需要 workspace_id")
            workspace = repo.get_workspace(request.workspace_id)
            if workspace is None:
                raise ExternalToolNotFound("工作区不存在")
            try:
                folders = workspace_folders(workspace)
            except WorkspaceError as exc:
                raise ExternalToolError(str(exc)) from exc
            if request.folder_index >= len(folders):
                raise ExternalToolError("folder_index 超出工作区文件夹范围")
            selected_path = folders[request.folder_index]
            values = {"path": str(selected_path)}
            display_target = str(selected_path)
        else:
            if request.workspace_id or request.folder_index != 0:
                raise ExternalToolError("SSH/SFTP 启动不能指定工作区或 folder_index")
            target = self._resolve_target(request, repo)
            values, display_target = self._target_values(target, request.action)

        rendered = self._render(tool["argv_template"], values)
        executable = _expanded_path(tool["executable_path"])
        effective_argv = self._effective_argv(tool, executable, rendered, values)
        available = bool(
            self.availability(http_request)["available"] and executable.exists()
            and (executable.name.endswith(".app") or os.access(executable, os.X_OK))
        )
        if not request.dry_run:
            if not self.availability(http_request)["available"]:
                raise ExternalToolError("当前 API 主机不能启动 macOS 外部应用")
            if not executable.exists():
                raise ExternalToolError(f"外部工具不存在：{executable}")
            if not executable.name.endswith(".app") and not os.access(executable, os.X_OK):
                raise ExternalToolError(f"外部工具不可执行：{executable}")
            try:
                if effective_argv[0] in {"/usr/bin/osascript", "/usr/bin/open"}:
                    subprocess.run(
                        effective_argv,
                        shell=False,
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.PIPE,
                        text=True,
                        timeout=10,
                        check=True,
                    )
                else:
                    subprocess.Popen(
                        effective_argv,
                        shell=False,
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        start_new_session=True,
                    )
            except subprocess.CalledProcessError as exc:
                # Do not echo application output: it may contain credentials or private data.
                raise ExternalToolError(f"外部工具启动失败，退出码 {exc.returncode}") from exc
            except subprocess.TimeoutExpired as exc:
                raise ExternalToolError("外部工具启动超时") from exc
            except OSError as exc:
                raise ExternalToolError("外部工具启动失败") from exc
        return {
            "success": True,
            "launched": not request.dry_run,
            "action": request.action,
            "tool_id": tool_id,
            "effective_argv": effective_argv,
            "display_target": display_target,
            "available": available,
        }

    @staticmethod
    def _resolve_target(request: ExternalToolLaunchRequest, repo: Any) -> Any:
        if bool(request.server_target_id) == bool(request.environment_alias):
            raise ExternalToolError("必须且只能指定 server_target_id 或 environment_alias")
        if request.server_target_id:
            target = repo.get_server_target(request.server_target_id)
        else:
            target = repo.get_server_target_by_alias(request.environment_alias)
        if target is None:
            raise ExternalToolNotFound("服务器目标不存在")
        if not bool(getattr(target, "enabled", False)):
            raise ExternalToolError("服务器目标已禁用")
        return target

    @staticmethod
    def _validate_ssh_token(value: str, label: str) -> None:
        if value.startswith("-") or any(char.isspace() or ord(char) < 32 for char in value):
            raise ExternalToolError(f"{label} 不能以 '-' 开头或包含空白/控制字符")

    def _target_values(self, target: Any, action: str) -> tuple[dict[str, Any], str]:
        alias = str(target.alias)
        host = str(getattr(target, "address", "") or "")
        user = str(getattr(target, "ssh_user", "") or "")
        for value, label in ((alias, "SSH 别名"), (host, "主机"), (user, "用户")):
            self._validate_ssh_token(value, label)
        port = int(getattr(target, "ssh_port", 0) or 0)
        alias_target = not host
        # SSH aliases stay intact: resolving/rebuilding them loses ProxyJump, identity and OTP.
        if action == "sftp" or (not alias_target and (not user or not port)):
            resolved = self._resolve_ssh_alias(alias if alias_target else host)
            if action == "sftp" and resolved.get("proxyjump", "none").lower() not in {"", "none"}:
                raise ExternalToolError("SFTP URL 无法表示 SSH ProxyJump，请使用支持跳板机的客户端配置")
            if action == "sftp" and resolved.get("proxycommand", "none").lower() not in {"", "none"}:
                raise ExternalToolError("SFTP URL 无法表示 SSH ProxyCommand")
            host = host or resolved.get("hostname", "")
            user = user or resolved.get("user", "")
            try:
                resolved_port = int(resolved.get("port", "22"))
                port = resolved_port if alias_target else (port or resolved_port)
            except ValueError as exc:
                raise ExternalToolError("SSH 配置端口无效") from exc
        host = host or (alias if action == "ssh" else "")
        if not host:
            raise ExternalToolError("服务器目标缺少可解析的地址")
        self._validate_ssh_token(host, "主机")
        self._validate_ssh_token(user, "用户")
        port = port or 22
        if not 1 <= port <= 65535:
            raise ExternalToolError("SSH 端口无效")
        # Host values must not turn a URL into userinfo, a path, query, or fragment.
        if any(char in host for char in "/\\@?#%"):
            raise ExternalToolError("主机地址包含无效字符")
        if ":" in host:
            try:
                ipaddress.IPv6Address(host.removeprefix("[").removesuffix("]"))
            except ValueError as exc:
                raise ExternalToolError("IPv6 主机地址无效") from exc
        elif "[" in host or "]" in host:
            raise ExternalToolError("主机地址包含无效字符")
        destination = alias if alias_target and action == "ssh" else (f"{user}@{host}" if user else host)
        ssh_argv = ["ssh"]
        identity = str(getattr(target, "identity_file", "") or "").strip()
        if action == "ssh" and identity:
            if "\x00" in identity:
                raise ExternalToolError("SSH 密钥路径无效")
            ssh_argv.extend(["-i", str(_expanded_path(identity))])
        if not alias_target and port != 22:
            ssh_argv.extend(["-p", str(port)])
        ssh_argv.append(destination)
        url_host = f"[{host}]" if ":" in host and not host.startswith("[") else host
        sftp_authority = f"{quote(user, safe='')}@{url_host}" if user else url_host
        values = {
            "host": host,
            "user": user,
            "port": str(port),
            "ssh_destination": destination,
            "ssh_argv": ssh_argv,
            "sftp_url": f"sftp://{sftp_authority}:{port}",
        }
        return values, alias if alias_target and action == "ssh" else f"{destination}:{port}"

    @staticmethod
    def _ssh_config_text(
        path: Path, include_base: Path, depth: int = 0, snapshot_dir: Path | None = None
    ) -> str:
        """Snapshot config and Includes, refusing Match exec before ssh -G can execute it.

        Private copies preserve conditional Include semantics and prevent config races;
        this is not a sandbox for trusted templates or eventual native SSH sessions.
        """
        if depth > 16:
            raise ExternalToolError("SSH Include 嵌套过深")
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeError) as exc:
            raise ExternalToolError("无法安全读取 SSH 配置") from exc
        result = []
        for line in lines:
            match = re.match(r"^\s*(\w+)(?:\s*=\s*|\s+)(.*)$", line)
            if not match:
                result.append(line)
                continue
            keyword, arguments = match.groups()
            if keyword.lower() in {"match", "include"}:
                try:
                    tokens = shlex.split(arguments, comments=True)
                except ValueError as exc:
                    raise ExternalToolError("无法安全解析 SSH 配置") from exc
                if keyword.lower() == "match" and any(
                    token.lstrip("!").split("=", 1)[0].lower() == "exec" for token in tokens
                ):
                    raise ExternalToolError("无法安全解析含 Match exec 的 SSH 配置；SSH 启动请保留别名")
                if keyword.lower() == "include":
                    copies = []
                    for token in tokens:
                        if "%" in token or "$" in token:
                            raise ExternalToolError("无法安全解析带变量的 SSH Include")
                        pattern = Path(token).expanduser()
                        if not pattern.is_absolute():
                            pattern = include_base / pattern
                        for included in sorted(glob.glob(str(pattern))):
                            text = ExternalToolService._ssh_config_text(
                                Path(included), include_base, depth + 1, snapshot_dir
                            )
                            if snapshot_dir is not None:
                                with tempfile.NamedTemporaryFile(
                                    mode="w", encoding="utf-8", prefix="include-", dir=snapshot_dir, delete=False
                                ) as copied:
                                    copied.write(text)
                                    copies.append(json.dumps(copied.name))
                    # Keep the Include directive rather than inlining conditional blocks.
                    if snapshot_dir is None:
                        result.append(line)
                    elif copies:
                        result.append("Include " + " ".join(copies))
                    continue
            result.append(line)
        return "\n".join(result) + "\n"

    @staticmethod
    def _resolve_ssh_alias(alias: str) -> dict[str, str]:
        ExternalToolService._validate_ssh_token(alias, "SSH 别名")
        if not alias:
            raise ExternalToolError("SSH 别名不能为空")
        try:
            with tempfile.TemporaryDirectory(prefix="ops-agent-ssh-config-") as temporary:
                config = []
                for path, base in (
                    (Path.home() / ".ssh/config", Path.home() / ".ssh"),
                    (Path("/etc/ssh/ssh_config"), Path("/etc/ssh")),
                ):
                    if path.exists():
                        config.append("Host *\n" + ExternalToolService._ssh_config_text(
                            path, base, snapshot_dir=Path(temporary)
                        ))
                snapshot = Path(temporary) / "config"
                snapshot.write_text("\n".join(config), encoding="utf-8")
                snapshot.chmod(0o600)
                completed = subprocess.run(
                    ["/usr/bin/ssh", "-G", "-F", str(snapshot), "-o", "PermitLocalCommand=no",
                     "-o", "CanonicalizeHostname=no", alias],
                    shell=False,
                    capture_output=True,
                    text=True,
                    timeout=3,
                    stdin=subprocess.DEVNULL,
                    check=False,
                )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise ExternalToolError("无法解析 SSH 别名") from exc
        if completed.returncode != 0:
            raise ExternalToolError("无法解析 SSH 别名")
        result: dict[str, str] = {}
        for line in completed.stdout.splitlines():
            key, separator, value = line.partition(" ")
            if separator and key in {"hostname", "user", "port", "proxyjump", "proxycommand"} and key not in result:
                result[key] = value.strip()
        return result

    @staticmethod
    def _render(template: list[str], values: dict[str, Any]) -> list[str]:
        result: list[str] = []
        scalar_values = {key: value for key, value in values.items() if key != "ssh_argv"}
        for argument in template:
            if argument == "{ssh_argv}":
                result.extend(str(value) for value in values["ssh_argv"])
            else:
                result.append(argument.format_map(scalar_values))
        return result

    @staticmethod
    def _effective_argv(
        tool: dict[str, Any],
        executable: Path,
        rendered: list[str],
        values: dict[str, Any],
    ) -> list[str]:
        capability = _tool_capability(tool)
        if not capability["supported"]:
            raise ExternalToolError(capability["reason"])
        if capability["launch_mode"] == "iterm_new_window":
            command = shlex.join(rendered)
            app_target = json.dumps(str(executable), ensure_ascii=False)
            return [
                "/usr/bin/osascript",
                "-e",
                "on run argv",
                "-e",
                f"tell application {app_target}",
                "-e",
                "create window with default profile command (item 1 of argv)",
                "-e",
                "activate",
                "-e",
                "end tell",
                "-e",
                "end run",
                command,
            ]
        if executable.name.endswith(".app"):
            cli_args = ["--args"] if capability["launch_mode"] == "open_cli_args" else []
            return ["/usr/bin/open", "-a", str(executable), *cli_args, *rendered]
        return [str(executable), *rendered]


def build_external_tools_router(deps: ApiDeps) -> APIRouter:
    router = APIRouter(prefix="/api/external-tools", tags=["external-tools"])

    def service() -> ExternalToolService:
        return ExternalToolService()

    @router.get("/presets")
    def list_presets(
        http_request: Request, tool_service: ExternalToolService = Depends(service)
    ) -> dict[str, Any]:
        return {
            "presets": preset_payloads(http_request),
            "availability": tool_service.availability(http_request),
        }

    @router.get("/config")
    def get_config(
        http_request: Request, tool_service: ExternalToolService = Depends(service)
    ) -> dict[str, Any]:
        try:
            return tool_service.config_payload(http_request)
        except ExternalToolError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.put("/config")
    def put_config(
        request: ExternalToolsConfigRequest,
        http_request: Request,
        tool_service: ExternalToolService = Depends(service),
    ) -> dict[str, Any]:
        if not _local_request(http_request):
            raise HTTPException(status_code=403, detail="外部工具配置仅允许本地回环客户端及本地 Origin")
        try:
            tool_service.save_config(request.model_dump(), http_request)
            return tool_service.config_payload(http_request)
        except ExternalToolError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/select-path")
    def select_path(http_request: Request) -> dict[str, Any]:
        if not _local_request(http_request):
            raise HTTPException(status_code=403, detail="文件选择仅允许本地回环客户端及本地 Origin")
        try:
            return {"path": select_local_path()}
        except ExternalToolError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/launch", response_model=ExternalToolLaunchResponse)
    def launch(
        request: ExternalToolLaunchRequest,
        http_request: Request,
        repo: Any = Depends(deps.get_repo),
        tool_service: ExternalToolService = Depends(service),
    ) -> dict[str, Any]:
        if not _local_request(http_request):
            raise HTTPException(status_code=403, detail="外部工具启动仅允许本地回环客户端及本地 Origin")
        try:
            return tool_service.launch(request, repo, http_request)
        except ExternalToolNotFound as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ExternalToolError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    return router
