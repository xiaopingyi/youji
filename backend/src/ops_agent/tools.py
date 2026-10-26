"""运维领域工具：服务器诊断、受控命令与写操作。

内核类型与通用校验已迁到 ``core.tools``；本模块通过扩展包注册这些工具。
"""

from __future__ import annotations

import re
import shlex
import subprocess
from collections.abc import Mapping
from typing import Any

from core.extensions.contracts import ExtensionContext
from core.extensions.registry import collect_tools
from core.policy.gate import requires_approval_for
from core.shell_safety import dangerous_command_reason
from core.tools.registry import build_core_tools
from core.tools.types import (
    AGENT_DELEGATION_TOOL,
    READ_CONTEXT_REF_TOOL,
    SEARCH_SESSION_HISTORY_TOOL,
    UPDATE_PLAN_TOOL,
    Tool,
    ToolExecution,
)
from core.tools.validation import tool_schemas, validate_arguments

from ops_agent.config import Settings
from ops_agent.shell_policy import dangerous_command_reason, validate_command
from ops_agent.servers import find_target, restartable_services_for, run_remote

RUN_SHELL_TOOL = "run_shell"

_SERVICE_NAME_RE = re.compile(r"^[A-Za-z0-9@._-]{1,64}$")

# 诊断项默认超时：systemctl / journalctl 在日志量大的机器上明显更慢，
# 统一按 SSH 默认 15s 会在真实排查里频繁超时（见 design 24.20）。
DIAGNOSTIC_DEFAULT_TIMEOUT_SECONDS = 15
DIAGNOSTIC_MIN_TIMEOUT_SECONDS = 5
DIAGNOSTIC_MAX_TIMEOUT_SECONDS = 120
_DIAGNOSTIC_TIMEOUTS: dict[str, int] = {
    "memory": 15,
    "load": 15,
    "disk_inodes": 15,
    "top_cpu": 20,
    "top_memory": 20,
    "failed_services": 30,
    "listening_ports": 20,
    "network_interfaces": 15,
    "time_sync": 15,
    "recent_errors": 40,
    "service_logs": 40,
    "oom_events": 40,
}


_DIAGNOSTIC_COMMANDS: dict[str, str] = {
    "memory": "free -h",
    "load": "uptime; cat /proc/loadavg",
    "disk_inodes": "df -i /",
    "top_cpu": "ps -eo pid,comm,%cpu,%mem --sort=-%cpu | head -n {lines}",
    "top_memory": "ps -eo pid,comm,%cpu,%mem --sort=-%mem | head -n {lines}",
    "failed_services": "systemctl --failed --no-pager | head -n 50",
    "listening_ports": "ss -tuln | head -n 100",
    "network_interfaces": "ip -brief address",
    "time_sync": "timedatectl status",
    "recent_errors": "journalctl -p err -n {lines} --no-pager --output=short-iso",
    "service_logs": "journalctl -u {service} -n {lines} --no-pager --output=short-iso",
    "oom_events": "journalctl -k -g 'Out of memory' -n {lines} --no-pager --output=short-iso",
}


def _ssh(alias: str, command: str, settings: Settings) -> str:
    if alias not in settings.target_hosts:
        raise ValueError(f"主机 {alias} 不在授权列表")
    return run_remote(find_target(settings, alias), alias, command)


def _check_disk_usage(arguments: dict[str, Any], settings: Settings) -> str:
    return _ssh(arguments["host"], "df -h /", settings)


def _check_service_status(arguments: dict[str, Any], settings: Settings) -> str:
    service = arguments["service"]
    if not _SERVICE_NAME_RE.match(service):
        raise ValueError("服务名格式不合法")
    command = f"systemctl is-active {service}; systemctl status {service} --no-pager -n 5"
    return _ssh(arguments["host"], command, settings)


def _list_running_services(arguments: dict[str, Any], settings: Settings) -> str:
    command = (
        "systemctl list-units --type=service --state=running "
        "--no-pager --no-legend | head -n 80"
    )
    return _ssh(arguments["host"], command, settings)


