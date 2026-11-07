"""tree-sitter-bash 适配器：把 Shell 命令转成策略可匹配的命令节点树。

只负责结构发现：包装器、管道、重定向、嵌套 Shell、find -exec、xargs。
无法静态确认的结构标记为 opaque / unresolved，由决策层决定 ask/deny。
"""

from __future__ import annotations

import dataclasses
import time
from typing import Iterable, Sequence

from tree_sitter import Language, Node, Parser
import tree_sitter_bash

from ops_agent.command_policy import (
    CommandNode,
    ParsedCommand,
    _fingerprint,
    _parse_subcommand,
    _path_arguments,
    _split_flags,
    normalize_executable,
)

SHELL_PARSER_VERSION = "tree-sitter-bash-0.25.1+1"
MAX_COMMAND_LENGTH = 8000
MAX_NODES = 256
MAX_DEPTH = 16
MAX_PARSE_MS = 50.0

_PARSER = Parser(Language(tree_sitter_bash.language()))

_SHELL_EXECUTABLES = frozenset({"bash", "sh", "zsh", "dash", "ksh"})
_INTERPRETERS = frozenset({"python", "python3", "perl", "ruby", "node", "php", "lua"})
_CROSS_HOST = frozenset(
    {"ssh", "scp", "sftp", "rsync", "nsenter", "chroot", "su", "runuser", "doas"}
)
_PATH_COMMANDS = frozenset(
    {"rm", "mv", "cp", "ln", "chmod", "chown", "truncate", "tee", "dd", "sed", "find"}
)
_BASH_ONLY_TYPES = frozenset({"process_substitution", "test_command", "array"})
_OPAQUE_NODE_TYPES = frozenset(
    {
        "function_definition",
        "heredoc_body",
    }
)
_EXPANSION_TYPES = frozenset(
    {
        "simple_expansion",
        "expansion",
        "command_substitution",
        "process_substitution",
        "arithmetic_expansion",
    }
)
_VALUE_OPTIONS = {
    "sudo": frozenset(
        {"-u", "-g", "-p", "-C", "-h", "-r", "-t", "-U", "-D", "-R", "--user", "--group"}
    ),
    "doas": frozenset({"-u", "-C"}),
    "env": frozenset({"-u", "--unset", "-C", "--chdir"}),
    "timeout": frozenset({"-s", "--signal", "-k", "--kill-after"}),
    "nice": frozenset({"-n", "--adjustment"}),
    "ionice": frozenset({"-c", "-n", "-p", "--class", "--classdata", "--pid"}),
    "stdbuf": frozenset({"-i", "-o", "-e", "--input", "--output", "--error"}),
    "flock": frozenset({"-w", "--timeout", "-E", "--conflict-exit-code"}),
    "watch": frozenset({"-n", "--interval", "-d", "--differences"}),
    "script": frozenset({"-c", "--command", "-T", "--timing"}),
    "chrt": frozenset({"-p", "--pid", "-T", "--sched-runtime", "-P", "--sched-period"}),
    "taskset": frozenset({"-p", "--pid"}),
}
_XARGS_VALUE_OPTIONS = frozenset(
    {
        "-I",
        "--replace",
        "-n",
        "--max-args",
        "-P",
        "--max-procs",
        "-L",
        "--max-lines",
        "-s",
        "--max-chars",
        "-d",
        "--delimiter",
        "-a",
        "--arg-file",
        "-E",
        "--eof",
    }
)


def _walk(node: Node) -> Iterable[Node]:
    yield node
    for child in node.children:
        yield from _walk(child)


def _has_bash_only(root: Node) -> bool:
    for node in _walk(root):
        if node.type in _BASH_ONLY_TYPES:
            return True
        if node.type == "pipeline" and any(child.type == "|&" for child in node.children):
            return True
        if node.type == "file_redirect" and any(
            child.type in {"&>", "&>>"} for child in node.children
        ):
            return True
        if node.type == "function_definition" and any(
            child.type == "function" for child in node.children
        ):
            return True
        if node.type == "for_statement" and any(
            child.type == "select" for child in node.children
        ):
            return True
    return False


class _LimitExceeded(Exception):
    pass


