"""命令执行策略：解析结果、规则匹配、统一决策与命令指纹。

本模块不执行 SSH、不写数据库、不创建审批；调用方负责把决策落到审批/事件/审计。
"""

from __future__ import annotations

import fnmatch
import hashlib
import json
import posixpath
import shlex
from dataclasses import dataclass, field, replace
from typing import Any, Literal, Mapping, Sequence

from core.redaction import redact_text

SHELL_TOOLS = frozenset({"run_command", "run_shell"})
STRUCTURED_FAMILIES: dict[str, dict[str, Any]] = {
    "service": {
        "tools": frozenset({"restart_service"}),
        "matchers": frozenset({"services"}),
    },
    "docker": {
        "tools": frozenset({"docker_ps", "docker_logs", "docker_container_action"}),
        "matchers": frozenset({"containers"}),
    },
    "kubernetes": {
        "tools": frozenset(
            {"k8s_get", "k8s_logs", "k8s_rollout", "k8s_delete_pod"}
        ),
        "matchers": frozenset({"kinds", "namespaces", "names"}),
    },
}
STRUCTURED_TOOLS = frozenset(
    tool for spec in STRUCTURED_FAMILIES.values() for tool in spec["tools"]
)
POLICY_TOOLS = SHELL_TOOLS | STRUCTURED_TOOLS
PARSER_VERSION = "phase1-simple"
STRUCTURED_PARSER_VERSION = "structured-2"
SYSTEM_RULE_SOURCE = "system"
MATCHER_FIELDS = frozenset(
    {
        "executables",
        "subcommands",
        "flags_any",
        "flags_all",
        "path_prefixes",
        "redirect_prefixes",
        "path_match",
        "services",
        "containers",
        "kinds",
        "namespaces",
        "names",
    }
)
STRUCTURED_MATCHER_FIELDS = frozenset(
    {"services", "containers", "kinds", "namespaces", "names"}
)
PATH_MATCH_MODES = frozenset({"within", "within_or_ancestor"})

# 具有专属子命令/选项语法的可执行文件；规则对这些程序才允许使用 flags/subcommands
SYNTAX_EXECUTABLES = frozenset(
    {
        "rm",
        "find",
        "docker",
        "systemctl",
        "chmod",
        "chown",
        "mv",
        "dd",
        "kill",
        "iptables",
        "nft",
        "ufw",
        "truncate",
        "tee",
        "sed",
        "ip",
        "journalctl",
    }
)
_SUBCOMMAND_EXECUTABLES = frozenset({"docker", "systemctl", "ip"})
_OPTIONS_WITH_VALUE = {
    "docker": frozenset(
        {"--context", "-H", "--host", "--config", "-c", "-l", "--log-level"}
    ),
    "systemctl": frozenset(
        {
            "-H",
            "--host",
            "-M",
            "--machine",
            "-n",
            "--lines",
            "-o",
            "--output",
            "-t",
            "--type",
            "-p",
            "--property",
            "--state",
            "--root",
            "--signal",
            "-s",
        }
    ),
    "ip": frozenset(
        {"-n", "-netns", "-f", "-family", "-l", "-loops", "-b", "-batch", "-rc"}
    ),
}
_SHORT_FLAG_CLUSTERS = frozenset(
    {"rm", "chmod", "chown", "cp", "mv", "ln", "tar", "find", "ps", "ss"}
)
_BOOLEAN_OPTIONS = {
    "docker": frozenset(
        {"--debug", "-D", "--tls", "--tlsverify", "--help", "-h", "--version", "-v"}
    ),
    "systemctl": frozenset(
        {
            "--no-pager",
            "--no-legend",
            "--no-block",
            "--no-reload",
            "--no-ask-password",
            "--plain",
            "--all",
            "-a",
            "--quiet",
            "-q",
            "--full",
            "-l",
            "--now",
            "--force",
            "-f",
            "--user",
            "--system",
            "--global",
            "--dry-run",
        }
    ),
    "ip": frozenset(
        {"-br", "-brief", "-s", "-stats", "-d", "-details", "-j", "-json", "-p", "-pretty"}
    ),
}