def _run_diagnostic(arguments: dict[str, Any], settings: Settings) -> str:
    check = str(arguments.get("check") or "")
    template = _DIAGNOSTIC_COMMANDS.get(check)
    if template is None:
        raise ValueError(f"不支持的诊断项：{check}")
    lines = int(arguments.get("lines") or 40)
    if not 1 <= lines <= 200:
        raise ValueError("lines 必须在 1-200 之间")
    values: dict[str, Any] = {"lines": lines}
    if "{service}" in template:
        service = str(arguments.get("service") or "")
        if not _SERVICE_NAME_RE.match(service):
            raise ValueError("服务名格式不合法")
        values["service"] = service
    alias = str(arguments["host"])
    if alias not in settings.target_hosts:
        raise ValueError(f"主机 {alias} 不在授权列表")
    default_timeout = _DIAGNOSTIC_TIMEOUTS.get(
        check, DIAGNOSTIC_DEFAULT_TIMEOUT_SECONDS
    )
    timeout = max(
        DIAGNOSTIC_MIN_TIMEOUT_SECONDS,
        min(
            DIAGNOSTIC_MAX_TIMEOUT_SECONDS,
            int(arguments.get("timeout_seconds") or default_timeout),
        ),
    )
    try:
        return run_remote(
            find_target(settings, alias),
            alias,
            template.format(**values),
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as exc:
        raise TimeoutError(
            f"诊断项 {check} 超过 {timeout} 秒未返回。可减小 lines、"
            f"改用 run_command 分段读取，或显式传 timeout_seconds"
            f"（{DIAGNOSTIC_MIN_TIMEOUT_SECONDS}-{DIAGNOSTIC_MAX_TIMEOUT_SECONDS}）。"
        ) from exc


def _run_command(arguments: dict[str, Any], settings: Settings) -> str:
    argv = validate_command(str(arguments.get("command") or ""), settings)
    timeout_seconds = int(arguments.get("timeout_seconds") or 25)
    max_output_chars = int(arguments.get("max_output_chars") or 12000)
    host = arguments["host"]
    return run_remote(
        find_target(settings, host),
        host,
        shlex.join(argv),
        timeout=timeout_seconds + 8,
        max_output_chars=max_output_chars,
    )


def build_run_shell_tool() -> Tool:
    """完全访问模式专用：任意 Shell（含 sudo -n），由命令策略判定。"""

    def run(arguments: dict[str, Any], settings: Settings) -> str:
        from ops_agent.shell_runtime import wrap_shell_command, probe_shell_dialect

        host = arguments["host"]
        command = str(arguments.get("command") or "")
        if len(command) > 8000:
            raise ValueError("命令不能超过 8000 字符")
        dialect = probe_shell_dialect(settings, host)
        if dialect == "sh":
            from ops_agent.command_policy_bash import has_bash_only

            if has_bash_only(command):
                raise ValueError("目标主机的 sh 不支持 bash 专有语法，命令未执行")
        wrapped = wrap_shell_command(dialect, command)
        timeout_seconds = int(arguments.get("timeout_seconds") or 60)
        max_output_chars = int(arguments.get("max_output_chars") or 20000)
        return run_remote(
            find_target(settings, host),
            host,
            wrapped,
            timeout=timeout_seconds + 8,
            max_output_chars=max_output_chars,
        )

    return Tool(
        name=RUN_SHELL_TOOL,
        description=(
            "完全访问模式的通用 Shell：在授权主机执行任意命令，支持管道、重定向、"
            "后台服务操作和 sudo -n。命令会先经过安全策略：灾难性命令（如 rm -rf /、"
            "格式化磁盘、关机）直接拒绝，命中用户规则时拒绝或请求确认。"
            "不要使用交互式命令；sudo 需要主机为当前 SSH 用户配置 NOPASSWD。"
        ),
        parameters={
            "type": "object",
            "properties": {
                "host": {
                    "type": "string",
                    "description": "目标主机别名（必须在授权列表内）",
                },
                "command": {
                    "type": "string",
                    "description": (
                        "任意 Shell 命令，支持管道和重定向，例如 "
                        "sudo -n systemctl restart nginx 或 "
                        "apt-get update && apt-get install -y htop"
                    ),
                },
                "timeout_seconds": {
                    "type": "integer",
                    "minimum": 5,
                    "maximum": 300,
                    "description": "命令超时秒数，默认 60",
                },
                "max_output_chars": {
                    "type": "integer",
                    "minimum": 1000,
                    "maximum": 200000,
                    "description": "最多返回字符数，默认 20000",
                },
            },
            "required": ["host", "command"],
        },
        runner=run,
        requires_approval=True,
        source="builtin",
        domain="shell",
        tags=("shell", "write", "destructive"),
        read_only=False,
        destructive=True,
        policy_driven=True,
        required_mode="full",
        required_mode_code="shell_not_full",
        required_mode_reason="当前模式不允许任意 Shell",
        required_mode_approval_reason="当前权限模式不允许任意 Shell，操作未执行",
        validator=_run_shell_validator,
        approval_summary=_run_shell_summary,
        content_trust="untrusted",
    )


def _restart_service(arguments: dict[str, Any], settings: Settings) -> str:
    service = arguments["service"]
    if not _SERVICE_NAME_RE.match(service):
        raise ValueError("服务名格式不合法")
    allowed = restartable_services_for(settings, arguments["host"])
    if service not in allowed:
        raise ValueError(f"服务 {service} 不在可重启列表")
    command = f"sudo -n systemctl restart {service}; sleep 1; systemctl is-active {service}"
    return _ssh(arguments["host"], command, settings)


# ---------- 领域参数校验（内核只做通用校验） ----------


def _host_validator(arguments: Mapping[str, Any], settings: Any) -> list[str]:
    host = arguments.get("host")
    if (
        isinstance(host, str)
        and settings is not None
        and host not in settings.target_hosts
    ):
        return [f"主机 {host} 不在授权列表 {settings.target_hosts}"]
    return []


def _service_problems(arguments: Mapping[str, Any]) -> list[str]:
    service = arguments.get("service")
    if isinstance(service, str) and not _SERVICE_NAME_RE.match(service):
        return ["服务名格式不合法"]
    return []


def _check_service_validator(
    arguments: Mapping[str, Any], settings: Any
) -> list[str]:
    return [*_host_validator(arguments, settings), *_service_problems(arguments)]


def _restart_service_validator(
    arguments: Mapping[str, Any], settings: Any
) -> list[str]:
    problems = [*_host_validator(arguments, settings), *_service_problems(arguments)]
    service = arguments.get("service")
    if isinstance(service, str):
        allowed = restartable_services_for(settings, str(arguments.get("host") or ""))
        if service not in allowed:
            problems.append(f"服务 {service} 不在可重启列表 {allowed}")
    return problems


def _diagnostic_validator(
    arguments: Mapping[str, Any], settings: Any
) -> list[str]:
    problems = _host_validator(arguments, settings)
    check = arguments.get("check")
    if isinstance(check, str) and check not in _DIAGNOSTIC_COMMANDS:
        problems.append(f"不支持的诊断项 {check}")
    if check == "service_logs":
        service = arguments.get("service")
        if not isinstance(service, str) or not service:
            problems.append("service_logs 需要 service")
        elif not _SERVICE_NAME_RE.match(service):
            problems.append("服务名格式不合法")
    lines = arguments.get("lines")
    if lines is not None and (
        not isinstance(lines, int) or isinstance(lines, bool) or not 1 <= lines <= 200
    ):
        problems.append("lines 必须是 1-200 的整数")
    problems.extend(
        _timeout_problems(
            arguments,
            minimum=DIAGNOSTIC_MIN_TIMEOUT_SECONDS,
            maximum=DIAGNOSTIC_MAX_TIMEOUT_SECONDS,
            output_min=1,
            output_max=1,
        )
    )
    return problems


def _timeout_problems(
    arguments: Mapping[str, Any],
    *,
    minimum: int,
    maximum: int,
    output_min: int,
    output_max: int,
) -> list[str]:
    problems: list[str] = []
    timeout_seconds = arguments.get("timeout_seconds")
    if timeout_seconds is not None and (
        not isinstance(timeout_seconds, int)
        or isinstance(timeout_seconds, bool)
        or not minimum <= timeout_seconds <= maximum
    ):
        problems.append(f"timeout_seconds 必须是 {minimum}-{maximum} 的整数")
    max_output_chars = arguments.get("max_output_chars")
    if max_output_chars is not None and (
        not isinstance(max_output_chars, int)
        or isinstance(max_output_chars, bool)
        or not output_min <= max_output_chars <= output_max
    ):
        problems.append(
            f"max_output_chars 必须是 {output_min}-{output_max} 的整数"
        )
    return problems


def _run_command_validator(
    arguments: Mapping[str, Any], settings: Any
) -> list[str]:
    problems = _host_validator(arguments, settings)
    command = arguments.get("command")
    if isinstance(command, str):
        try:
            validate_command(command, settings)
        except ValueError as exc:
            problems.append(str(exc))
    problems.extend(
        _timeout_problems(
            arguments, minimum=5, maximum=60, output_min=1000, output_max=20000
        )
    )
    return problems


def _restart_service_summary(arguments: Mapping[str, Any]) -> str:
    return f"重启服务 {arguments.get('service')}（主机 {arguments.get('host')}）"


def _run_shell_summary(arguments: Mapping[str, Any]) -> str:
    command = str(arguments.get("command") or "")
    return f"Shell 命令需要确认：{command[:500]}"


def _run_shell_validator(
    arguments: Mapping[str, Any], settings: Any
) -> list[str]:
    problems = _host_validator(arguments, settings)
    command = arguments.get("command")
    if not isinstance(command, str) or not command.strip():
        problems.append("command 不能为空")
    else:
        if "\x00" in command:
            problems.append("command 不能包含空字符")
        if len(command) > 20000:
            problems.append("command 不能超过 20000 字符")
    problems.extend(
        _timeout_problems(
            arguments, minimum=5, maximum=300, output_min=1000, output_max=200000
        )
    )
    return problems


# ---------- 工具目录 ----------


def build_ops_tools(*, repo: Any = None) -> dict[str, Tool]:
    from ops_agent.container_tools import build_container_tools

    tools = {
        "check_disk_usage": Tool(
            name="check_disk_usage",
            description="检查目标服务器根分区的磁盘使用率（只读）。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string", "description": "目标主机别名（必须在授权列表内）"},
                },
                "required": ["host"],
            },
            runner=_check_disk_usage,
            domain="server",
            tags=("disk", "readonly"),
            validator=_host_validator,
        ),
        "check_service_status": Tool(
            name="check_service_status",
            description="检查目标服务器上某个 systemd 服务的运行状态（只读）。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string", "description": "目标主机别名（必须在授权列表内）"},
                    "service": {"type": "string", "description": "systemd 服务名，例如 nginx"},
                },
                "required": ["host", "service"],
            },
            runner=_check_service_status,
            domain="service",
            tags=("service", "readonly"),
            validator=_check_service_validator,
        ),
        "list_running_services": Tool(
            name="list_running_services",
            description="列出目标服务器上正在运行的 systemd 服务（只读），最多返回 80 行。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string", "description": "目标主机别名（必须在授权列表内）"},
                },
                "required": ["host"],
            },
            runner=_list_running_services,
            domain="service",
            tags=("service", "readonly", "list"),
            validator=_host_validator,
        ),
        "run_diagnostic": Tool(
            name="run_diagnostic",
            description=(
                "在目标服务器上运行预置的只读诊断模板：内存、负载、inode、进程 TOP、失败服务、"
                "监听端口、网络接口、时间同步、最近错误、服务日志、OOM 事件。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string", "description": "目标主机别名（必须在授权列表内）"},
                    "check": {
                        "type": "string",
                        "enum": sorted(_DIAGNOSTIC_COMMANDS),
                        "description": "诊断项",
                    },
                    "service": {
                        "type": "string",
                        "description": "仅 service_logs 需要的 systemd 服务名",
                    },
                    "lines": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 200,
                        "description": "日志或进程行数，默认 40",
                    },
                    "timeout_seconds": {
                        "type": "integer",
                        "minimum": DIAGNOSTIC_MIN_TIMEOUT_SECONDS,
                        "maximum": DIAGNOSTIC_MAX_TIMEOUT_SECONDS,
                        "description": (
                            "命令超时秒数。默认按诊断项取值："
                            "journalctl 类 40s，systemctl 类 30s，其余 15-20s"
                        ),
                    },
                },
                "required": ["host", "check"],
            },
            runner=_run_diagnostic,
            domain="diagnostic",
            tags=("diagnostic", "readonly"),
            validator=_diagnostic_validator,
            # 诊断输出是目标机上的原始文本，可能被日志内容注入
            content_trust="untrusted",
        ),
        "run_command": Tool(
            name="run_command",
            description=(
                "在目标服务器执行受控只读命令。允许 docker ps/inspect/logs/stats、find、grep、"
                "tail/head/cat/ls/stat/du/wc、systemctl status/cat/show、journalctl、ss/ps/df/free/uptime/ip。"
                "禁止引号外的管道、重定向、命令串联和写操作；路径必须在允许目录内。"
                "适合定位容器/服务单元、查找并读取业务日志。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "host": {
                        "type": "string",
                        "description": "目标主机别名（必须在授权列表内）",
                    },
                    "command": {
                        "type": "string",
                        "description": (
                            "单条只读命令，例如 docker logs --tail 200 embykeeper；"
                            "find /opt -maxdepth 3 -name '*.log'；"
                            "grep -n '签到' /opt/embykeeper/logs/app.log"
                        ),
                    },
                    "timeout_seconds": {
                        "type": "integer",
                        "minimum": 5,
                        "maximum": 60,
                        "description": "命令超时秒数，默认 25",
                    },
                    "max_output_chars": {
                        "type": "integer",
                        "minimum": 1000,
                        "maximum": 20000,
                        "description": "最多返回字符数，默认 12000",
                    },
                },
                "required": ["host", "command"],
            },
            runner=_run_command,
            requires_approval=False,
            domain="diagnostic",
            tags=("command", "diagnostic", "readonly"),
            policy_driven=True,
            validator=_run_command_validator,
            # 命令输出（日志、配置、容器信息）完全由被检查系统决定
            content_trust="untrusted",
        ),
        "restart_service": Tool(
            name="restart_service",
            description="重启目标服务器上的某个 systemd 服务（写操作，需要人工审批）。仅能操作授权列表内的服务。",
            parameters={
                "type": "object",
                "properties": {
                    "host": {"type": "string", "description": "目标主机别名（必须在授权列表内）"},
                    "service": {
                        "type": "string",
                        "description": "systemd 服务名，必须在可重启授权列表内",
                    },
                },
                "required": ["host", "service"],
            },
            runner=_restart_service,
            requires_approval=True,
            domain="service",
            tags=("service", "write", "destructive"),
            read_only=False,
            destructive=True,
            policy_driven=True,
            validator=_restart_service_validator,
            approval_summary=_restart_service_summary,
        ),
    }
    tools.update(build_container_tools())
    if repo is not None:
        from ops_agent.ops_toolkit import build_ops_repo_tools

        tools.update(build_ops_repo_tools(repo))
    return tools


