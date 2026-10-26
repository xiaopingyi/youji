"""连接出口：把目标与连接链路编译成本机终端或 Agent 托管连接。"""

from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from typing import Any

from ops_agent.config import ServerTarget
from ops_agent.external_tools import ExternalToolService
from ops_agent.servers import build_system_chain_config
from core.storage import data_dir
from ops_agent.tssh_compat import (
    TsshError,
    _write_private_file,
    build_tssh_config,
    find_tssh,
)

_ENV_KEYS = ("OPS_AGENT_ENV_FILE", "OPS_AGENT_DATA_DIR", "OPS_AGENT_STORAGE")


def agent_hosted(target: ServerTarget) -> bool:
    if getattr(target, "compat_mode", "native") in ("tssh", "native_tssh"):
        return True
    if target.password or target.otp_secret:
        return True
    for node in target.jump_chain:
        if node.password or node.otp_secret:
            return True
        if node.auth_method not in ("key", "agent"):
            return True
    return False


def python_cli(command: str = "connect") -> list[str]:
    if getattr(sys, "frozen", False):
        return [sys.executable, command]
    return [sys.executable, "-m", "ops_agent", command]


def _ssh_argv(target: ServerTarget) -> list[str]:
    args = ["ssh"]
    if target.identity_file:
        args += ["-i", target.identity_file, "-o", "IdentitiesOnly=yes"]
    if target.address:
        destination = (
            f"{target.ssh_user}@{target.address}"
            if target.ssh_user
            else target.address
        )
        if target.ssh_port and target.ssh_port != 22:
            args += ["-p", str(target.ssh_port)]
    else:
        destination = target.alias
    args.append(destination)
    return args


def _script_path(target_id: str) -> Path:
    directory = data_dir() / "connections"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    return directory / f"connect-{target_id[:8]}.command"


def _script_content(command: list[str]) -> str:
    lines = ["#!/bin/zsh", "set -e"]
    for key in _ENV_KEYS:
        value = os.environ.get(key, "").strip()
        if value:
            lines.append(f"export {key}={shlex.quote(value)}")
    lines.append("exec " + " ".join(shlex.quote(part) for part in command))
    return "\n".join(lines) + "\n"


def _write_script(path: Path, content: str) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o700)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(content)
    os.chmod(path, 0o700)


def build_terminal_script(filename: str, command: list[str]) -> tuple[Path, str]:
    directory = data_dir() / "connections"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    safe = re.sub(r"[^A-Za-z0-9._-]", "", filename)
    if not safe:
        raise ValueError("脚本名不合法")
    path = directory / safe
    content = _script_content(command)
    _write_script(path, content)
    return path, content


def _ssh_config_path(target_id: str) -> Path:
    directory = data_dir() / "connections"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    return directory / f"ssh-{target_id[:8]}.conf"


def _write_text(path: Path, content: str) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(content)
    os.chmod(path, 0o600)


def build_connect_spec(service: Any, target_id: str, link_id: str | None = None) -> dict[str, Any]:
    target = service.resolve_target_runtime(target_id, link_id)
    mode = "agent_hosted" if agent_hosted(target) else "system_ssh"
    if mode == "agent_hosted":
        command = [
            *python_cli(),
            "--target-id",
            target_id,
            *(["--link-id", link_id] if link_id else []),
        ]
    elif target.jump_chain:
        config_path = _ssh_config_path(target_id)
        _write_text(config_path, build_system_chain_config(target))
        command = ["/usr/bin/ssh", "-F", str(config_path), "ops-agent-target"]
    else:
        command = _ssh_argv(target)

    script_path = _script_path(target_id)
    script = _script_content(command)
    _write_script(script_path, script)
    display = target.alias
    if target.connection_name:
        display = f"{target.alias} · {target.connection_name}"
    return {
        "target_id": target_id,
        "target_alias": target.alias,
        "display_target": display,
        "mode": mode,
        "agent_managed": mode == "agent_hosted",
        "command": "bash " + shlex.quote(str(script_path)),
        "inner_command": " ".join(shlex.quote(part) for part in command),
        "script": script,
        "script_path": str(script_path),
        "capabilities": {
            "default_terminal": True,
            "securecrt_native": False,
            "securecrt_reason": (
                "复杂链路需要 Agent 托管；请使用连接脚本或默认终端"
                if mode == "agent_hosted"
                else "SecureCRT 原生会话导出尚未启用；可先使用连接脚本"
            ),
            "sftp": mode == "system_ssh" and not target.jump_chain,
        },
    }


