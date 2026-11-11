"""确定性只读命令证明。

这里只回答“能否证明这条命令不会改变外部世界”，不负责规则匹配。
证明失败时返回 False，由上层继续走审批；它不是安全边界，只是降噪层。
"""

from __future__ import annotations

import ast
import re
import shlex
from dataclasses import dataclass
from typing import Any, Sequence

import tree_sitter_bash
from tree_sitter import Language, Node, Parser

from core.shell_safety import is_sensitive_path

_PARSER = Parser(Language(tree_sitter_bash.language()))

_MAX_LENGTH = 8000
_MAX_NODES = 512
_MAX_DEPTH = 16

_IGNORED_NODES = frozenset(
    {
        "comment",
        "word",
        "number",
        "simple_expansion",
        "expansion",
        "arithmetic_expansion",
        "string_content",
        "raw_string",
        "ansi_c_string",
        "string",
        "concatenation",
        "variable_name",
        "file_descriptor",
        "test_command",
        "unary_expression",
        "binary_expression",
        "parenthesized_expression",
        "negated_command",
    }
)
_REJECTED_NODES = frozenset(
    {
        "function_definition",
        "heredoc_redirect",
        "heredoc_body",
        "process_substitution",
    }
)

_SIMPLE_READONLY = frozenset(
    {
        "awk",
        "basename",
        "cat",
        "cd",
        "cmp",
        "column",
        "comm",
        "cut",
        "date",
        "df",
        "diff",
        "dirname",
        "du",
        "echo",
        "egrep",
        "fgrep",
        "file",
        "find",
        "free",
        "getconf",
        "grep",
        "head",
        "hostname",
        "id",
        "iostat",
        "join",
        "jq",
        "journalctl",
        "locale",
        "ls",
        "lsblk",
        "lscpu",
        "lsmod",
        "md5sum",
        "mpstat",
        "netstat",
        "nproc",
        "paste",
        "printf",
        "ps",
        "pwd",
        "read",
        "readlink",
        "realpath",
        "sed",
        "sha1sum",
        "sha256sum",
        "sha512sum",
        "sleep",
        "sort",
        "ss",
        "stat",
        "tail",
        "test",
        "top",
        "tr",
        "tree",
        "true",
        "false",
        "uname",
        "uniq",
        "uptime",
        "vmstat",
        "wc",
        "whereis",
        "which",
        "whoami",
    }
)
_WRAPPER_EXECUTABLES = frozenset(
    {
        "command",
        "env",
        "flock",
        "nice",
        "nohup",
        "ionice",
        "stdbuf",
        "timeout",
    }
)
_SHELL_EXECUTABLES = frozenset({"bash", "sh", "zsh", "dash", "ksh"})
_DOCKER_READONLY = frozenset(
    {
        "diff",
        "history",
        "images",
        "info",
        "inspect",
        "logs",
        "port",
        "ps",
        "stats",
        "top",
        "version",
    }
)
_DOCKER_COMPOSE_READONLY = frozenset(
    {"config", "images", "logs", "ps", "top", "version"}
)
_SYSTEMCTL_READONLY = frozenset(
    {
        "cat",
        "is-active",
        "is-enabled",
        "is-failed",
        "list-sockets",
        "list-timers",
        "list-units",
        "show",
        "status",
    }
)
_KUBECTL_READONLY = frozenset(
    {
        "api-resources",
        "api-versions",
        "describe",
        "explain",
        "get",
        "logs",
        "top",
        "version",
    }
)
_OCI_WRITE_WORDS = frozenset(
    {
        "action",
        "add",
        "attach",
        "bulk",
        "cancel",
        "change",
        "copy",
        "create",
        "delete",
        "detach",
        "disable",
        "enable",
        "import",
        "launch",
        "move",
        "remove",
        "restart",
        "resume",
        "start",
        "stop",
        "terminate",
        "update",
        "upgrade",
    }
)
_OCI_READ_WORDS = frozenset(
    {
        "describe",
        "get",
        "inspect",
        "list",
        "list-availability-domains",
        "list-regions",
        "search",
        "show",
        "usage-api",
        "usage-summary",
        "usageapi",
        "request-summarized-usages",
    }
)
_GIT_READONLY = frozenset(
    {
        "blame",
        "branch",
        "diff",
        "log",
        "ls-files",
        "ls-remote",
        "remote",
        "rev-parse",
        "show",
        "status",
    }
)
_SQL_READ_WORDS = (
    "select",
    "show",
    "describe",
    "desc",
    "explain",
    "with",
    "use",
)
_SQL_WRITE_WORDS = (
    "insert",
    "update",
    "delete",
    "drop",
    "alter",
    "create",
    "truncate",
    "grant",
    "revoke",
    "call",
    "load",
    "outfile",
    "dumpfile",
    "replace",
    "set",
)
_SSH_SAFE_OPTION_KEYS = frozenset(
    {
        "batchmode",
        "connecttimeout",
        "connectionattempts",
        "identitiesonly",
        "identityfile",
        "loglevel",
        "port",
        "serveralivecountmax",
        "serveraliveinterval",
        "stricthostkeychecking",
        "tcpkeepalive",
        "userknownhostsfile",
    }
)
_SSH_BOOLEAN_OPTIONS = frozenset(
    {"-4", "-6", "-C", "-n", "-q", "-T", "-v", "-x"}
)
_SSH_VALUE_OPTIONS = frozenset({"-i", "-l", "-o", "-p"})
_PYTHON_ALLOWED_MODULES = frozenset(
    {
        "collections",
        "csv",
        "datetime",
        "itertools",
        "json",
        "math",
        "oci",
        "re",
        "statistics",
        "sys",
        "tomllib",
        "typing",
    }
)
_PYTHON_DANGEROUS_NAMES = frozenset(
    {
        "__import__",
        "breakpoint",
        "compile",
        "delattr",
        "eval",
        "exec",
        "getattr",
        "globals",
        "input",
        "locals",
        "setattr",
        "vars",
    }
)
_PYTHON_DANGEROUS_ATTRS = frozenset(
    {
        "action",
        "check_call",
        "check_output",
        "chmod",
        "chown",
        "connect",
        "dump",
        "kill",
        "makedirs",
        "mkdir",
        "popen",
        "remove",
        "removedirs",
        "rename",
        "renames",
        "rmdir",
        "run",
        "send",
        "sendall",
        "spawn",
        "system",
        "unlink",
        "write",
        "write_bytes",
        "write_text",
        "writelines",
    }
)