class _Builder:
    def __init__(self, source: bytes) -> None:
        self.source = source
        self.count = 0

    def text(self, node: Node | None) -> str:
        if node is None:
            return ""
        return self.source[node.start_byte : node.end_byte].decode("utf-8", "replace")

    def inner(self, node: Node | None) -> str:
        if node is None:
            return ""
        raw = self.text(node)
        if node.type in {"string", "raw_string", "ansi_c_string"} and len(raw) >= 2:
            if raw[0] in "'\"" and raw[-1] == raw[0]:
                return raw[1:-1]
        if node.type == "concatenation":
            return "".join(self.inner(child) for child in node.children)
        return _unescape(raw)

    def visit_all(self, root: Node) -> list[CommandNode]:
        return self.visit(root, 0)

    def visit(self, node: Node, depth: int) -> list[CommandNode]:
        if depth > MAX_DEPTH:
            raise _LimitExceeded("命令嵌套过深")
        self.count += 1
        if self.count > MAX_NODES:
            raise _LimitExceeded("命令节点过多")
        if node.type in {"comment", "heredoc_start", "heredoc_end", "heredoc_body"}:
            return []
        if node.type == "command":
            return [self._command(node, depth)]
        if node.type == "function_definition":
            return [self._opaque("函数定义无法静态分析", self.text(node))]
        if node.type == "redirected_statement":
            return self._redirected(node, depth)
        if node.type in {"file_redirect", "heredoc_redirect", "herestring_redirect"}:
            return []
        return self._visit_children(node, depth)

    def _visit_children(self, node: Node, depth: int) -> list[CommandNode]:
        result: list[CommandNode] = []
        for child in node.children:
            if child.is_named:
                result.extend(self.visit(child, depth + 1))
        return result

    def _redirected(self, node: Node, depth: int) -> list[CommandNode]:
        body = node.child_by_field_name("body")
        nodes = self.visit(body, depth + 1) if body is not None else []
        redirects = [
            child
            for child in node.children
            if child.type in {"file_redirect", "heredoc_redirect", "herestring_redirect"}
        ]
        if not nodes:
            return []
        writes: list[str] = []
        reads: list[str] = []
        unresolved = False
        has_heredoc = False
        for redirect in redirects:
            if redirect.type == "heredoc_redirect":
                has_heredoc = True
                target = redirect.child_by_field_name("destination")
                if target is not None:
                    dest = self.inner(target)
                    if dest.startswith("/"):
                        writes.append(dest)
                    else:
                        unresolved = True
                continue
            if redirect.type == "herestring_redirect":
                unresolved = True
                continue
            operator = next(
                (child.type for child in redirect.children if not child.is_named),
                ">",
            )
            target = redirect.child_by_field_name("destination")
            if target is None:
                unresolved = True
                continue
            dest = self.inner(target)
            if not dest.startswith("/"):
                unresolved = True
                continue
            if operator in {"<", "<&"}:
                reads.append(dest)
            else:
                writes.append(dest)
        sanitized: list[CommandNode] = []
        for item in nodes:
            item = dataclasses.replace(
                item,
                redirects=tuple([*item.redirects, *writes, *reads]),
                redirect_writes=tuple([*item.redirect_writes, *writes]),
                redirect_reads=tuple([*item.redirect_reads, *reads]),
                redirect_unresolved=item.redirect_unresolved or unresolved,
            )
            if has_heredoc and item.executable in _SHELL_EXECUTABLES:
                item = dataclasses.replace(
                    item,
                    kind="opaque",
                    opaque_reason="Heredoc 脚本无法静态分析",
                )
            sanitized.append(item)
        return sanitized

    def _command(self, node: Node, depth: int) -> CommandNode:
        name_node = node.child_by_field_name("name")
        argument_nodes = list(node.children_by_field_name("argument"))
        argv = [self.inner(name_node), *[self.inner(item) for item in argument_nodes]]
        argv = [item for item in argv if item]
        nested: list[CommandNode] = []
        for argument in argument_nodes:
            if argument.type in {"command_substitution", "process_substitution"}:
                nested.extend(self._visit_children(argument, depth + 1))
        has_expansion = any(
            child.type in _EXPANSION_TYPES
            for argument in argument_nodes
            for child in _walk(argument)
        )
        built = self._from_argv(
            argv,
            depth=depth + 1,
            raw=self.text(node),
            nested=nested,
            has_expansion=has_expansion,
        )
        return built

    def _from_argv(
        self,
        argv: Sequence[str],
        *,
        depth: int,
        raw: str | None = None,
        nested: Sequence[CommandNode] = (),
        has_expansion: bool = False,
        inherited_paths: Sequence[str] = (),
        inherited_unresolved: bool = False,
    ) -> CommandNode:
        tokens = tuple(item for item in argv if item)
        if not tokens:
            return self._opaque("空命令", raw or "")
        name = tokens[0]
        executable = normalize_executable(name)
        args = list(tokens[1:])
        children = list(nested)
        path_unresolved = inherited_unresolved or has_expansion
        opaque_reason: str | None = None

        if _has_dynamic(name):
            opaque_reason = "可执行文件位置是动态的"
        elif executable in _SHELL_EXECUTABLES:
            script, script_dynamic = _shell_script(args)
            if script is not None:
                if script_dynamic:
                    opaque_reason = "动态 Shell 脚本无法静态分析"
                else:
                    parsed = parse_shell(script)
                    if parsed.status == "invalid":
                        opaque_reason = "Shell 脚本无法解析"
                    else:
                        children.extend(parsed.nodes)
                        path_unresolved = path_unresolved or parsed.status != "parsed"
            elif not args:
                opaque_reason = "交互式 Shell 无法静态分析"
        elif executable in _INTERPRETERS:
            if any(item in {"-c", "-e"} for item in args) or any(
                not item.startswith("-") for item in args
            ):
                opaque_reason = "解释器/脚本内容无法静态分析"
        elif executable in {"source", ".", "eval"}:
            opaque_reason = "动态代码执行无法静态分析"
        elif executable in {"trap"} and args:
            opaque_reason = "trap 注册的代码无法静态分析"
        elif executable in {"at", "batch", "systemd-run"}:
            opaque_reason = "计划任务/服务托管执行无法静态分析"
        elif executable == "crontab" and any(item != "-l" for item in args):
            opaque_reason = "修改 crontab 无法静态分析"
        elif executable == "exec" and args:
            opaque_reason = "exec 会替换当前 Shell"
        elif executable in _CROSS_HOST:
            opaque_reason = "跨主机/命名空间执行无法静态分析"
        elif executable == "docker" and "exec" in [item.lower() for item in args[:3]]:
            # 只读的容器内命令按内层 argv 继续静态分析，写操作仍按无法确认处理
            inner = _docker_exec_inner(args)
            if inner is None or not _docker_exec_readonly(inner):
                opaque_reason = "容器内命令无法静态分析"
            else:
                children.append(
                    self._from_argv(
                        list(inner),
                        depth=depth + 1,
                        raw=" ".join(inner),
                        nested=(),
                        has_expansion=any(_has_dynamic(item) for item in inner),
                        inherited_paths=(),
                        inherited_unresolved=False,
                    )
                )
        elif executable == "kubectl" and "exec" in [item.lower() for item in args[:3]]:
            opaque_reason = "集群内命令无法静态分析"

        if opaque_reason is None:
            inner, wrapper_reason = _unwrap(executable, args)
            if wrapper_reason:
                opaque_reason = wrapper_reason
            elif inner is not None and inner[0].startswith("-"):
                opaque_reason = "包装器选项无法解析"
            elif inner is not None:
                child_paths, child_unresolved = _path_arguments(inner[1:])
                children.append(
                    self._from_argv(
                        inner,
                        depth=depth + 1,
                        raw=" ".join(inner),
                        nested=(),
                        has_expansion=any(_has_dynamic(item) for item in inner),
                        inherited_paths=child_paths,
                        inherited_unresolved=child_unresolved,
                    )
                )

        paths, unresolved = _path_arguments(args)
        if inherited_paths:
            paths = list(inherited_paths)
        if executable in _PATH_COMMANDS and _has_relative_path(executable, args):
            path_unresolved = True
        subcommand = None
        subcommand_state = "none"
        if executable in {"docker", "systemctl", "ip"}:
            subcommand, subcommand_state = _parse_subcommand(args, executable)
        return CommandNode(
            raw=raw or " ".join(tokens),
            argv=tokens,
            executable=executable,
            subcommand=subcommand,
            subcommand_state=subcommand_state,
            flags=_split_flags(args, executable),
            paths=tuple(paths),
            path_unresolved=path_unresolved or unresolved,
            children=tuple(children),
            kind="opaque" if opaque_reason else "simple",
            opaque_reason=opaque_reason,
        )

    def _opaque(self, reason: str, raw: str) -> CommandNode:
        return CommandNode(
            raw=raw,
            argv=(),
            executable=None,
            subcommand=None,
            subcommand_state="none",
            flags=frozenset(),
            paths=(),
            path_unresolved=False,
            kind="opaque",
            opaque_reason=reason,
        )


