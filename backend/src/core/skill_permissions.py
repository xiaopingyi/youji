"""技能 manifest 的命令权限声明。

技能包可以在 ``manifest.json`` 的 ``permissions.commandPolicies`` 中声明
自己提供的 CLI 及其只读子命令。这里只做声明解析与匹配；系统硬规则和
工具级审批仍然优先，未声明的命令继续走审批。

示例::

    {
      "permissions": {
        "commandPolicies": [
          {
            "executable": "zspace-cli",
            "optionsWithValues": ["--profile", "--timeout"],
            "denyFlags": ["--yes"],
            "readOnlyCommands": [
              ["catalog"],
              ["system", "info"],
              ["file", "list"]
            ]
          }
        ]
      }
    }
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Mapping, Sequence

MAX_POLICIES = 16
MAX_COMMANDS = 256
MAX_TOKENS = 16
MAX_OPTIONS = 64
MAX_FLAGS = 64

_EXECUTABLE_RE = re.compile(r"^[A-Za-z0-9._+-]{1,64}$")
_OPTION_RE = re.compile(r"^-[A-Za-z0-9_-]{1,64}$")
_HELP_FLAGS = frozenset({"--help", "-h", "--version", "-V"})
# manifest 只能声明“专用 CLI”，不能把通用 Shell/提权/容器编排器声明成只读。
_FORBIDDEN_EXECUTABLES = frozenset(
    {
        "apt",
        "apt-get",
        "bash",
        "chmod",
        "chown",
        "cp",
        "crontab",
        "curl",
        "dash",
        "dd",
        "docker",
        "doas",
        "dnf",
        "env",
        "eval",
        "exec",
        "iptables",
        "kubectl",
        "ksh",
        "lua",
        "mount",
        "mv",
        "nft",
        "node",
        "npm",
        "perl",
        "php",
        "podman",
        "python",
        "python3",
        "rm",
        "rsync",
        "ruby",
        "runuser",
        "scp",
        "sftp",
        "sh",
        "ssh",
        "su",
        "sudo",
        "systemctl",
        "tee",
        "truncate",
        "ufw",
        "umount",
        "wget",
        "xargs",
        "yum",
        "zsh",
    }
)


@dataclass(frozen=True)
class SkillCommandPolicy:
    name: str
    executables: tuple[str, ...]
    options_with_values: tuple[str, ...]
    deny_flags: tuple[str, ...]
    read_only_commands: tuple[tuple[str, ...], ...]

    def allows(self, argv: Sequence[str]) -> bool:
        if not argv:
            return False
        executable = str(argv[0]).rsplit("/", 1)[-1].lower()
        if executable not in self.executables:
            return False
        tokens = [str(item) for item in argv[1:]]
        if any(self._denied(token) for token in tokens):
            return False
        if any(token in _HELP_FLAGS for token in tokens):
            return True
        positional = _positionals(tokens, self.options_with_values)
        return any(
            tuple(positional[: len(command)]) == command
            for command in self.read_only_commands
        )

    def _denied(self, token: str) -> bool:
        for flag in self.deny_flags:
            if token == flag or token.startswith(f"{flag}="):
                return True
        return False


def parse_skill_permissions(raw: Any) -> tuple[SkillCommandPolicy, ...]:
    """解析 manifest permissions；非法声明整体忽略，按未声明处理。"""
    if not raw:
        return ()
    entries: Any
    if isinstance(raw, Mapping):
        entries = raw.get("commandPolicies")
        if entries is None and "commandPolicy" in raw:
            entries = [raw.get("commandPolicy")]
    else:
        entries = raw
    if not isinstance(entries, Sequence) or isinstance(entries, (str, bytes)):
        return ()
    policies: list[SkillCommandPolicy] = []
    for entry in list(entries)[:MAX_POLICIES]:
        policy = _parse_policy(entry)
        if policy is not None:
            policies.append(policy)
    return tuple(policies)


def load_skill_command_permissions(
    repo: Any, skill_ids: Sequence[str]
) -> tuple[SkillCommandPolicy, ...]:
    """加载已安装技能的声明；老数据没有 permissions 时回退到内置预设。"""
    from core.skill_presets import get_skill_preset

    policies: list[SkillCommandPolicy] = []
    for skill_id in skill_ids:
        item = repo.get_library_item(str(skill_id))
        if item is None:
            continue
        raw = getattr(item, "permissions", None)
        catalog_key = getattr(item, "catalog_key", None)
        if not raw and catalog_key:
            preset = get_skill_preset(str(catalog_key))
            raw = (preset or {}).get("permissions")
        policies.extend(parse_skill_permissions(raw))
    return tuple(policies)


def _parse_policy(raw: Any) -> SkillCommandPolicy | None:
    if not isinstance(raw, Mapping):
        return None
    raw_executables = raw.get("executables")
    if raw_executables is None:
        raw_executables = [raw.get("executable")]
    executables = tuple(
        item.rsplit("/", 1)[-1].lower()
        for item in _string_list(raw_executables, limit=8)
        if _EXECUTABLE_RE.fullmatch(item.rsplit("/", 1)[-1])
    )
    if not executables or any(
        item in _FORBIDDEN_EXECUTABLES for item in executables
    ):
        return None
    options = tuple(
        item
        for item in _string_list(raw.get("optionsWithValues"), limit=MAX_OPTIONS)
        if _OPTION_RE.fullmatch(item)
    )
    deny_flags = tuple(
        item
        for item in _string_list(raw.get("denyFlags"), limit=MAX_FLAGS)
        if _OPTION_RE.fullmatch(item)
    )
    commands: list[tuple[str, ...]] = []
    raw_commands = raw.get("readOnlyCommands")
    if isinstance(raw_commands, Sequence) and not isinstance(
        raw_commands, (str, bytes)
    ):
        for item in list(raw_commands)[:MAX_COMMANDS]:
            tokens = _command_tokens(item)
            if tokens:
                commands.append(tokens)
    if not commands:
        return None
    return SkillCommandPolicy(
        name=str(raw.get("name") or executables[0])[:80],
        executables=executables,
        options_with_values=options,
        deny_flags=deny_flags,
        read_only_commands=tuple(commands),
    )


def _command_tokens(raw: Any) -> tuple[str, ...]:
    if isinstance(raw, str):
        values = raw.split()
    elif isinstance(raw, Sequence) and not isinstance(raw, (str, bytes)):
        values = [str(item) for item in raw]
    else:
        return ()
    tokens = tuple(item.strip().lower() for item in values if item.strip())
    if not tokens or len(tokens) > MAX_TOKENS:
        return ()
    return tokens


def _string_list(raw: Any, *, limit: int) -> list[str]:
    if not isinstance(raw, Sequence) or isinstance(raw, (str, bytes)):
        return []
    return [str(item).strip() for item in list(raw)[:limit] if str(item).strip()]


def _positionals(tokens: Sequence[str], options_with_values: Sequence[str]) -> list[str]:
    result: list[str] = []
    index = 0
    while index < len(tokens):
        token = tokens[index]
        if token in options_with_values:
            index += 2
            continue
        if any(token.startswith(f"{option}=") for option in options_with_values):
            index += 1
            continue
        if token.startswith("-"):
            index += 1
            continue
        result.append(token.lower())
        index += 1
    return result