_PYTHON_DANGEROUS_ATTR_PARTS = (
    "attach_",
    "change_",
    "copy_",
    "create_",
    "delete_",
    "detach_",
    "launch_",
    "move_",
    "patch_",
    "post_",
    "put_",
    "reboot_",
    "remove_",
    "rename_",
    "resize_",
    "resume_",
    "start_",
    "stop_",
    "terminate_",
    "update_",
)


class _BudgetExceeded(Exception):
    pass


@dataclass
class _Context:
    allowed_hosts: frozenset[str]
    skill_permissions: tuple[Any, ...] = ()
    nodes: int = 0
    depth: int = 0


def allowed_ssh_hosts(settings: Any) -> frozenset[str]:
    hosts: set[str] = set()
    for item in getattr(settings, "target_hosts", ()) or ():
        hosts.add(str(item).strip().lower())
    for target in getattr(settings, "server_targets", ()) or ():
        for value in (
            getattr(target, "alias", None),
            getattr(target, "address", None),
            getattr(target, "config_alias", None),
        ):
            if value:
                hosts.add(str(value).strip().lower())
    hosts.discard("")
    return frozenset(hosts)


def readonly_shell_command_deep(
    command: str,
    *,
    allowed_hosts: Sequence[str] | None = None,
    skill_permissions: Sequence[Any] = (),
) -> bool:
    """用 Shell 语法树证明命令只读；证明不了就返回 False。"""
    text = str(command or "").strip()
    if not text or len(text) > _MAX_LENGTH:
        return False
    tree = _PARSER.parse(text.encode("utf-8", "replace"))
    context = _Context(
        allowed_hosts=frozenset(
            str(item).strip().lower() for item in (allowed_hosts or ()) if str(item)
        ),
        skill_permissions=tuple(skill_permissions or ()),
    )
    try:
        return _prove_node(tree.root_node, text.encode("utf-8", "replace"), context, 0)
    except (_BudgetExceeded, RecursionError):
        return False