def _unescape(value: str) -> str:
    result: list[str] = []
    index = 0
    while index < len(value):
        char = value[index]
        if char == "\\" and index + 1 < len(value):
            result.append(value[index + 1])
            index += 2
            continue
        result.append(char)
        index += 1
    return "".join(result)


def _has_dynamic(value: str) -> bool:
    return "$" in value or "`" in value or value.startswith("~")


def _shell_script(args: Sequence[str]) -> tuple[str | None, bool]:
    for index, item in enumerate(args):
        if item == "--":
            break
        if item.startswith("-") and not item.startswith("--") and "c" in item[1:]:
            if index + 1 >= len(args):
                return None, True
            script = args[index + 1]
            return script, _has_dynamic(script) or "<(" in script or ">(" in script
        if item in {"--command"}:
            if index + 1 >= len(args):
                return None, True
            script = args[index + 1]
            return script, _has_dynamic(script) or "<(" in script or ">(" in script
        if not item.startswith("-"):
            break
    return None, False


def _has_relative_path(executable: str, args: Sequence[str]) -> bool:
    if executable == "find":
        root = next((item for item in args if not item.startswith("-")), "")
        return bool(root) and not root.startswith(("/", "$", "~"))
    skip_first = executable in {"chmod", "chown"}
    for item in args:
        if not item or item.startswith("-"):
            continue
        if skip_first:
            skip_first = False
            continue
        if item.startswith(("/", "$", "~")):
            continue
        if "=" in item:
            value = item.split("=", 1)[1]
            if value.startswith(("/", "$", "~")):
                continue
            if executable == "dd" and item.split("=", 1)[0] == "of":
                return True
            continue
        return True
    return False


