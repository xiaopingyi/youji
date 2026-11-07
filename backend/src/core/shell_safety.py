"""通用 Shell 灾难命令识别。

这是安全带而不是安全边界：黑名单无法可靠限制任意 Shell。
运维和本地工作区包共用同一份识别逻辑，避免两套判断漂移。
"""

from __future__ import annotations

import fnmatch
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

SENSITIVE_EXACT_PATHS = frozenset(
    {"/etc/shadow", "/etc/gshadow", "/etc/sudoers", "/etc/sudoers.d"}
)
SENSITIVE_NAME_PATTERNS = (
    ".env",
    ".env.*",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    "id_rsa.*",
    "*credential*",
    "*secret*",
    ".netrc",
    ".pgpass",
    ".my.cnf",
    ".npmrc",
    ".htpasswd",
)


def is_sensitive_path(path: str) -> bool:
    """凭据/密钥类文件：读也要审批，避免把秘密带进模型上下文。"""
    value = path.strip().strip("'\"")
    if not value:
        return False
    lowered = value.lower()
    if lowered in SENSITIVE_EXACT_PATHS or lowered.startswith("/etc/sudoers.d/"):
        return True
    name = lowered.rstrip("/").rsplit("/", 1)[-1]
    return any(fnmatch.fnmatchcase(name, pattern) for pattern in SENSITIVE_NAME_PATTERNS)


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


_READONLY_EXECUTABLES = frozenset(
    {
        "cd",
        "cat",
        "ls",
        "grep",
        "egrep",
        "fgrep",
        "head",
        "tail",
        "wc",
        "stat",
        "df",
        "du",
        "ps",
        "which",
        "whereis",
        "echo",
        "printf",
        "awk",
        "sed",
        "find",
        "id",
        "uname",
        "hostname",
        "date",
        "env",
        "sort",
        "uniq",
        "cut",
        "tr",
        "basename",
        "dirname",
        "realpath",
        "readlink",
        "tree",
        "file",
        "jq",
        "oci",
        "python",
        "python3",
    }
)

# 出现即视为可能写盘/提权/改服务，直接要求人工确认
_READONLY_BLOCKERS = re.compile(
    r"(>>|<<|\$\(|`)"
    r"|(^|[\s;&|])(rm|mv|cp|ln|tee|dd|mkfs|chmod|chown|chgrp|kill|pkill|"
    r"systemctl|service|docker|podman|kubectl|sudo|doas|su|mount|umount|"
    r"crontab|apt|apt-get|yum|dnf|brew|pip|npm|git)([\s;&|]|$)",
    re.M,
)
_PYTHON_WRITE_HINTS = (
    "os.system",
    "os.remove",
    "os.unlink",
    "os.rename",
    "os.makedirs",
    "subprocess",
    "socket",
    "requests",
    "urllib",
    "shutil",
    "write(",
    "\"w\"",
    "'w'",
    "\"a\"",
    "'a'",
)
_OCI_WRITE_SUBCOMMANDS = (
    "create",
    "update",
    "delete",
    "terminate",
    "launch",
    "start",
    "stop",
    "restart",
    "bulk",
    "generate-param-json-input",
)


def _scan_shell(command: str) -> tuple[list[str], bool]:
    """按引号外层的 ; | && || 切段，同时检测写重定向与 heredoc。"""
    segments: list[str] = []
    buffer: list[str] = []
    quote: str | None = None
    write_redirect = False
    index = 0
    length = len(command)
    while index < length:
        char = command[index]
        if quote:
            buffer.append(char)
            if char == quote and (index == 0 or command[index - 1] != "\\"):
                quote = None
            index += 1
            continue
        if char in {"'", '"'}:
            quote = char
            buffer.append(char)
            index += 1
            continue
        pair = command[index : index + 2]
        if pair in {"&&", "||"}:
            segments.append("".join(buffer))
            buffer = []
            index += 2
            continue
        if pair == "<<":
            write_redirect = True
            index += 2
            continue
        if pair == ">>":
            write_redirect = True
            index += 2
            continue
        if char in {";", "|"}:
            segments.append("".join(buffer))
            buffer = []
            index += 1
            continue
        if char == ">":
            write_redirect = True
            index += 1
            continue
        buffer.append(char)
        index += 1
    segments.append("".join(buffer))
    return segments, write_redirect


