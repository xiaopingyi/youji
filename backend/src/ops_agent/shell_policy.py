"""受控 Shell 策略：命令白名单、路径限制与灾难命令识别。"""

from __future__ import annotations

import posixpath
import re
import shlex
from typing import Any

from core.shell_safety import dangerous_command_reason

from ops_agent.config import Settings

_ALLOWED_COMMAND_BINARIES = {
    "cat",
    "df",
    "docker",
    "du",
    "find",
    "free",
    "grep",
    "head",
    "ip",
    "journalctl",
    "ls",
    "ps",
    "ss",
    "stat",
    "systemctl",
    "tail",
    "uptime",
    "wc",
}
_DOCKER_READONLY_SUBCOMMANDS = {
    "images",
    "inspect",
    "logs",
    "port",
    "ps",
    "stats",
    "top",
    "version",
}
_SYSTEMCTL_READONLY_SUBCOMMANDS = {
    "cat",
    "is-active",
    "is-enabled",
    "list-dependencies",
    "list-timers",
    "list-unit-files",
    "list-units",
    "show",
    "status",
}
_FIND_FORBIDDEN = {
    "-delete",
    "-exec",
    "-execdir",
    "-fls",
    "-fprint",
    "-fprint0",
    "-fprintf",
    "-ok",
    "-okdir",
}
_JOURNALCTL_FORBIDDEN_PREFIXES = (
    "--flush",
    "--relinquish-var",
    "--rotate",
    "--setup-keys",
    "--sync",
    "--update-catalog",
    "--vacuum",
    "--verify",
)
_IP_WRITE_WORDS = {
    "add",
    "append",
    "change",
    "del",
    "delete",
    "flush",
    "prepend",
    "replace",
    "restore",
    "save",
    "set",
}
_SHELL_CONTROL_CHARS = set("|;&><`$")
_FILESYSTEM_COMMANDS = {"cat", "du", "grep", "head", "ls", "stat", "tail", "wc"}


def _has_unquoted_shell_control(command: str) -> bool:
    in_single = False
    in_double = False
    escaped = False
    for char in command:
        if escaped:
            escaped = False
            continue
        if char == "\\":
            escaped = True
            continue
        if char == "'" and not in_double:
            in_single = not in_single
            continue
        if char == '"' and not in_single:
            in_double = not in_double
            continue
        if char in {"\n", "\r", "\x00"}:
            return True
        if not in_single and not in_double and char in _SHELL_CONTROL_CHARS:
            return True
    return False


def _global_roots(settings: Settings) -> tuple[str, ...]:
    roots: list[str] = []
    for raw in getattr(settings, "command_allowed_roots", ()) or ():
        path = posixpath.normpath(str(raw).strip())
        if path.startswith("/") and path != "/" and path not in roots:
            roots.append(path)
    return tuple(roots) or ("/opt", "/var/log", "/srv")


def _server_roots(settings: Settings, host: str | None) -> tuple[str, ...]:
    if not host:
        return ()
    for target in getattr(settings, "server_targets", ()) or ():
        if getattr(target, "alias", None) != host:
            continue
        roots: list[str] = []
        for raw in getattr(target, "read_roots", ()) or ():
            path = posixpath.normpath(str(raw).strip())
            if path.startswith("/") and path != "/" and path not in roots:
                roots.append(path)
        return tuple(roots)
    return ()


def command_roots(settings: Settings, host: str | None = None) -> tuple[str, ...]:
    """按服务器解析可读目录；服务器未配置时回落到环境变量的全局目录。"""
    roots = list(_server_roots(settings, host) or _global_roots(settings))
    for grant_host, raw in getattr(settings, "command_path_grants", ()) or ():
        if grant_host != host:
            continue
        path = posixpath.normpath(str(raw).strip())
        if path.startswith("/") and path != "/" and path not in roots:
            roots.append(path)
    return tuple(roots)


def _ensure_allowed_path(path: str, roots: tuple[str, ...]) -> str:
    if not path.startswith("/"):
        raise ValueError("命令中的路径必须是绝对路径")
    if ".." in posixpath.normpath(path).split("/"):
        raise ValueError("命令中的路径不能包含 ..")
    normalized = posixpath.normpath(path)
    if any(normalized == root or normalized.startswith(root + "/") for root in roots):
        return normalized
    raise ValueError(f"路径 {path} 不在允许目录 {roots}")


def _first_non_option(arguments: list[str]) -> str:
    return next((item for item in arguments if not item.startswith("-")), "")