def _prove_node(node: Node, source: bytes, context: _Context, depth: int) -> bool:
    context.nodes += 1
    if context.nodes > _MAX_NODES or depth > _MAX_DEPTH:
        raise _BudgetExceeded
    node_type = node.type
    if node_type in _IGNORED_NODES:
        return True
    if node_type in _REJECTED_NODES:
        return False
    if node_type == "command":
        return _prove_command(node, source, context, depth)
    if node_type == "redirected_statement":
        return _prove_redirected(node, source, context, depth)
    if node_type == "declaration_command":
        return _prove_declaration(node, source, context, depth)
    if node_type == "variable_assignment":
        return _prove_assignments(node, source, context, depth)
    if node_type in {"command_substitution", "subshell"}:
        return all(
            _prove_node(child, source, context, depth + 1)
            for child in node.children
            if child.is_named
        )
    if node_type in {"file_redirect", "herestring_redirect"}:
        return _redirect_safe(node, source, require_read=True)
    # 复合语句（循环/条件/case/列表/管道等）逐个检查子语句
    for child in node.children:
        if child.is_named and not _prove_node(
            child, source, context, depth + 1
        ):
            return False
    return True


def _prove_assignments(
    node: Node, source: bytes, context: _Context, depth: int
) -> bool:
    for child in node.children:
        if not child.is_named:
            continue
        if child.type in {"command_substitution", "process_substitution"} and not _prove_node(
            child, source, context, depth + 1
        ):
            return False
        if child.type == "concatenation" and not _prove_node(
            child, source, context, depth + 1
        ):
            return False
    return True


def _prove_declaration(
    node: Node, source: bytes, context: _Context, depth: int
) -> bool:
    export = any(
        child.type == "export" for child in node.children if not child.is_named
    )
    if not export:
        return False
    return all(
        _prove_assignments(child, source, context, depth)
        for child in node.children
        if child.is_named
    )


def _prove_redirected(
    node: Node, source: bytes, context: _Context, depth: int
) -> bool:
    body = node.child_by_field_name("body")
    if body is None or not _prove_node(body, source, context, depth + 1):
        return False
    for child in node.children:
        if child.type in {"file_redirect", "heredoc_redirect", "herestring_redirect"}:
            if not _redirect_safe(child, source, require_read=False):
                return False
    return True


def _redirect_safe(node: Node, source: bytes, *, require_read: bool) -> bool:
    if node.type == "heredoc_redirect":
        return False
    if node.type == "herestring_redirect":
        return True
    operator = next((child.type for child in node.children if not child.is_named), "")
    raw = _text(source, node).strip()
    if re.fullmatch(r"\d?>&\d", raw) or raw in {">&2", ">&1"}:
        return True
    if operator.startswith("<"):
        return True
    if not operator:
        return False
    destination = node.child_by_field_name("destination")
    target = _text(source, destination).strip() if destination is not None else ""
    if target in {"/dev/null", "/dev/stdout", "/dev/stderr", "&1", "&2"}:
        return True
    return False


def _prove_command(
    node: Node, source: bytes, context: _Context, depth: int
) -> bool:
    argv: list[str] = []
    for child in node.children:
        if not child.is_named:
            continue
        if child.type in {"file_redirect", "heredoc_redirect", "herestring_redirect"}:
            if not _redirect_safe(child, source, require_read=False):
                return False
            continue
        if child.type == "variable_assignment":
            if not _prove_assignments(child, source, context, depth + 1):
                return False
            continue
        if child.type in {"command_substitution", "process_substitution"}:
            if not _prove_node(child, source, context, depth + 1):
                return False
            argv.append(_value_text(child, source))
            continue
        argv.append(_value_text(child, source))
    return _prove_argv(argv, context, depth)


def _value_text(node: Node, source: bytes) -> str:
    raw = _text(source, node)
    if node.type == "string" and len(raw) >= 2 and raw[0] == '"' and raw[-1] == '"':
        try:
            parts = shlex.split(raw)
            if len(parts) == 1:
                return parts[0]
        except ValueError:
            pass
        return raw[1:-1].replace('\\"', '"').replace("\\\\", "\\")
    if node.type in {"raw_string", "ansi_c_string"} and len(raw) >= 2:
        if raw[0] in "'\"" and raw[-1] == raw[0]:
            return raw[1:-1]
    if node.type == "concatenation":
        return "".join(
            _value_text(child, source) for child in node.children if child.is_named
        )
    if node.type in {
        "simple_expansion",
        "expansion",
        "command_substitution",
        "process_substitution",
        "arithmetic_expansion",
    }:
        return raw
    return raw


def _text(source: bytes, node: Node) -> str:
    return source[node.start_byte : node.end_byte].decode("utf-8", "replace")