def _strip_safe_redirects(command: str) -> str:
    """丢弃 2>/dev/null、2>&1 这类不影响文件的重定向。"""
    text = re.sub(r"\d?>>?\s*/dev/null", " ", command)
    text = re.sub(r"\d?>&\d", " ", text)
    text = re.sub(r"\d?>\s*&\d", " ", text)
    return text


_SUDO_PREFIX = re.compile(r"^sudo\s+(?:-n|--non-interactive)\s+", re.IGNORECASE)
_SUDO_AT_SEGMENT_START = re.compile(
    r"(^|[;&|])(\s*)sudo\s+(?:-n|--non-interactive)\s+", re.IGNORECASE
)


def _strip_sudo_prefix(text: str) -> str | None:
    """仅剥离无交互 sudo 前缀；其余 sudo 写法不视为只读。"""
    match = _SUDO_PREFIX.match(text)
    return text[match.end():] if match else None


def _strip_sudo_prefixes(text: str) -> str:
    """去掉所有命令段首的 sudo -n，用于只读兜底检查。"""
    return _SUDO_AT_SEGMENT_START.sub(lambda match: match.group(1) + match.group(2), text)


def _strip_env_prefix(segment: str) -> str:
    text = segment.strip()
    while True:
        match = re.match(r"^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:\"[^\"]*\"|'[^']*'|\S*)\s*", text)
        if not match:
            return text
        text = text[match.end():].strip()
        if not text:
            return ""


def _python_readonly(segment: str) -> bool:
    lowered = segment.lower()
    if " -c " not in f" {lowered} ":
        return False
    script = lowered.split(" -c ", 1)[1]
    if not re.match(r"^\s*[\"']?\s*(?:import|from)\b", script):
        return False
    return not any(hint in script for hint in _PYTHON_WRITE_HINTS)


def _oci_readonly(segment: str) -> bool:
    lowered = f" {segment.lower()} "
    return not any(f" {item} " in lowered or f" {item}\n" in lowered for item in _OCI_WRITE_SUBCOMMANDS)


def readonly_shell_command(command: str, *, allow_sudo: bool = False) -> bool:
    """本地/远程 Shell 是否为可直接执行的只读命令（保守判定，误判时退回审批）。

    ``allow_sudo`` 只放行 ``sudo -n`` / ``sudo --non-interactive`` 前缀，
    其余 sudo 形式仍按提权处理。
    """
    text = _strip_safe_redirects((command or "").strip())
    if not text or len(text) > 4000:
        return False
    if "$(" in text or "`" in text:
        return False
    # 只读判断前先去掉段首的 sudo -n，后续仍按段逐个校验可执行文件
    check_text = _strip_sudo_prefixes(text) if allow_sudo else text
    if _READONLY_BLOCKERS.search(check_text):
        return False
    segments, write_redirect = _scan_shell(text)
    if write_redirect:
        return False
    segments = [part for part in segments if part.strip()]
    if not segments:
        return False
    for segment in segments:
        part = _strip_env_prefix(segment)
        if allow_sudo:
            stripped = _strip_sudo_prefix(part)
            if stripped is not None:
                part = stripped
        if not part:
            continue
        executable = part.split()[0].rsplit("/", 1)[-1]
        if executable not in _READONLY_EXECUTABLES:
            return False
        if executable == "sed" and re.search(r"\s-i", part):
            return False
        if executable == "find" and re.search(r"-(exec|execdir|ok|okdir|delete)\b", part):
            return False
        if executable in {"python", "python3"} and not _python_readonly(part):
            return False
        if executable == "oci" and not _oci_readonly(part):
            return False
    return True