def _skip_options(
    args: Sequence[str],
    *,
    value_options: frozenset[str],
    boolean_options: frozenset[str] = frozenset(),
) -> int:
    index = 0
    while index < len(args):
        token = args[index]
        if token == "--":
            return index + 1
        if not token.startswith("-") or token == "-":
            return index
        option = token.split("=", 1)[0]
        if "=" in token:
            index += 1
            continue
        if option in value_options:
            index += 2
            continue
        if option in boolean_options or not token.startswith("--"):
            index += 1
            continue
        return -1
    return index


def _skip_checked(
    args: Sequence[str],
    *,
    value_options: frozenset[str],
    boolean_options: frozenset[str] = frozenset(),
) -> int | None:
    index = _skip_options(
        args, value_options=value_options, boolean_options=boolean_options
    )
    return None if index < 0 else index


_DOCKER_EXEC_READONLY = frozenset(
    {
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
        "top",
        "free",
        "uname",
        "hostname",
        "date",
        "id",
        "whoami",
        "env",
        "which",
        "echo",
        "printf",
        "test",
        "lsblk",
        "ss",
        "netstat",
        "journalctl",
    }
)


def _docker_exec_readonly(inner: Sequence[str]) -> bool:
    """容器内命令是否只读；写操作保持 ask，避免误放行删除/重启。"""
    if not inner:
        return False
    name = inner[0].rsplit("/", 1)[-1]
    args = [item.lower() for item in inner[1:8]]
    if name in _DOCKER_EXEC_READONLY:
        return True
    if name == "sed":
        return not any(item == "-i" or item.startswith("--in-place") for item in args)
    if name == "find":
        return not any(
            item in {"-exec", "-execdir", "-ok", "-okdir", "-delete"} for item in args
        )
    if name == "systemctl":
        return any(
            item
            in {
                "status",
                "is-active",
                "is-enabled",
                "list-units",
                "list-timers",
                "show",
                "cat",
            }
            for item in args
        )
    if name == "docker":
        return any(
            item in {"ps", "logs", "inspect", "images", "stats"} for item in args
        )
    return False


_DOCKER_EXEC_VALUE_FLAGS = frozenset(
    {"-u", "--user", "-w", "--workdir", "-e", "--env", "--env-file", "--detach-keys"}
)