def _terminal_tool() -> tuple[Path | None, str]:
    try:
        config = ExternalToolService().load_config()
    except Exception:
        return None, ""
    terminal_id = config.get("defaults", {}).get("terminal", "")
    tool = next(
        (item for item in config.get("tools", []) if item.get("id") == terminal_id),
        None,
    )
    if tool is None:
        return None, ""
    path = Path(str(tool.get("executable_path", ""))).expanduser()
    return path if path.exists() else None, str(tool.get("name", ""))


def launch_default_terminal(script_path: str) -> None:
    tool_path, name = _terminal_tool()
    if tool_path is None:
        for candidate in (
            Path("/Applications/iTerm 2.app"),
            Path("/Applications/iTerm.app"),
            Path("/Applications/Utilities/Terminal.app"),
        ):
            if candidate.exists():
                tool_path = candidate
                break
    if tool_path is None:
        raise RuntimeError("没有可用的默认终端")
    command = "bash " + shlex.quote(script_path)
    lowered = f"{tool_path.name} {name}".lower()
    if "iterm" in lowered:
        argv = [
            "/usr/bin/osascript",
            "-e",
            "on run argv",
            "-e",
            f"tell application {json.dumps(str(tool_path))}",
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
    elif "terminal" in lowered:
        argv = ["/usr/bin/open", "-a", str(tool_path), script_path]
    else:
        argv = ["/usr/bin/open", "-a", str(tool_path), script_path]
    completed = subprocess.run(
        argv, capture_output=True, text=True, timeout=12, stdin=subprocess.DEVNULL
    )
    if completed.returncode != 0:
        raise RuntimeError("默认终端启动失败")


def _open_tssh(target: ServerTarget) -> None:
    executable = find_tssh(target.compat_tssh_path)
    if executable is None:
        raise TsshError("未找到 tssh")
    if getattr(target, "compat_mode", "native") == "native_tssh":
        if getattr(target, "compat_post_steps", ()):
            from ops_agent.tssh_compat import interactive_native_connect

            interactive_native_connect(target)
            return
        os.execvp(
            executable,
            [
                executable,
                "--tcp",
                "-o",
                "ConnectTimeout=15",
                target.config_alias or target.alias,
            ],
        )
        return
    if target.otp_secret:
        from ops_agent.otp import totp_code

        _, remaining = totp_code(
            target.otp_secret,
            period=target.otp_period,
            digits=target.otp_digits,
            algorithm=target.otp_algorithm,
        )
        if remaining < 10:
            import time

            time.sleep(remaining + 1)
    config_target = target
    if getattr(target, "compat_mode", "native") != "tssh":
        config_target = replace(
            target,
            compat_mode="tssh",
            compat_menu_choice="",
            compat_menu_pattern="",
        )
    config, alias = build_tssh_config(config_target)
    config_path = _write_private_file(config)
    argv = [
        executable,
        "-F",
        str(config_path),
        "--tcp",
        "-o",
        "ConnectTimeout=15",
        alias,
    ]
    os.execvp(executable, argv)


def open_interactive(target: ServerTarget) -> None:
    if agent_hosted(target):
        if target.connection is not None and target.compat_post_steps:
            from ops_agent.tssh_compat import interactive_connect

            interactive_connect(target)
            return
        _open_tssh(target)
        return
    if target.jump_chain:
        config_path = _ssh_config_path(target.alias)
        _write_text(config_path, build_system_chain_config(target))
        os.execvp(
            "/usr/bin/ssh",
            ["ssh", "-F", str(config_path), "ops-agent-target"],
        )
        return
    os.execvp("/usr/bin/ssh", _ssh_argv(target))
