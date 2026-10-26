"""通用 Shell 灾难命令识别。

这是安全带而不是安全边界：黑名单无法可靠限制任意 Shell。
运维和本地工作区包共用同一份识别逻辑，避免两套判断漂移。
"""

from __future__ import annotations

import re
import shlex

_PRIVILEGE_BINARIES = {"sudo", "doas"}
_PRIVILEGE_OPTIONS_WITH_VALUE = {
    "-u",
    "--user",
    "-g",
    "--group",
    "-p",
    "--prompt",
    "-C",
    "--close-from",
    "-h",
    "--host",
    "-r",
    "--role",
    "-t",
    "--type",
    "-U",
    "--other-user",
}

_CRITICAL_ROOTS = {
    "/",
    "/etc",
    "/var",
    "/usr",
    "/boot",
    "/home",
    "/root",
    "/opt",
    "/srv",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/dev",
    "/proc",
    "/sys",
}
_SYSTEM_ROOTS = _CRITICAL_ROOTS - {"/"}
_WILDCARD_TARGETS = {"*", "/*", ".", "..", "~", "$home", "${home}"}


def _shell_segments(command: str) -> list[str]:
    return [
        segment
        for segment in re.split(r"\|\||&&|[;|\n]", command)
        if segment.strip()
    ]


def _strip_privilege_prefix(tokens: list[str]) -> list[str]:
    remaining = list(tokens)
    while remaining and remaining[0].lower() in _PRIVILEGE_BINARIES:
        remaining.pop(0)
        while remaining and remaining[0].startswith("-"):
            option = remaining.pop(0)
            if option in _PRIVILEGE_OPTIONS_WITH_VALUE and remaining:
                remaining.pop(0)
    return remaining


def _is_critical_target(target: str) -> bool:
    value = target.strip().strip("'\"")
    lowered = value.lower()
    if lowered in _CRITICAL_ROOTS or lowered in _WILDCARD_TARGETS:
        return True
    if lowered.startswith(("$home", "${home}")):
        return True
    return any(lowered in {f"{root}/*", f"{root}/**"} for root in _SYSTEM_ROOTS)


def _has_recursive_flag(arguments: list[str]) -> bool:
    return any(
        argument in {"-r", "-R", "--recursive"}
        or (
            argument.startswith("-")
            and not argument.startswith("--")
            and "r" in argument[1:].lower()
        )
        for argument in arguments
    )


def _has_force_flag(arguments: list[str]) -> bool:
    return any(
        argument in {"-f", "--force"}
        or (
            argument.startswith("-")
            and not argument.startswith("--")
            and "f" in argument[1:].lower()
        )
        for argument in arguments
    )


def dangerous_command_reason(command: str) -> str | None:
    """识别少量灾难性命令；返回原因，普通命令返回 None。"""
    text = command.strip()
    if not text:
        return None
    lowered = text.lower()
    if re.search(r":\s*\(\s*\)\s*\{", lowered):
        return "fork bomb"
    if re.search(r"(?:curl|wget)\b[^|]*\|\s*(?:ba|z|k)?sh\b", lowered):
        return "远程脚本直接执行"

    for segment in _shell_segments(text):
        try:
            tokens = shlex.split(segment, posix=True)
        except ValueError:
            tokens = segment.split()
        tokens = _strip_privilege_prefix(tokens)
        if not tokens:
            continue
        binary = tokens[0].lower()
        arguments = tokens[1:]
        positional = [item for item in arguments if not item.startswith("-")]

        if binary == "rm":
            targets = positional
            if any(_is_critical_target(target) for target in targets) and (
                _has_recursive_flag(arguments)
                or _has_force_flag(arguments)
                or any(target in _WILDCARD_TARGETS for target in targets)
            ):
                return "递归/强制删除关键路径或通配符"
        if binary == "find":
            root = next(
                (item for item in positional if not item.startswith("-")), ""
            )
            destructive = "-delete" in arguments or (
                "-exec" in arguments
                and any(item.lower() in {"rm", "shred"} for item in arguments)
            )
            if root and destructive and _is_critical_target(root):
                return "在关键路径上批量删除"
        if binary.startswith("mkfs") or binary in {"wipefs"}:
            return "格式化文件系统或擦除设备"
        if binary == "dd" and any(
            argument.startswith("of=/dev/") for argument in arguments
        ):
            return "写入块设备"
        if binary in {"shutdown", "reboot", "poweroff", "halt"}:
            return "关机或重启主机"
        if binary == "init" and any(item in {"0", "6"} for item in arguments):
            return "切换运行级别/重启主机"
        if binary == "systemctl" and any(
            item in {"reboot", "poweroff", "halt", "kexec", "rescue", "emergency"}
            for item in arguments
        ):
            return "关机或重启主机"
        if binary in {"chmod", "chown"}:
            if _has_recursive_flag(arguments) and any(
                _is_critical_target(target) for target in positional
            ):
                return "递归修改关键路径权限"
        if binary == "mv" and any(
            _is_critical_target(target) for target in positional
        ):
            return "移动关键路径"
        if binary == "userdel" and "root" in positional:
            return "删除 root 用户"
        if binary == "kill" and "-1" in arguments:
            return "终止所有进程"
        if binary == "iptables" and any(
            item in {"-F", "--flush"} for item in arguments
        ):
            return "清空防火墙规则"
        if binary == "nft" and "flush" in arguments and "ruleset" in arguments:
            return "清空防火墙规则"
        if binary == "ufw" and "disable" in arguments:
            return "关闭防火墙"
        if binary == "docker" and "system" in arguments and "prune" in arguments:
            return "Docker 全局清理"
        if binary == "docker" and "volume" in arguments and "rm" in arguments:
            return "删除 Docker 卷"
        if binary in {"bash", "sh", "zsh", "dash", "ksh"}:
            for index, argument in enumerate(arguments):
                if argument == "-c" or (
                    argument.startswith("-")
                    and not argument.startswith("--")
                    and "c" in argument[1:]
                ):
                    nested = dangerous_command_reason(
                        " ".join(arguments[index + 1 :])
                    )
                    if nested:
                        return nested
        if binary == "eval":
            nested = dangerous_command_reason(" ".join(arguments))
            if nested:
                return nested
    return None