def _validate_command(
    command: str,
    settings: Settings,
    host: str | None,
    *,
    enforce_roots: bool,
) -> list[str]:
    if not command.strip():
        raise ValueError("command 不能为空")
    if len(command) > 2000:
        raise ValueError("command 不能超过 2000 字符")
    if _has_unquoted_shell_control(command):
        raise ValueError("不允许引号外的管道、重定向、命令串联、变量展开或换行")
    try:
        argv = shlex.split(command, posix=True)
    except ValueError as exc:
        raise ValueError(f"命令格式不合法：{exc}") from exc
    if not argv:
        raise ValueError("command 不能为空")
    if len(argv) > 50:
        raise ValueError("命令参数过多")
    binary = argv[0]
    if "/" in binary or binary not in _ALLOWED_COMMAND_BINARIES:
        raise ValueError(f"命令 {binary} 不在只读白名单内")

    roots = command_roots(settings, host)
    if binary == "docker":
        if len(argv) < 2 or argv[1] not in _DOCKER_READONLY_SUBCOMMANDS:
            raise ValueError("docker 只允许 ps/inspect/logs/stats/images/version/port/top")
        if argv[1] == "stats" and "--no-stream" not in argv:
            raise ValueError("docker stats 必须使用 --no-stream")
        if argv[1] == "logs":
            if any(
                arg in {"-f", "--follow"} or arg.startswith("--follow=")
                for arg in argv
            ):
                raise ValueError("docker logs 不允许 --follow")
            if not any(
                arg == "-n" or arg.startswith("--tail") or arg.startswith("--since")
                for arg in argv
            ):
                argv = argv[:2] + ["--tail", "500"] + argv[2:]
        return argv

    if binary == "systemctl":
        subcommand = _first_non_option(argv[1:])
        if subcommand not in _SYSTEMCTL_READONLY_SUBCOMMANDS:
            raise ValueError("systemctl 只允许 status/cat/show/is-active/list-* 等只读子命令")
        return argv

    if binary == "journalctl":
        if any(arg in {"-f", "--follow"} for arg in argv):
            raise ValueError("journalctl 不允许 --follow")
        for arg in argv[1:]:
            if arg.startswith(_JOURNALCTL_FORBIDDEN_PREFIXES):
                raise ValueError(f"journalctl 不允许参数 {arg}")
        return argv

    if binary == "ip":
        if any(arg in _IP_WRITE_WORDS for arg in argv[1:]):
            raise ValueError("ip 只允许查询操作")
        return argv

    if binary == "find":
        if any(arg in _FIND_FORBIDDEN for arg in argv[1:]):
            raise ValueError("find 不允许 -exec/-delete 等写操作")
        search_roots: list[str] = []
        for arg in argv[1:]:
            if arg.startswith("-"):
                break
            search_roots.append(arg)
        if not search_roots:
            raise ValueError("find 必须指定允许目录内的绝对搜索目录")
        if enforce_roots:
            for root in search_roots:
                _ensure_allowed_path(root, roots)
        if any(".." in arg.split("/") for arg in argv[1:]):
            raise ValueError("命令中的路径不能包含 ..")
        return argv

    if binary in _FILESYSTEM_COMMANDS:
        if not any(arg.startswith("/") for arg in argv[1:]):
            raise ValueError(f"{binary} 必须指定允许目录内的绝对路径")
        for arg in argv[1:]:
            if arg.startswith("/"):
                if enforce_roots:
                    _ensure_allowed_path(arg, roots)
            elif ".." in arg.split("/"):
                raise ValueError("命令中的路径不能包含 ..")
        return argv

    return argv


def validate_command(
    command: str, settings: Settings, host: str | None = None
) -> list[str]:
    """校验受控只读命令，返回 shlex 切分后的 argv（可能补充 docker logs 的 tail）。"""
    return _validate_command(command, settings, host, enforce_roots=True)


def _command_paths(argv: list[str]) -> list[str]:
    binary = argv[0]
    if binary == "find":
        candidates: list[str] = []
        for arg in argv[1:]:
            if arg.startswith("-"):
                break
            candidates.append(arg)
        return [arg for arg in candidates if arg.startswith("/")]
    if binary == "grep":
        args = argv[1:]
        pattern_index = next(
            (index for index, arg in enumerate(args) if not arg.startswith("-")),
            None,
        )
        return [
            arg
            for index, arg in enumerate(args)
            if index != pattern_index and arg.startswith("/")
        ]
    if binary in _FILESYSTEM_COMMANDS:
        return [arg for arg in argv[1:] if arg.startswith("/")]
    return []


def command_outside_roots(
    command: str, settings: Settings, host: str | None = None
) -> list[str]:
    """返回命令中不在允许目录内的绝对路径；命令结构不合法时抛 ValueError。"""
    argv = _validate_command(command, settings, host, enforce_roots=False)
    roots = command_roots(settings, host)
    outside: list[str] = []
    for path in _command_paths(argv):
        normalized = posixpath.normpath(path)
        if any(
            normalized == root or normalized.startswith(root + "/")
            for root in roots
        ):
            continue
        if normalized not in outside:
            outside.append(normalized)
    return outside


def suggested_root(command: str, path: str) -> str:
    """给出“记住这个目录”建议：目录类命令取路径本身，文件类命令取父目录。"""
    try:
        binary = shlex.split(command, posix=True)[0]
    except (ValueError, IndexError):
        binary = ""
    if binary in {"find", "ls", "du"}:
        return path
    parent = posixpath.dirname(path)
    return parent if parent and parent != "/" else path