def _prove_argv(argv: Sequence[str], context: _Context, depth: int) -> bool:
    if not argv or depth > _MAX_DEPTH:
        return False
    executable = argv[0].rsplit("/", 1)[-1].lower()
    args = [str(item) for item in argv[1:]]
    if _has_sensitive_path([argv[0], *args]):
        return False

    # 技能 manifest 声明的 CLI 只读命令面；未声明的命令继续走内置证明。
    for policy in context.skill_permissions:
        try:
            if policy.allows(argv):
                return True
        except Exception:
            continue

    if executable in {"sudo", "doas"}:
        return _prove_privileged(executable, args, context, depth)
    if executable == "env":
        return _prove_argv(_strip_env(args), context, depth + 1)
    if executable == "command":
        return _prove_command_wrapper(args, context, depth)
    if executable in _WRAPPER_EXECUTABLES:
        return _prove_wrapper(executable, args, context, depth)
    if executable in _SHELL_EXECUTABLES:
        return _prove_shell(args, context, depth)
    if executable == "ssh":
        return _prove_ssh(args, context, depth)
    if executable == "docker":
        return _prove_docker(args, context, depth)
    if executable == "systemctl":
        return _prove_systemctl(args)
    if executable == "kubectl":
        return _prove_kubectl(args)
    if executable == "oci":
        return _prove_oci(args)
    if executable == "curl":
        return _prove_curl(args)
    if executable in {"mysql", "mariadb", "psql"}:
        return _prove_sql(executable, args)
    if executable == "crontab":
        return args == ["-l"] or set(args) <= {"-l", "-u"} and "-l" in args
    if executable == "git":
        return _prove_git(args)
    if executable in {"python", "python3"}:
        return _prove_python(args)
    if executable == "service":
        return "status" in args or "--status-all" in args
    if executable == "iptables":
        return any(item in {"-L", "-S", "--list", "--list-rules"} for item in args)
    if executable == "ufw":
        return args[:1] == ["status"]
    if executable == "nft":
        return args[:1] == ["list"]
    if executable not in _SIMPLE_READONLY:
        return False
    if executable == "find":
        return not any(
            item in {"-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf", "-fls"}
            for item in args
        )
    if executable == "sed":
        if any(item == "-i" or item.startswith("--in-place") for item in args):
            return False
        scripts = [item for item in args if not item.startswith("-")]
        if any(
            re.search(r"(^|[;}\s])\d*[wW]\s+\S", item) for item in scripts
        ):
            return False
    if executable == "awk":
        joined = " ".join(args).lower()
        if any(
            marker in joined
            for marker in ("system(", "print >", "printf >", "| getline")
        ) or re.search(r"\b(print|printf)\b[^;\n]*>", joined):
            return False
    if executable == "journalctl":
        return not any(
            item.startswith(("--vacuum", "--rotate", "--flush")) for item in args
        )
    return True


def _prove_privileged(
    executable: str, args: list[str], context: _Context, depth: int
) -> bool:
    non_interactive = any(
        item in {"-n", "--non-interactive"} for item in args
    )
    if not non_interactive:
        return False
    index = 0
    while index < len(args):
        item = args[index]
        if item in {"-n", "--non-interactive", "-H", "--set-home", "-E", "--preserve-env"}:
            index += 1
            continue
        if item in {"-u", "--user", "-g", "--group"}:
            index += 2
            continue
        if item.startswith("-"):
            return False
        break
    inner = args[index:]
    return bool(inner) and _prove_argv(inner, context, depth + 1)


def _strip_env(args: list[str]) -> list[str]:
    index = 0
    while index < len(args):
        item = args[index]
        if item in {"-i", "--ignore-environment", "-0", "--null"}:
            index += 1
            continue
        if item in {"-u", "--unset", "-C", "--chdir"}:
            index += 2
            continue
        if "=" in item and not item.startswith("-"):
            index += 1
            continue
        if item == "--":
            index += 1
        break
    return args[index:]


def _prove_command_wrapper(
    args: list[str], context: _Context, depth: int
) -> bool:
    index = 0
    while index < len(args) and args[index] in {"-p", "--"}:
        index += 1
    inner = args[index:]
    return bool(inner) and _prove_argv(inner, context, depth + 1)