def _docker_exec_inner(args: Sequence[str]) -> tuple[str, ...] | None:
    """docker exec 的容器内命令；定位不到时返回 None（按 opaque 处理）。"""
    lowered = [item.lower() for item in args[:3]]
    if "exec" not in lowered:
        return None
    rest = list(args[lowered.index("exec") + 1 :])
    index = 0
    while index < len(rest) and rest[index].startswith("-"):
        index += 2 if rest[index] in _DOCKER_EXEC_VALUE_FLAGS else 1
    if index + 1 >= len(rest):
        return None
    return tuple(rest[index + 1 :])


def _unwrap(executable: str, args: Sequence[str]) -> tuple[list[str] | None, str | None]:
    """返回内层 argv；无法可靠展开时返回 opaque 原因。"""
    if executable in {"sudo", "doas"}:
        if "-i" in args or "--login" in args or "-s" in args or "--shell" in args:
            return None, "sudo 交互式 Shell 无法静态分析"
        index = _skip_checked(
            args,
            value_options=_VALUE_OPTIONS["sudo"],
            boolean_options=frozenset(
                {
                    "-n",
                    "-E",
                    "-H",
                    "-k",
                    "-K",
                    "-S",
                    "-b",
                    "-e",
                    "-A",
                    "-v",
                    "-V",
                    "-l",
                    "--non-interactive",
                    "--preserve-env",
                    "--set-home",
                    "--reset-timestamp",
                    "--stdin",
                    "--background",
                    "--edit",
                    "--askpass",
                    "--validate",
                    "--list",
                    "--version",
                }
            ),
        )
        if index is None:
            return None, "sudo 选项无法解析"
        inner = list(args[index:])
        while inner and "=" in inner[0] and not inner[0].startswith("-"):
            inner.pop(0)
        return (inner, None) if inner else (None, "sudo 未指定命令")
    if executable == "env":
        index = 0
        while index < len(args):
            token = args[index]
            if token == "--":
                index += 1
                break
            if token in {"-u", "--unset", "-C", "--chdir"}:
                index += 2
                continue
            if token.startswith("--unset=") or token.startswith("--chdir="):
                index += 1
                continue
            if token in {"-i", "-0", "--ignore-environment", "--null"}:
                index += 1
                continue
            if "=" in token and not token.startswith("-"):
                index += 1
                continue
            break
        return (list(args[index:]), None) if args[index:] else (None, None)
    if executable == "command":
        index = _skip_checked(
            args,
            value_options=frozenset(),
            boolean_options=frozenset({"-p", "-v", "-V", "--"}),
        )
        if index is None:
            return None, "command 选项无法解析"
        if not args[index:] or any(item in {"-v", "-V"} for item in args[:index]):
            return None, None
        return list(args[index:]), None
    if executable == "nohup":
        index = _skip_checked(
            args,
            value_options=frozenset(),
            boolean_options=frozenset({"--"}),
        )
        if index is None:
            return None, "nohup 选项无法解析"
        return (list(args[index:]), None) if args[index:] else (None, None)
    if executable == "timeout":
        index = _skip_checked(
            args,
            value_options=_VALUE_OPTIONS["timeout"],
            boolean_options=frozenset(
                {"--foreground", "--preserve-status", "-v", "--verbose"}
            ),
        )
        if index is None:
            return None, "timeout 选项无法解析"
        if index >= len(args):
            return None, "timeout 缺少命令"
        index += 1
        return (list(args[index:]), None) if args[index:] else (None, None)
    if executable == "nice":
        index = 0
        while index < len(args) and args[index].startswith("-"):
            token = args[index]
            if token in {"-n", "--adjustment"}:
                index += 2
            elif token.startswith("--adjustment="):
                index += 1
            else:
                index += 1
        return (list(args[index:]), None) if args[index:] else (None, None)
    if executable == "ionice":
        if any(item in {"-p", "--pid"} for item in args):
            return None, None
        index = _skip_checked(
            args,
            value_options=_VALUE_OPTIONS["ionice"],
            boolean_options=frozenset({"-t", "-u", "-h", "--ignore", "--help"}),
        )
        if index is None:
            return None, "ionice 选项无法解析"
        return (list(args[index:]), None) if args[index:] else (None, None)
    if executable == "stdbuf":
        index = _skip_checked(
            args,
            value_options=_VALUE_OPTIONS["stdbuf"],
            boolean_options=frozenset({"-h", "--help", "--version"}),
        )
        if index is None:
            return None, "stdbuf 选项无法解析"
        return (list(args[index:]), None) if args[index:] else (None, None)
    if executable in {"flock", "watch", "script", "chrt", "taskset", "setsid"}:
        if executable == "watch":
            index = 0
            while index < len(args) and args[index].startswith("-"):
                if args[index] in {"-n", "--interval", "-d", "--differences"}:
                    index += 2
                else:
                    index += 1
            return (list(args[index:]), None) if args[index:] else (None, None)
        if executable == "script":
            for index, item in enumerate(args):
                if item in {"-c", "--command"} and index + 1 < len(args):
                    script = args[index + 1]
                    return (list(["sh", "-c", script]), None)
            return None, "script 未给出命令"
        if executable == "setsid":
            index = _skip_checked(
                args,
                value_options=frozenset(),
                boolean_options=frozenset({"-f", "--fork", "-w", "--wait", "-c", "--ctty"}),
            )
            if index is None:
                return None, "setsid 选项无法解析"
            return (list(args[index:]), None) if args[index:] else (None, None)
        if executable == "flock":
            index = 0
            if "-c" in args:
                pos = args.index("-c")
                if pos + 1 < len(args):
                    return (
                        list(["sh", "-c", args[pos + 1]]),
                        None,
                    )
                return None, "flock -c 缺少命令"
            index = _skip_checked(
                args,
                value_options=_VALUE_OPTIONS["flock"],
                boolean_options=frozenset(
                    {"-s", "--shared", "-x", "--exclusive", "-n", "--nb", "-u", "--unlock", "-o", "--close"}
                ),
            )
            if index is None:
                return None, "flock 选项无法解析"
            if index >= len(args):
                return None, None
            index += 1
            return (list(args[index:]), None) if args[index:] else (None, None)
        index = _skip_checked(
            args,
            value_options=_VALUE_OPTIONS.get(executable, frozenset()),
            boolean_options=frozenset(
                {"-f", "-r", "-o", "-a", "-p", "-t", "-u", "-h", "--help"}
            ),
        )
        if index is None:
            return None, f"{executable} 选项无法解析"
        return (list(args[index:]), None) if args[index:] else (None, None)
    if executable == "busybox":
        index = 0
        while index < len(args) and args[index].startswith("-"):
            index += 1
        if index >= len(args):
            return None, "busybox 未指定 applet"
        applet = args[index]
        if applet not in {
            "find",
            "grep",
            "sed",
            "rm",
            "mv",
            "cp",
            "cat",
            "sh",
            "ash",
            "wget",
            "tar",
            "chmod",
            "chown",
            "dd",
            "kill",
        }:
            return None, f"busybox applet 无法识别：{applet}"
        return [applet, *args[index + 1 :]], None
    if executable == "xargs":
        index = 0
        while index < len(args):
            token = args[index]
            if token == "--":
                index += 1
                break
            if not token.startswith("-"):
                break
            option = token.split("=", 1)[0]
            if option in _XARGS_VALUE_OPTIONS:
                index += 2 if "=" not in token else 1
                continue
            index += 1
        return (list(args[index:]), None) if args[index:] else (None, None)
        return None, None
    return None, None