def build_registry(*, repo: Any = None, embedder: Any = None) -> dict[str, Tool]:
    """装配入口：内核工具 + 已注册扩展包贡献的工具。"""

    knowledge_search = None
    if repo is not None:

        def knowledge_search(query: str, top_k: int, settings: Any) -> str:
            from core.rag import format_search_results, search_knowledge

            results = search_knowledge(
                repo,
                embedder,
                query=query,
                top_k=top_k,
                visibility=settings.knowledge_scope,
                workspace_id=getattr(settings, "knowledge_workspace_id", None),
            )
            return format_search_results(results)

    tools = build_core_tools(
        repo=repo,
        knowledge_search=knowledge_search,
    )
    from ops_agent.extensions import register_default_extensions

    register_default_extensions()
    tools.update(
        collect_tools(ExtensionContext(repo=repo, embedder=embedder))
    )
    return tools


__all__ = [
    "AGENT_DELEGATION_TOOL",
    "READ_CONTEXT_REF_TOOL",
    "RUN_SHELL_TOOL",
    "SEARCH_SESSION_HISTORY_TOOL",
    "Tool",
    "ToolExecution",
    "UPDATE_PLAN_TOOL",
    "build_ops_tools",
    "build_registry",
    "build_run_shell_tool",
    "dangerous_command_reason",
    "requires_approval_for",
    "tool_schemas",
    "validate_arguments",
    "validate_command",
]