def _prove_wrapper(
    executable: str, args: list[str], context: _Context, depth: int
) -> bool:
    index = 0
    value_options = {"-s", "--signal", "-k", "--kill-after", "-n", "--adjustment"}
    while index < len(args):
        item = args[index]
        if item in {"-p", "--"}:
            index += 1
            continue
        if item.startswith("--") and "=" in item:
            index += 1
            continue
        if item in value_options:
            index += 2
            continue
        if item.startswith("-"):
            return False
        break
    inner = args[index:]
    if executable == "timeout" and inner and re.fullmatch(
        r"\d+(?:\.\d+)?[smhd]?", inner[0]
    ):
        inner = inner[1:]
    if executable == "flock" and inner:
        # flock [选项] 锁文件 命令
        inner = inner[1:]
    return bool(inner) and _prove_argv(inner, context, depth + 1)


def _prove_shell(args: list[str], context: _Context, depth: int) -> bool:
    script: str | None = None
    index = 0
    while index < len(args):
        item = args[index]
        if item in {"-c", "--command"}:
            if index + 1 >= len(args):
                return False
            script = args[index + 1]
            break
        if item in {"-n", "-e", "-x", "-u"}:
            index += 1
            continue
        return False
    if not script or "$(" in script or "`" in script:
        return False
    return readonly_shell_command_deep(
        script, allowed_hosts=context.allowed_hosts
    )


def _prove_ssh(args: list[str], context: _Context, depth: int) -> bool:
    if not context.allowed_hosts:
        return False
    index = 0
    host: str | None = None
    while index < len(args):
        item = args[index]
        if item in _SSH_BOOLEAN_OPTIONS:
            index += 1
            continue
        if item in _SSH_VALUE_OPTIONS:
            if index + 1 >= len(args):
                return False
            value = args[index + 1]
            if item == "-o" and not _ssh_option_safe(value):
                return False
            index += 2
            continue
        if item.startswith("-"):
            return False
        host = item
        index += 1
        break
    if not host:
        return False
    host_name = host.rsplit("@", 1)[-1].lower()
    if host.lower() not in context.allowed_hosts and host_name not in context.allowed_hosts:
        return False
    remote = args[index:]
    if not remote:
        return False
    return readonly_shell_command_deep(
        " ".join(remote), allowed_hosts=context.allowed_hosts
    )


def _ssh_option_safe(option: str) -> bool:
    key = option.split("=", 1)[0].strip().lower()
    return key in _SSH_SAFE_OPTION_KEYS


def _prove_docker(args: list[str], context: _Context, depth: int) -> bool:
    if not args:
        return False
    if args[0] in {"--version", "-v", "version"}:
        return True
    if args[0].startswith("-"):
        return False
    subcommand = args[0]
    rest = args[1:]
    if subcommand in _DOCKER_READONLY:
        if subcommand == "stats" and not any(
            item in {"--no-stream", "--no-trunc"} for item in rest
        ):
            return False
        return True
    if subcommand == "compose":
        if not rest or rest[0].startswith("-"):
            return False
        return rest[0] in _DOCKER_COMPOSE_READONLY
    if subcommand != "exec":
        return False
    inner = _docker_exec_inner(rest)
    if inner is None:
        return False
    return _prove_argv(inner, context, depth + 1)


def _docker_exec_inner(args: list[str]) -> list[str] | None:
    index = 0
    while index < len(args):
        item = args[index]
        if item in {"-i", "-t", "-it", "-ti", "-d", "--detach", "--privileged"}:
            return None
        if item in {"-u", "--user", "-w", "--workdir", "-e", "--env", "--env-file", "--detach-keys"}:
            index += 2
            continue
        if item.startswith("-"):
            return None
        break
    if index >= len(args):
        return None
    container = args[index]
    if not container or container.startswith("-"):
        return None
    inner = args[index + 1 :]
    return inner or None


def _prove_systemctl(args: list[str]) -> bool:
    for item in args:
        if item.startswith("-"):
            continue
        return item in _SYSTEMCTL_READONLY
    return False


def _prove_kubectl(args: list[str]) -> bool:
    for item in args:
        if item.startswith("-"):
            continue
        return item in _KUBECTL_READONLY
    return False


def _prove_oci(args: list[str]) -> bool:
    if any(item in {"--version", "--help", "-h", "-v"} for item in args):
        return True
    words = [item.lower() for item in args if not item.startswith("-")]
    if any(item in _OCI_WRITE_WORDS for item in words):
        return False
    return any(item in _OCI_READ_WORDS for item in words)