def _find_children(
    builder: _Builder,
    executable: str,
    args: Sequence[str],
    paths: Sequence[str],
    depth: int,
) -> list[CommandNode]:
    if executable != "find":
        return []
    blocks: list[list[str]] = []
    index = 0
    while index < len(args):
        token = args[index]
        if token in {"-exec", "-execdir", "-ok", "-okdir"}:
            inner: list[str] = []
            index += 1
            while index < len(args) and args[index] not in {";", "+"}:
                inner.append(args[index])
                index += 1
            if index >= len(args):
                return [builder._opaque("find -exec 缺少终止符", " ".join(args))]
            if inner:
                blocks.append(inner)
            index += 1
            continue
        index += 1
    children: list[CommandNode] = []
    for inner in blocks:
        children.append(
            builder._from_argv(
                inner,
                depth=depth + 1,
                raw=" ".join(inner),
                inherited_paths=paths,
                inherited_unresolved="{}" in inner,
            )
        )
    return children


def has_bash_only(command: str) -> bool:
    tree = _PARSER.parse(command.encode("utf-8", "replace"))
    return _has_bash_only(tree.root_node)


def parse_shell(command: str, *, dialect: str = "bash") -> ParsedCommand:
    started = time.perf_counter()
    data = command.encode("utf-8", "replace")
    normalized = command.strip()
    if not normalized or len(data) > MAX_COMMAND_LENGTH:
        return ParsedCommand(
            status="invalid",
            nodes=(),
            diagnostics=(
                ("命令为空",)
                if not normalized
                else (f"命令超过 {MAX_COMMAND_LENGTH} 字符",)
            ),
            normalized=normalized[:MAX_COMMAND_LENGTH],
            fingerprint=_fingerprint(
                normalized, "run_shell", None, None, (), parser_version=SHELL_PARSER_VERSION
            ),
            parser_version=SHELL_PARSER_VERSION,
        )
    tree = _PARSER.parse(data)
    root = tree.root_node
    invalid_nodes = [
        node.type
        for node in _walk(root)
        if node.type == "ERROR" or node.is_missing
    ]
    if root.has_error or invalid_nodes:
        return ParsedCommand(
            status="invalid",
            nodes=(),
            diagnostics=("Shell 语法错误：" + "、".join(invalid_nodes or ["ERROR"]),),
            normalized=normalized,
            fingerprint=_fingerprint(
                normalized, "run_shell", None, None, (), parser_version=SHELL_PARSER_VERSION
            ),
            parser_version=SHELL_PARSER_VERSION,
        )
    if dialect == "sh" and _has_bash_only(root):
        return ParsedCommand(
            status="unresolved",
            nodes=(),
            diagnostics=("命令包含 bash 专有语法，不能用 sh 解释",),
            normalized=normalized,
            fingerprint=_fingerprint(
                normalized, "run_shell", None, None, (), parser_version=SHELL_PARSER_VERSION
            ),
            parser_version=SHELL_PARSER_VERSION,
        )
    builder = _Builder(data)
    try:
        nodes = builder.visit_all(root)
        if executable_find_missing(nodes):
            nodes = _attach_find_children(builder, nodes)
    except _LimitExceeded as exc:
        return ParsedCommand(
            status="invalid",
            nodes=(),
            diagnostics=(str(exc),),
            normalized=normalized,
            fingerprint=_fingerprint(
                normalized, "run_shell", None, None, (), parser_version=SHELL_PARSER_VERSION
            ),
            parser_version=SHELL_PARSER_VERSION,
        )
    elapsed_ms = (time.perf_counter() - started) * 1000
    if elapsed_ms > MAX_PARSE_MS:
        return ParsedCommand(
            status="invalid",
            nodes=(),
            diagnostics=(f"策略解析超时（{elapsed_ms:.0f} ms）",),
            normalized=normalized,
            fingerprint=_fingerprint(
                normalized, "run_shell", None, None, (), parser_version=SHELL_PARSER_VERSION
            ),
            parser_version=SHELL_PARSER_VERSION,
        )
    all_nodes = list(_iter_nodes(nodes))
    status = "parsed"
    if any(node.opaque_reason for node in all_nodes):
        status = "unresolved"
    elif any(node.path_unresolved for node in all_nodes):
        status = "partial"
    diagnostics = tuple(
        node.opaque_reason for node in all_nodes if node.opaque_reason
    )
    if status == "partial" and not diagnostics:
        diagnostics = ("存在无法静态确认的路径或变量",)
    return ParsedCommand(
        status=status,
        nodes=tuple(nodes),
        diagnostics=diagnostics,
        normalized=normalized,
        fingerprint=_fingerprint(
            normalized,
            "run_shell",
            None,
            None,
            nodes,
            parser_version=SHELL_PARSER_VERSION,
        ),
        parser_version=SHELL_PARSER_VERSION,
    )


def _iter_nodes(nodes: Sequence[CommandNode]):
    for node in nodes:
        yield node
        yield from _iter_nodes(node.children)


def executable_find_missing(nodes: Sequence[CommandNode]) -> bool:
    return any(node.executable == "find" for node in _iter_nodes(nodes))


def _attach_find_children(
    builder: _Builder, nodes: Sequence[CommandNode]
) -> list[CommandNode]:
    result: list[CommandNode] = []
    for node in nodes:
        node = dataclasses.replace(node, children=_attach_find_children(builder, node.children))
        if node.executable == "find":
            extra = _find_children(builder, "find", node.argv[1:], node.paths, 1)
            node = dataclasses.replace(node, children=(*node.children, *extra))
        result.append(node)
    return result