_CRITICAL_ROOTS = frozenset(
    {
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
)
_SYSTEM_ROOTS = _CRITICAL_ROOTS - {"/"}
_WILDCARD_TARGETS = frozenset({"*", "/*", ".", "..", "~", "$home", "${home}"})
_SENSITIVE_EXACT_PATHS = frozenset(
    {"/etc/shadow", "/etc/gshadow", "/etc/sudoers", "/etc/sudoers.d"}
)
_SENSITIVE_NAME_PATTERNS = (    ".env",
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
_CRITICAL_WRITE_ROOTS = frozenset(
    {"/etc", "/boot", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/root", "/dev", "/proc", "/sys"}
)
_SAFE_WRITE_TARGETS = frozenset(
    {"/dev/null", "/dev/stdout", "/dev/stderr", "/dev/zero", "/dev/random", "/dev/urandom"}
)
_K8S_SYSTEM_NAMESPACES = frozenset(
    {"kube-system", "kube-public", "kube-node-lease"}
)
_CRITICAL_SERVICES = frozenset(
    {
        "ssh",
        "sshd",
        "network",
        "systemd-networkd",
        "systemd-resolved",
        "firewalld",
        "iptables",
        "docker",
        "containerd",
        "kubelet",
        "dbus",
        "systemd-journald",
        "systemd-logind",
    }
)
_WRITE_TARGET_COMMANDS = frozenset(
    {"cp", "install", "ln", "mv", "tee", "truncate", "sed", "chmod", "chown"}
)
_MODE_RANK = {"full": 0, "auto": 1, "always_ask": 2, "unattended": 3}

PathMatch = Literal["within", "within_or_ancestor"]
MatchStatus = Literal["match", "possible", "uncertain", "none"]
Effect = Literal["allow", "ask", "deny"]


def stricter_mode(first: str, second: str) -> str:
    """返回两个权限模式中更严格的一个。"""
    return first if _MODE_RANK.get(first, 1) >= _MODE_RANK.get(second, 1) else second


@dataclass(frozen=True)
class PolicyRule:
    id: str
    name: str
    effect: str
    host_scope: Mapping[str, Any]
    matcher: Mapping[str, Any]
    reason: str
    tools: tuple[str, ...] = ("run_command", "run_shell")
    version: int = 1
    created_at: Any = None


@dataclass(frozen=True)
class PolicySnapshot:
    revision: int = 0
    enforcement: str = "enforce"
    strict: bool = False
    enabled: bool = True
    rules: tuple[PolicyRule, ...] = ()

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any] | None) -> "PolicySnapshot":
        raw = raw or {}
        rules = tuple(
            PolicyRule(
                id=str(item.get("id") or ""),
                name=str(item.get("name") or ""),
                effect=str(item.get("effect") or ""),
                tools=tuple(item.get("tools") or ("run_command", "run_shell")),
                host_scope=dict(item.get("host_scope") or {}),
                matcher=dict(item.get("matcher") or {}),
                reason=str(item.get("reason") or ""),
                version=int(item.get("version") or 1),
                created_at=item.get("created_at"),
            )
            for item in raw.get("rules") or []
            if isinstance(item, Mapping)
        )
        return cls(
            revision=int(raw.get("revision") or 0),
            enforcement=str(raw.get("enforcement") or "enforce"),
            strict=bool(raw.get("strict", False)),
            enabled=bool(raw.get("enabled", True)),
            rules=rules,
        )


EMPTY_SNAPSHOT = PolicySnapshot()


@dataclass(frozen=True)
class MatchedRule:
    rule_id: str
    rule_name: str
    rule_version: int
    effect: str
    reason: str
    confidence: str
    source: str = "user"

    def as_dict(self) -> dict[str, Any]:
        return {
            "rule_id": self.rule_id,
            "rule_name": self.rule_name,
            "rule_version": self.rule_version,
            "effect": self.effect,
            "reason": self.reason,
            "confidence": self.confidence,
            "source": self.source,
        }


@dataclass(frozen=True)
class CommandNode:
    raw: str
    argv: tuple[str, ...]
    executable: str | None
    subcommand: str | None
    subcommand_state: Literal["known", "none", "unresolved"]
    flags: frozenset[str]
    paths: tuple[str, ...]
    path_unresolved: bool
    redirects: tuple[str, ...] = ()
    redirect_unresolved: bool = False
    redirect_writes: tuple[str, ...] = ()
    redirect_reads: tuple[str, ...] = ()
    children: tuple["CommandNode", ...] = ()
    kind: str = "simple"
    opaque_reason: str | None = None


@dataclass(frozen=True)
class ParsedCommand:
    status: Literal["parsed", "partial", "unresolved", "invalid"]
    nodes: tuple[CommandNode, ...]
    diagnostics: tuple[str, ...]
    normalized: str
    fingerprint: str
    parser_version: str = PARSER_VERSION


@dataclass(frozen=True)
class PolicyDecision:
    effect: Effect
    code: str
    reason: str
    tool: str
    host: str | None
    target_address: str | None
    mode: str
    normalized_command: str
    command_preview: str
    fingerprint: str
    parser_status: str
    parser_version: str
    matched_rules: tuple[MatchedRule, ...]
    policy_revision: int
    enforcement: str
    lease_eligible: bool = False
    metadata: Mapping[str, Any] = field(default_factory=dict)

    def as_event(self) -> dict[str, Any]:
        return {
            "tool": self.tool,
            "host": self.host,
            "target_address": self.target_address,
            "decision": self.effect,
            "code": self.code,
            "reason": self.reason,
            "rule_ids": [item.rule_id for item in self.matched_rules],
            "matched_rules": [item.as_dict() for item in self.matched_rules],
            "parser_status": self.parser_status,
            "parser_version": self.parser_version,
            "fingerprint": self.fingerprint,
            "policy_revision": self.policy_revision,
            "enforcement": self.enforcement,
            "lease_eligible": self.lease_eligible,
            "command_preview": self.command_preview,
            **dict(self.metadata),
        }


# ---------- 规则校验 ----------


def _as_string_list(value: Any, field_name: str) -> list[str]:
    if not isinstance(value, list) or not value:
        raise ValueError(f"{field_name} 必须是非空数组")
    items: list[str] = []
    for item in value:
        if not isinstance(item, str) or not item.strip():
            raise ValueError(f"{field_name} 必须是非空字符串数组")
        items.append(item.strip())
    return items


def normalize_executable(value: str) -> str:
    return posixpath.basename(value.strip()).lower()


def _validate_path_prefix(value: str) -> str:
    text = value.strip()
    if not text.startswith("/"):
        raise ValueError(f"路径前缀必须是绝对路径：{value}")
    if ".." in text.split("/"):
        raise ValueError(f"路径前缀不能包含 ..：{value}")
    return posixpath.normpath(text)


def validate_host_scope(host_scope: Mapping[str, Any] | None) -> dict[str, Any]:
    if host_scope is None:
        return {}
    if not isinstance(host_scope, Mapping):
        raise ValueError("host_scope 必须是对象")
    aliases = host_scope.get("aliases")
    if aliases is None or aliases == []:
        return {}
    cleaned = _as_string_list(aliases, "host_scope.aliases")
    for alias in cleaned:
        if any(char.isspace() for char in alias):
            raise ValueError(f"主机别名不能包含空白：{alias}")
    return {"aliases": cleaned}


def structured_family(tools: Any) -> str | None:
    resolved = [
        str(item)
        for item in (tools or [])
        if str(item) in STRUCTURED_TOOLS
    ]
    families = {
        name
        for name, spec in STRUCTURED_FAMILIES.items()
        if any(tool in spec["tools"] for tool in resolved)
    }
    if len(families) > 1:
        raise ValueError("同一规则只能覆盖一个结构化工具族")
    return next(iter(families), None)


def validate_tools(tools: Any) -> list[str]:
    if tools is None or tools == []:
        return ["run_command", "run_shell"]
    if not isinstance(tools, list):
        raise ValueError("tools 必须是数组")
    cleaned = _as_string_list(tools, "tools")
    unknown = [item for item in cleaned if item not in POLICY_TOOLS]
    if unknown:
        raise ValueError("不支持的工具：" + "、".join(unknown))
    shell = [item for item in cleaned if item in SHELL_TOOLS]
    structured = [item for item in cleaned if item in STRUCTURED_TOOLS]
    if shell and structured:
        raise ValueError("同一规则不能同时包含 Shell 工具和结构化工具")
    structured_family(cleaned)
    return list(dict.fromkeys(cleaned))


def validate_matcher(
    matcher: Mapping[str, Any] | None, tools: Any = None
) -> dict[str, Any]:
    if not isinstance(matcher, Mapping) or not matcher:
        raise ValueError("matcher 必须是非空对象")
    unknown = set(matcher) - MATCHER_FIELDS
    if unknown:
        raise ValueError("不支持的匹配字段：" + "、".join(sorted(unknown)))
    cleaned: dict[str, Any] = {}
    resolved_tools = validate_tools(tools)
    family = structured_family(resolved_tools)
    if family is not None:
        allowed = STRUCTURED_FAMILIES[family]["matchers"]
        unknown_structured = set(matcher) - allowed
        if unknown_structured:
            raise ValueError(
                f"{family} 规则只支持匹配字段：" + "、".join(sorted(allowed))
            )
        for field in allowed:
            if matcher.get(field) is None:
                continue
            values = _as_string_list(matcher[field], field)
            cleaned[field] = [item.lower() for item in values]
        if not cleaned:
            raise ValueError("至少填写一个结构化匹配条件")
        return cleaned
    if set(matcher) & STRUCTURED_MATCHER_FIELDS:
        raise ValueError("结构化匹配字段只能用于结构化工具规则")
    executables = matcher.get("executables")
    if executables is not None:
        cleaned["executables"] = [normalize_executable(item) for item in _as_string_list(executables, "executables")]
    if matcher.get("subcommands") is not None:
        cleaned["subcommands"] = [item.lower() for item in _as_string_list(matcher["subcommands"], "subcommands")]
    for field_name in ("flags_any", "flags_all"):
        if matcher.get(field_name) is not None:
            flags = _as_string_list(matcher[field_name], field_name)
            for flag in flags:
                if not flag.startswith("-"):
                    raise ValueError(f"{field_name} 中的选项必须以 - 开头：{flag}")
            cleaned[field_name] = [flag.split("=", 1)[0] for flag in flags]
    if matcher.get("path_prefixes") is not None:
        cleaned["path_prefixes"] = [
            _validate_path_prefix(item)
            for item in _as_string_list(matcher["path_prefixes"], "path_prefixes")
        ]
    if matcher.get("redirect_prefixes") is not None:
        cleaned["redirect_prefixes"] = [
            _validate_path_prefix(item)
            for item in _as_string_list(matcher["redirect_prefixes"], "redirect_prefixes")
        ]
    path_match = str(matcher.get("path_match") or "within")
    if path_match not in PATH_MATCH_MODES:
        raise ValueError(f"path_match 只能是 {'/'.join(sorted(PATH_MATCH_MODES))}")
    if "path_prefixes" in cleaned or "redirect_prefixes" in cleaned:
        cleaned["path_match"] = path_match
    if not cleaned:
        raise ValueError("matcher 至少需要一个匹配条件")

    needs_syntax = any(name in cleaned for name in ("subcommands", "flags_any", "flags_all"))
    if needs_syntax:
        if not cleaned.get("executables"):
            raise ValueError("使用子命令或选项条件时必须同时指定 executables")
        unsupported = [item for item in cleaned["executables"] if item not in SYNTAX_EXECUTABLES]
        if unsupported:
            raise ValueError(
                "以下程序无法可靠解析子命令/选项：" + "、".join(unsupported)
            )
    return cleaned


def validate_rule_fields(
    *,
    name: str,
    effect: str,
    matcher: Mapping[str, Any] | None,
    reason: str,
    host_scope: Mapping[str, Any] | None = None,
    tools: Any = None,
) -> dict[str, Any]:
    if not str(name or "").strip():
        raise ValueError("规则名称不能为空")
    if effect not in {"deny", "ask"}:
        raise ValueError("effect 只能是 deny 或 ask")
    if not str(reason or "").strip():
        raise ValueError("拒绝/审批原因不能为空")
    resolved_tools = validate_tools(tools)
    return {
        "name": str(name).strip()[:100],
        "effect": effect,
        "reason": str(reason).strip()[:300],
        "tools": resolved_tools,
        "matcher": validate_matcher(matcher, resolved_tools),
        "host_scope": validate_host_scope(host_scope),
    }


# ---------- 主机与路径 ----------


def host_matches(host_scope: Mapping[str, Any] | None, host: str | None) -> bool:
    aliases = list((host_scope or {}).get("aliases") or [])
    if not aliases:
        return True
    if not host:
        return False
    lowered = host.lower()
    return any(fnmatch.fnmatchcase(lowered, str(alias).lower()) for alias in aliases)


def _norm_path(value: str) -> str | None:
    text = value.strip()
    if not text.startswith("/"):
        return None
    normalized = posixpath.normpath(text)
    if ".." in normalized.split("/"):
        return None
    return normalized


def _path_relation(target: str, prefix: str, mode: PathMatch) -> bool:
    if target == prefix or target.startswith(prefix.rstrip("/") + "/"):
        return True
    if mode == "within_or_ancestor":
        return prefix == target or prefix.startswith(target.rstrip("/") + "/")
    return False


def _glob_fixed_prefix(pattern: str) -> str:
    for index, char in enumerate(pattern):
        if char in "*?[{":
            return pattern[:index]
    return pattern


def _glob_may_overlap(pattern: str, prefix: str, mode: PathMatch) -> bool:
    fixed = _glob_fixed_prefix(pattern).rstrip("/")
    if not fixed:
        return True
    trimmed = prefix.rstrip("/")
    # 通配符不按路径段边界展开：/opt/ap* 可能命中 /opt/app
    if fixed == trimmed or fixed.startswith(trimmed + "/") or trimmed.startswith(fixed):
        return True
    if mode == "within_or_ancestor":
        return trimmed.startswith(fixed + "/") or fixed.startswith(trimmed + "/")
    return False


def _critical_target(path: str) -> bool:
    lowered = path.lower()
    if lowered in _CRITICAL_ROOTS or lowered in _WILDCARD_TARGETS:
        return True
    if lowered.startswith(("$home", "${home}")):
        return True
    return any(
        lowered in {f"{root}/*", f"{root}/**"} for root in _SYSTEM_ROOTS
    )


def _sensitive_path(path: str) -> bool:
    normalized = _norm_path(path)
    if normalized is None:
        return False
    lowered = normalized.lower()
    if lowered in _SENSITIVE_EXACT_PATHS or lowered.startswith("/etc/sudoers.d/"):
        return True
    name = posixpath.basename(lowered)
    return any(fnmatch.fnmatchcase(name, pattern) for pattern in _SENSITIVE_NAME_PATTERNS)


def _write_targets(executable: str, argv: Sequence[str]) -> list[str]:
    args = list(argv[1:])
    if executable in {"tee", "truncate", "chmod", "chown"}:
        return [item for item in _path_arguments(args)[0]]
    if "-t" in args:
        index = args.index("-t")
        if index + 1 < len(args):
            target = _norm_path(args[index + 1])
            return [target] if target else []
    if executable == "sed" and not any(
        item == "-i" or item.startswith("-i") or item == "--in-place"
        for item in args
    ):
        return []
    paths = _path_arguments(args)[0]
    return paths[-1:]


def _critical_write(path: str) -> bool:
    normalized = _norm_path(path)
    if normalized is None or normalized in _SAFE_WRITE_TARGETS:
        return False
    if normalized.startswith("/dev/fd/"):
        return False
    return any(
        normalized == root or normalized.startswith(root + "/")
        for root in _CRITICAL_WRITE_ROOTS
    )


# ---------- 解析 ----------


def _normalize_flag(token: str) -> str:
    return token.split("=", 1)[0]


def _split_flags(arguments: Sequence[str], executable: str | None) -> frozenset[str]:
    flags: set[str] = set()
    for item in arguments:
        if not item.startswith("-") or item == "-":
            continue
        if item == "--":
            break
        flags.add(_normalize_flag(item))
        if (
            executable in _SHORT_FLAG_CLUSTERS
            and not item.startswith("--")
            and len(item) > 2
        ):
            flags.update("-" + char for char in item[1:])
    return frozenset(flags)


def _parse_subcommand(tokens: Sequence[str], executable: str) -> tuple[str | None, str]:
    options = _OPTIONS_WITH_VALUE.get(executable, frozenset())
    booleans = _BOOLEAN_OPTIONS.get(executable, frozenset())
    index = 0
    while index < len(tokens):
        token = tokens[index]
        if token == "--":
            index += 1
            break
        if token.startswith("-"):
            option = token.split("=", 1)[0]
            if "=" in token:
                index += 1
                continue
            if option in options:
                index += 2
                continue
            if option in booleans:
                index += 1
                continue
            if token.startswith("--"):
                # 未知长选项无法判断是否带值，子命令位置不可靠
                return None, "unresolved"
            index += 1
            continue
        return token.lower(), "known"
    if index < len(tokens):
        return tokens[index].lower(), "known"
    return None, "none"


def _path_arguments(arguments: Sequence[str]) -> tuple[list[str], bool]:
    paths: list[str] = []
    unresolved = False
    for token in arguments:
        value = token.split("=", 1)[1] if "=" in token and token.split("=", 1)[0].startswith("-") else token
        if not value:
            continue
        if value.startswith("/"):
            normalized = _norm_path(value)
            if normalized is None:
                unresolved = True
            elif normalized not in paths:
                paths.append(normalized)
        elif value.startswith(("$", "~", "${")) or "$" in value or "`" in value:
            unresolved = True
    return paths, unresolved


def parse_simple_argv(argv: Sequence[str], *, raw: str | None = None) -> ParsedCommand:
    """把一个已通过受控校验的 argv 构造成单节点解析结果。"""
    tokens = tuple(str(item) for item in argv)
    raw_text = raw if raw is not None else shlex.join(tokens)
    if not tokens:
        return ParsedCommand(
            status="invalid",
            nodes=(),
            diagnostics=("命令为空",),
            normalized="",
            fingerprint=_fingerprint("", "run_command", None, None, ()),
        )
    executable = normalize_executable(tokens[0])
    arguments = tokens[1:]
    subcommand = None
    subcommand_state = "none"
    if executable in _SUBCOMMAND_EXECUTABLES:
        subcommand, subcommand_state = _parse_subcommand(arguments, executable)
    paths, path_unresolved = _path_arguments(tokens[1:])
    node = CommandNode(
        raw=raw_text,
        argv=tokens,
        executable=executable,
        subcommand=subcommand,
        subcommand_state=subcommand_state,
        flags=_split_flags(arguments, executable),
        paths=tuple(paths),
        path_unresolved=path_unresolved,
    )
    status = "partial" if path_unresolved else "parsed"
    return ParsedCommand(
        status=status,
        nodes=(node,),
        diagnostics=("存在无法静态解析的路径/变量",) if path_unresolved else (),
        normalized=shlex.join(tokens),
        fingerprint=_fingerprint(
            shlex.join(tokens), "run_command", None, None, (node,)
        ),
    )


def parse_command(command: str, *, tool: str) -> ParsedCommand:
    raw_text = str(command or "")
    if not raw_text.strip():
        return ParsedCommand(
            status="invalid",
            nodes=(),
            diagnostics=("命令为空",),
            normalized="",
            fingerprint=_fingerprint("", tool, None, None, ()),
        )
    if tool == "run_shell":
        from ops_agent.command_policy_bash import parse_shell

        return parse_shell(raw_text)
    text = raw_text.strip()
    try:
        argv = shlex.split(text, posix=True)
    except ValueError as exc:
        return ParsedCommand(
            status="invalid",
            nodes=(),
            diagnostics=(f"命令格式不合法：{exc}",),
            normalized="",
            fingerprint=_fingerprint(text, tool, None, None, ()),
        )
    parsed = parse_simple_argv(argv, raw=text)
    return replace(parsed, fingerprint=_fingerprint(text, tool, None, None, parsed.nodes))


def _iter_nodes(nodes: Sequence[CommandNode]):
    for node in nodes:
        yield node
        yield from _iter_nodes(node.children)


# ---------- 指纹 ----------


def _node_fingerprint(node: CommandNode) -> dict[str, Any]:
    return {
        "argv": list(node.argv),
        "executable": node.executable,
        "subcommand": node.subcommand,
        "flags": sorted(node.flags),
        "paths": list(node.paths),
        "redirects": list(node.redirects),
        "redirect_writes": list(node.redirect_writes),
        "redirect_reads": list(node.redirect_reads),
        "kind": node.kind,
        "opaque_reason": node.opaque_reason,
        "children": [_node_fingerprint(item) for item in node.children],
    }


def _fingerprint(
    normalized: str,
    tool: str,
    host: str | None,
    target_address: str | None,
    nodes: Sequence[CommandNode],
    *,
    parser_version: str = PARSER_VERSION,
) -> str:
    payload = {
        "tool": tool,
        "host": host,
        "target_identity": target_address,
        "parser_version": parser_version,
        "nodes": [_node_fingerprint(node) for node in nodes],
        "normalized": normalized,
    }
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


# ---------- 匹配 ----------


def _field_list(matcher: Mapping[str, Any], name: str) -> list[str]:
    value = matcher.get(name)
    return [str(item) for item in value] if isinstance(value, list) else []


def _match_paths(
    paths: Sequence[str],
    unresolved: bool,
    prefixes: Sequence[str],
    mode: PathMatch,
) -> tuple[str, list[str]]:
    if not prefixes:
        return "none", []
    if not paths and not unresolved:
        return "none", []
    matched_any = False
    possible = False
    for path in paths:
        for prefix in prefixes:
            if any(char in path for char in "*?[{"):
                if _glob_may_overlap(path, prefix, mode):
                    possible = True
                continue
            if _path_relation(path, prefix, mode):
                matched_any = True
    if matched_any:
        return "match", []
    if possible:
        return "possible", []
    if unresolved:
        return "uncertain", []
    return "none", []


def match_node(rule: PolicyRule, node: CommandNode) -> tuple[MatchStatus, list[str]]:
    matcher = rule.matcher or {}
    details: list[str] = []

    executables = _field_list(matcher, "executables")
    if executables:
        if node.executable is None:
            return "uncertain", ["无法确定可执行文件"]
        if node.executable not in executables:
            return "none", []
        details.append(f"executable={node.executable}")

    subcommands = _field_list(matcher, "subcommands")
    if subcommands:
        if node.subcommand_state == "unresolved":
            return "uncertain", ["无法确定子命令"]
        if node.subcommand is None or node.subcommand not in subcommands:
            return "none", []
        details.append(f"subcommand={node.subcommand}")

    flags_any = _field_list(matcher, "flags_any")
    if flags_any and not set(flags_any) & set(node.flags):
        return "none", []
    flags_all = _field_list(matcher, "flags_all")
    if flags_all and not set(flags_all) <= set(node.flags):
        return "none", []

    status: MatchStatus = "match"
    path_mode: PathMatch = str(matcher.get("path_match") or "within")  # type: ignore[assignment]
    path_prefixes = _field_list(matcher, "path_prefixes")
    if path_prefixes:
        path_status, _ = _match_paths(
            node.paths, node.path_unresolved, path_prefixes, path_mode
        )
        if path_status == "none":
            return "none", []
        if path_status in {"possible", "uncertain"}:
            status = path_status  # type: ignore[assignment]
    redirect_prefixes = _field_list(matcher, "redirect_prefixes")
    if redirect_prefixes:
        redirect_status, _ = _match_paths(
            node.redirects, node.redirect_unresolved, redirect_prefixes, path_mode
        )
        if redirect_status == "none":
            return "none", []
        if redirect_status in {"possible", "uncertain"} and status == "match":
            status = redirect_status  # type: ignore[assignment]
    if status != "match":
        details.append("路径条件只能部分确认")
    return status, details


def _system_hits(node: CommandNode) -> list[tuple[str, str, str]]:
    """返回 (effect, code, reason)。系统硬规则不可被用户规则覆盖。"""
    hits: list[tuple[str, str, str]] = []
    if not node.executable:
        return hits
    executable = node.executable
    flags = set(node.flags)
    paths = list(node.paths)
    subcommand = node.subcommand or ""

    sensitive = [
        path for path in [*paths, *node.redirect_reads] if _sensitive_path(path)
    ]
    if sensitive:
        hits.append(
            (
                "ask",
                "system_sensitive_read",
                f"命令会读取敏感文件：{sensitive[0]}",
            )
        )
    critical_writes = [path for path in node.redirect_writes if _critical_write(path)]
    if critical_writes:
        hits.append(
            (
                "deny",
                "system_critical_redirect",
                f"重定向写入关键路径：{critical_writes[0]}",
            )
        )
    if executable in _WRITE_TARGET_COMMANDS:
        for target in _write_targets(executable, node.argv):
            if target in _SENSITIVE_EXACT_PATHS or target.startswith("/etc/sudoers.d/"):
                hits.append(
                    (
                        "deny",
                        "system_sensitive_write",
                        f"写入敏感文件：{target}",
                    )
                )
            elif _critical_write(target):
                hits.append(
                    (
                        "ask",
                        "system_protected_write",
                        f"写入关键路径：{target}",
                    )
                )

    recursive = any(flag in {"-r", "-R", "--recursive"} for flag in flags) or any(
        flag.startswith("-") and not flag.startswith("--") and "r" in flag[1:]
        for flag in flags
    )
    force = any(flag in {"-f", "--force"} for flag in flags) or any(
        flag.startswith("-") and not flag.startswith("--") and "f" in flag[1:]
        for flag in flags
    )
    if executable == "rm":
        critical = [path for path in paths if _critical_target(path)]
        if critical and (recursive or force or any(path in _WILDCARD_TARGETS for path in paths)):
            hits.append(("deny", "system_critical_delete", "递归/强制删除关键路径"))
    if executable == "find":
        root = paths[0] if paths else ""
        if root and "-delete" in flags and _critical_target(root):
            hits.append(("deny", "system_critical_delete", "在关键路径批量删除"))
    if executable.startswith("mkfs") or executable in {"wipefs"}:
        hits.append(("deny", "system_format", "格式化文件系统或擦除设备"))
    if executable == "dd" and any(token.startswith("of=/dev/") for token in node.argv):
        hits.append(("deny", "system_block_device", "写入块设备"))
    if executable in {"shutdown", "reboot", "poweroff", "halt"}:
        hits.append(("deny", "system_power", "关机或重启主机"))
    if executable == "init" and any(item in {"0", "6"} for item in node.argv[1:]):
        hits.append(("deny", "system_power", "切换运行级别/重启主机"))
    if executable == "systemctl" and subcommand in {
        "reboot",
        "poweroff",
        "halt",
        "kexec",
        "rescue",
        "emergency",
    }:
        hits.append(("deny", "system_power", "关机或重启主机"))
    if executable in {"chmod", "chown"} and recursive:
        if any(_critical_target(path) for path in paths):
            hits.append(("deny", "system_permissions", "递归修改关键路径权限"))
    if executable == "mv" and any(_critical_target(path) for path in paths):
        hits.append(("deny", "system_move", "移动关键路径"))
    if executable == "userdel" and "root" in node.argv[1:]:
        hits.append(("deny", "system_user", "删除 root 用户"))
    if executable == "kill" and "-1" in node.argv[1:]:
        hits.append(("deny", "system_kill", "终止所有进程"))
    if executable == "iptables" and flags & {"-F", "--flush"}:
        hits.append(("deny", "system_firewall", "清空防火墙规则"))
    if executable == "nft" and "flush" in node.argv[1:] and "ruleset" in node.argv[1:]:
        hits.append(("deny", "system_firewall", "清空防火墙规则"))
    if executable == "ufw" and "disable" in node.argv[1:]:
        hits.append(("deny", "system_firewall", "关闭防火墙"))
    if executable == "docker":
        if subcommand == "system" and "prune" in [item.lower() for item in node.argv[1:]]:
            hits.append(("ask", "system_docker_prune", "Docker 全局清理"))
        if subcommand == "volume" and "rm" in [item.lower() for item in node.argv[1:]]:
            hits.append(("ask", "system_docker_volume_rm", "删除 Docker 卷"))
        if subcommand == "rm":
            hits.append(("ask", "system_docker_rm", "删除容器"))
    return hits


def _decision(
    *,
    effect: Effect,
    code: str,
    reason: str,
    tool: str,
    host: str | None,
    target_address: str | None,
    mode: str,
    parsed: ParsedCommand,
    matched: Sequence[MatchedRule],
    snapshot: PolicySnapshot,
    metadata: Mapping[str, Any] | None = None,
    lease_eligible: bool = False,
) -> PolicyDecision:
    raw_command = parsed.normalized
    preview = redact_text(raw_command)[:600]
    return PolicyDecision(
        effect=effect,
        code=code,
        reason=reason,
        tool=tool,
        host=host,
        target_address=target_address,
        mode=mode,
        normalized_command=redact_text(raw_command),
        command_preview=preview,
        fingerprint=parsed.fingerprint,
        parser_status=parsed.status,
        parser_version=parsed.parser_version,
        matched_rules=tuple(matched),
        policy_revision=snapshot.revision,
        enforcement=snapshot.enforcement,
        lease_eligible=lease_eligible,
        metadata=dict(metadata or {}),
    )


def _has_path_rules(snapshot: PolicySnapshot, host: str | None) -> bool:
    for rule in snapshot.rules:
        if not host_matches(rule.host_scope, host):
            continue
        if rule.matcher.get("path_prefixes") or rule.matcher.get("redirect_prefixes"):
            return True
    return False


def decide_command(
    *,
    tool: str,
    host: str | None,
    command: str,
    mode: str,
    unattended: bool,
    snapshot: PolicySnapshot | Mapping[str, Any] | None = None,
    target_address: str | None = None,
) -> PolicyDecision | None:
    """对命令产生统一决策；Phase 1 只覆盖 run_command。"""
    if tool not in POLICY_TOOLS:
        return None

    parsed = parse_command(command, tool=tool)
    if isinstance(snapshot, Mapping):
        snapshot = PolicySnapshot.from_dict(snapshot)
    snapshot = snapshot or EMPTY_SNAPSHOT
    mode = "unattended" if unattended else mode
    base = dict(
        tool=tool,
        host=host,
        target_address=target_address,
        mode=mode,
        parsed=parsed,
        snapshot=snapshot,
    )
    if parsed.status == "invalid" or not parsed.nodes:
        reason = parsed.diagnostics[0] if parsed.diagnostics else "命令无法解析"
        return _decision(
            effect="deny", code="policy_invalid", reason=reason,
            matched=(), **base,
        )

    parsed = replace(
        parsed,
        fingerprint=_fingerprint(
            parsed.normalized,
            tool,
            host,
            target_address,
            parsed.nodes,
            parser_version=parsed.parser_version,
        ),
    )
    nodes = list(_iter_nodes(parsed.nodes))
    system_deny: list[tuple[str, str]] = []
    system_ask: list[tuple[str, str]] = []
    for node in nodes:
        for effect, code, reason in _system_hits(node):
            (system_deny if effect == "deny" else system_ask).append((code, reason))
    if system_deny:
        code, reason = system_deny[0]
        return _decision(
            effect="deny", code=code, reason=reason, matched=(), **base,
        )
    if system_ask:
        code, reason = system_ask[0]
        return _decision(
            effect="ask", code=code, reason=reason, matched=(), **base,
        )

    user_hits: dict[str, tuple[PolicyRule, str]] = {}
    uncertain_hits: dict[str, PolicyRule] = {}
    if snapshot.enabled:
        for rule in snapshot.rules:
            if not host_matches(rule.host_scope, host):
                continue
            best: MatchStatus = "none"
            for node in nodes:
                status, _ = match_node(rule, node)
                if status == "match":
                    best = "match"
                    break
                if status == "possible" and best == "none":
                    best = "possible"
                elif status == "uncertain" and best == "none":
                    best = "uncertain"
            if best in {"match", "possible"}:
                user_hits[rule.id] = (rule, best)
            elif best == "uncertain":
                uncertain_hits[rule.id] = rule

    deny_hits = [item for item in user_hits.values() if item[0].effect == "deny"]
    ask_hits = [item for item in user_hits.values() if item[0].effect == "ask"]
    matched = [
        MatchedRule(
            rule_id=rule.id,
            rule_name=rule.name,
            rule_version=rule.version,
            effect=rule.effect,
            reason=rule.reason,
            confidence=status,
        )
        for rule, status in sorted(
            deny_hits + ask_hits, key=lambda item: (item[0].created_at, item[0].id)
        )
    ]

    if deny_hits:
        rule, status = deny_hits[0]
        return _decision(
            effect="deny",
            code="user_rule_denied_possible" if status == "possible" else "user_rule_denied",
            reason=f"命中规则「{rule.name}」：{rule.reason}",
            matched=matched,
            **base,
        )
    if ask_hits:
        rule, status = ask_hits[0]
        return _decision(
            effect="ask",
            code="user_rule_ask_possible" if status == "possible" else "user_rule_ask",
            reason=f"命中规则「{rule.name}」：{rule.reason}",
            matched=matched,
            **base,
        )

    opaque = [node for node in nodes if node.opaque_reason]
    path_rules = _has_path_rules(snapshot, host)
    unresolved_relevant = (
        bool(uncertain_hits)
        or bool(opaque)
        or parsed.status == "unresolved"
        or (
            path_rules
            and any(
                node.path_unresolved or node.redirect_unresolved for node in nodes
            )
        )
    )
    if unresolved_relevant:
        reason = (
            f"命令包含无法静态确认的结构：{opaque[0].opaque_reason}"
            if opaque
            else "命令包含无法静态确认的路径或变量，需要人工确认"
        )
        if snapshot.strict:
            return _decision(
                effect="deny", code="policy_unresolved_strict",
                reason=reason, matched=matched, **base,
            )
        return _decision(
            effect="ask", code="policy_unresolved",
            reason=reason, matched=matched, **base,
        )

    return _decision(
        effect="allow", code="policy_allowed", reason="未命中命令策略",
        matched=matched, lease_eligible=tool == "run_command", **base,
    )


def _apply_observe(
    decision: PolicyDecision | None,
    snapshot: PolicySnapshot | Mapping[str, Any] | None,
) -> PolicyDecision | None:
    if decision is None:
        return None
    if isinstance(snapshot, Mapping):
        snapshot = PolicySnapshot.from_dict(snapshot)
    current = snapshot or EMPTY_SNAPSHOT
    if current.enforcement != "observe" or decision.effect == "allow":
        return decision
    if decision.code.startswith("system_") or decision.code == "policy_invalid":
        return decision
    return replace(
        decision,
        effect="allow",
        code="observe_user_rule",
        reason=f"观察模式：记录策略命中但不拦截（原决策 {decision.effect}）",
        lease_eligible=False,
        metadata={
            **dict(decision.metadata),
            "observed_effect": decision.effect,
            "observed_code": decision.code,
            "observed_reason": decision.reason,
        },
    )


def decide_with_observe(
    *,
    tool: str,
    host: str | None,
    command: str,
    mode: str,
    unattended: bool,
    snapshot: PolicySnapshot | Mapping[str, Any] | None = None,
    target_address: str | None = None,
) -> PolicyDecision | None:
    """在 observe 模式下把用户规则决策降级为 allow，并保留原始命中记录。"""
    decision = decide_command(
        tool=tool,
        host=host,
        command=command,
        mode=mode,
        unattended=unattended,
        snapshot=snapshot,
        target_address=target_address,
    )
    return _apply_observe(decision, snapshot)


def _structured_attributes(
    tool: str, arguments: Mapping[str, Any] | None
) -> dict[str, str]:
    parsed = dict(arguments or {})
    if tool == "restart_service":
        return {"services": str(parsed.get("service") or "").strip().lower()}
    if tool.startswith("docker_"):
        return {"containers": str(parsed.get("container") or "").strip().lower()}
    if tool.startswith("k8s_"):
        kind = str(parsed.get("kind") or "").strip().lower()
        if not kind:
            kind = "deployments" if tool == "k8s_rollout" else "pods"
        namespace = str(parsed.get("namespace") or "").strip().lower()
        if not namespace and kind in {"pods", "deployments", "services", "events"}:
            namespace = "default"
        name = (
            str(parsed.get("name") or "").strip()
            or str(parsed.get("deployment") or "").strip()
            or str(parsed.get("pod") or "").strip()
        )
        return {
            "kinds": kind,
            "namespaces": namespace,
            "names": name.lower(),
        }
    return {}


def _structured_rule_matches(
    matcher: Mapping[str, Any], attributes: Mapping[str, str]
) -> bool:
    matched = False
    for field, patterns in matcher.items():
        value = attributes.get(field, "")
        if not value:
            return False
        candidates = [str(item).lower() for item in (patterns or []) if str(item)]
        if not candidates:
            return False
        if not any(fnmatch.fnmatchcase(value, pattern) for pattern in candidates):
            return False
        matched = True
    return matched


def _structured_system_hit(
    tool: str, arguments: Mapping[str, Any], attributes: Mapping[str, str]
) -> tuple[str, str] | None:
    parsed = dict(arguments or {})
    action = str(parsed.get("action") or "").strip().lower()
    if tool == "restart_service":
        service = attributes.get("services", "")
        if service in _CRITICAL_SERVICES:
            return ("system_critical_service", f"重启关键服务可能中断连接或编排：{service}")
    if tool == "docker_container_action":
        container = attributes.get("containers", "")
        if action == "remove":
            return ("system_docker_remove", f"删除容器不可逆：{container}")
        if action == "stop":
            return ("system_docker_stop", f"停止容器会影响业务：{container}")
    if tool == "k8s_delete_pod":
        namespace = attributes.get("namespaces", "")
        pod = attributes.get("names", "")
        if namespace in _K8S_SYSTEM_NAMESPACES:
            return (
                "system_k8s_system_namespace",
                f"禁止删除系统命名空间 {namespace} 中的 Pod：{pod}",
            )
        return ("system_k8s_delete_pod", f"删除 Pod 会触发重建或中断：{pod}")
    if tool == "k8s_rollout" and action == "scale":
        replicas = int(parsed.get("replicas") or 0)
        if replicas == 0:
            return ("system_k8s_scale_zero", "缩容到 0 会停止全部副本")
    return None


def decide_structured_tool(
    *,
    tool: str,
    host: str | None,
    arguments: Mapping[str, Any] | None,
    mode: str,
    unattended: bool,
    snapshot: PolicySnapshot | Mapping[str, Any] | None = None,
    target_address: str | None = None,
) -> PolicyDecision | None:
    """结构化工具（服务、Docker、Kubernetes）的策略决策。"""
    if tool not in STRUCTURED_TOOLS:
        return None
    if isinstance(snapshot, Mapping):
        snapshot = PolicySnapshot.from_dict(snapshot)
    snapshot = snapshot or EMPTY_SNAPSHOT
    mode = "unattended" if unattended else mode
    attributes = _structured_attributes(tool, arguments)
    parts = [attributes.get("services") or attributes.get("containers") or ""]
    if attributes.get("kinds"):
        parts = [
            attributes.get("kinds", ""),
            attributes.get("namespaces", ""),
            attributes.get("names", ""),
        ]
    normalized = " ".join([tool, *[item for item in parts if item]])
    target = next((value for value in attributes.values() if value), "")
    parsed = ParsedCommand(
        status="parsed" if target else "invalid",
        nodes=(),
        diagnostics=() if target else ("缺少结构化资源标识",),
        normalized=normalized,
        fingerprint=_fingerprint(
            normalized,
            tool,
            host,
            target_address,
            (),
            parser_version=STRUCTURED_PARSER_VERSION,
        ),
        parser_version=STRUCTURED_PARSER_VERSION,
    )
    base = dict(
        tool=tool,
        host=host,
        target_address=target_address,
        mode=mode,
        parsed=parsed,
        snapshot=snapshot,
    )
    if not target:
        return _decision(
            effect="deny",
            code="policy_invalid",
            reason="缺少结构化资源标识",
            matched=(),
            **base,
        )
    system_hit = _structured_system_hit(tool, arguments or {}, attributes)
    if system_hit is not None:
        code, reason = system_hit
        effect = "deny" if code == "system_k8s_system_namespace" else "ask"
        return _decision(
            effect=effect, code=code, reason=reason, matched=(), **base
        )

    hits: list[tuple[PolicyRule, str]] = []
    if snapshot.enabled:
        for rule in snapshot.rules:
            if tool not in rule.tools:
                continue
            if not host_matches(rule.host_scope, host):
                continue
            if not _structured_rule_matches(rule.matcher, attributes):
                continue
            hits.append((rule, "match"))

    deny_hits = [item for item in hits if item[0].effect == "deny"]
    ask_hits = [item for item in hits if item[0].effect == "ask"]
    matched = [
        MatchedRule(
            rule_id=rule.id,
            rule_name=rule.name,
            rule_version=rule.version,
            effect=rule.effect,
            reason=rule.reason,
            confidence="match",
        )
        for rule, _ in sorted(
            deny_hits + ask_hits, key=lambda item: (item[0].created_at, item[0].id)
        )
    ]
    if deny_hits:
        rule, _ = deny_hits[0]
        return _decision(
            effect="deny",
            code="user_rule_denied",
            reason=f"命中规则「{rule.name}」：{rule.reason}",
            matched=matched,
            **base,
        )
    if ask_hits:
        rule, _ = ask_hits[0]
        return _decision(
            effect="ask",
            code="user_rule_ask",
            reason=f"命中规则「{rule.name}」：{rule.reason}",
            matched=matched,
            **base,
        )
    return _decision(
        effect="allow",
        code="policy_allowed",
        reason="未命中命令策略",
        matched=matched,
        lease_eligible=True,
        **base,
    )


def decide_structured_with_observe(
    *,
    tool: str,
    host: str | None,
    arguments: Mapping[str, Any] | None,
    mode: str,
    unattended: bool,
    snapshot: PolicySnapshot | Mapping[str, Any] | None = None,
    target_address: str | None = None,
) -> PolicyDecision | None:
    decision = decide_structured_tool(
        tool=tool,
        host=host,
        arguments=arguments,
        mode=mode,
        unattended=unattended,
        snapshot=snapshot,
        target_address=target_address,
    )
    return _apply_observe(decision, snapshot)


def snapshot_from_settings(settings: Any) -> PolicySnapshot:
    raw = getattr(settings, "command_policy", None) if settings is not None else None
    if isinstance(raw, PolicySnapshot):
        return raw
    if isinstance(raw, Mapping):
        return PolicySnapshot.from_dict(raw)
    return EMPTY_SNAPSHOT


def resolve_target_address(settings: Any, host: str | None) -> str | None:
    if not host:
        return None
    for item in getattr(settings, "server_targets", ()) or ():
        if getattr(item, "alias", None) == host:
            return getattr(item, "address", None)
    return None


def evaluate_tool_policy(
    tool_name: str,
    arguments: Mapping[str, Any] | None,
    *,
    settings: Any,
    mode: str,
    unattended: bool = False,
    snapshot: PolicySnapshot | Mapping[str, Any] | None = None,
) -> PolicyDecision | None:
    """对已接入策略的工具产生决策；其他工具返回 None。"""
    if tool_name not in POLICY_TOOLS:
        return None
    parsed = dict(arguments or {})
    host = parsed.get("host")
    host_value = host if isinstance(host, str) and host else None
    policy_snapshot = (
        snapshot if snapshot is not None else snapshot_from_settings(settings)
    )
    target_address = resolve_target_address(settings, host_value)
    if tool_name in STRUCTURED_TOOLS:
        return decide_structured_with_observe(
            tool=tool_name,
            host=host_value,
            arguments=parsed,
            mode=mode,
            unattended=unattended,
            snapshot=policy_snapshot,
            target_address=target_address,
        )
    return decide_with_observe(
        tool=tool_name,
        host=host_value,
        command=str(parsed.get("command") or ""),
        mode=mode,
        unattended=unattended,
        snapshot=policy_snapshot,
        target_address=target_address,
    )