def _prove_curl(args: list[str]) -> bool:
    unsafe = {
        "-d",
        "--data",
        "--data-ascii",
        "--data-binary",
        "--data-raw",
        "--data-urlencode",
        "-F",
        "--form",
        "-T",
        "--upload-file",
        "-o",
        "--output",
        "-O",
        "--remote-name",
        "-c",
        "--cookie-jar",
        "-K",
        "--config",
        "--post301",
        "--post302",
        "--post303",
    }
    index = 0
    while index < len(args):
        item = args[index]
        if item in {"-o", "--output"}:
            if index + 1 < len(args) and args[index + 1] == "/dev/null":
                index += 2
                continue
            return False
        if item in unsafe:
            return False
        if item == "-X" or item == "--request":
            if index + 1 >= len(args):
                return False
            if args[index + 1].upper() not in {"GET", "HEAD"}:
                return False
            index += 2
            continue
        if item.startswith("-X") and len(item) > 2:
            if item[2:].upper() not in {"GET", "HEAD"}:
                return False
        if item.startswith("--request="):
            if item.split("=", 1)[1].upper() not in {"GET", "HEAD"}:
                return False
        index += 1
    return True


def _prove_sql(executable: str, args: list[str]) -> bool:
    statement = ""
    index = 0
    while index < len(args):
        item = args[index]
        if item in {"-e", "--execute", "-c", "--command"}:
            if index + 1 >= len(args):
                return False
            statement = args[index + 1]
            break
        if item in {"-u", "--user", "-p", "--password", "-h", "--host", "-P", "--port", "-D", "--database"}:
            index += 2
            continue
        if item.startswith("-") and not item.startswith("--"):
            combined = item[1:]
            if executable == "psql" and "c" in combined and index + 1 < len(args):
                statement = args[index + 1]
                break
            if executable in {"mysql", "mariadb"} and "e" in combined and index + 1 < len(args):
                statement = args[index + 1]
                break
            index += 1
            continue
        if item.startswith("-"):
            index += 1
            continue
        index += 1
    if not statement:
        return False
    lowered = statement.strip().lower()
    if any(lowered.startswith(word) for word in _SQL_READ_WORDS):
        return not any(word in lowered for word in _SQL_WRITE_WORDS)
    return False


def _prove_git(args: list[str]) -> bool:
    subcommand = next((item for item in args if not item.startswith("-")), "")
    if subcommand not in _GIT_READONLY:
        return False
    if subcommand == "branch":
        return not any(
            item.startswith(("-d", "-D", "-m", "-M", "--delete", "--move"))
            for item in args
        )
    if subcommand == "remote":
        return not args or all(
            item in {"-v", "--verbose"} for item in args[1:]
        )
    return True


def _prove_python(args: list[str]) -> bool:
    if len(args) < 2 or args[0] != "-c":
        return False
    script = args[1]
    try:
        tree = ast.parse(script)
    except (SyntaxError, ValueError):
        return False
    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            modules = (
                [alias.name.split(".", 1)[0] for alias in node.names]
                if isinstance(node, ast.Import)
                else [(node.module or "").split(".", 1)[0]]
            )
            if any(module not in _PYTHON_ALLOWED_MODULES for module in modules):
                return False
        if isinstance(node, ast.Attribute):
            attr = node.attr.lower()
            if attr.startswith("__") and attr not in {
                "__file__",
                "__name__",
                "__version__",
            }:
                return False
            if attr in _PYTHON_DANGEROUS_ATTRS:
                return False
            if any(attr.startswith(part) for part in _PYTHON_DANGEROUS_ATTR_PARTS):
                return False
        if isinstance(node, ast.Name) and node.id in _PYTHON_DANGEROUS_NAMES:
            return False
        if isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name) and node.func.id == "open":
                if not _python_open_readonly(node):
                    return False
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            if is_sensitive_path(node.value):
                return False
    return True


def _python_open_readonly(node: ast.Call) -> bool:
    mode: Any = None
    if len(node.args) >= 2:
        mode = node.args[1]
    for keyword in node.keywords:
        if keyword.arg == "mode":
            mode = keyword.value
    if mode is None:
        return True
    if isinstance(mode, ast.Constant) and isinstance(mode.value, str):
        return not any(flag in mode.value for flag in "wax+")
    return False


def _has_sensitive_path(values: Sequence[str]) -> bool:
    for value in values:
        text = str(value).strip()
        if not text or "://" in text:
            continue
        if not any(marker in text for marker in ("/", "~", ".")):
            continue
        if is_sensitive_path(text):
            return True
    return False
