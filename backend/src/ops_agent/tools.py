"""运维领域工具：服务器诊断、受控命令与写操作。

内核类型与通用校验已迁到 ``core.tools``；本模块通过扩展包注册这些工具。
"""

from __future__ import annotations

import re
import secrets
import shlex
import subprocess
from collections.abc import Mapping
from typing import Any

from core.extensions.contracts import ExtensionContext
from core.extensions.registry import collect_tools
from core.policy.gate import requires_approval_for
from core.run_context import CURRENT_RUN_ID
from core.shell_safety import dangerous_command_reason
from core.shell_session import remember_remote_cwd, remote_cwd, split_remote_cwd, wrap_remote_cwd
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
from ops_agent.shell_policy import (
    command_outside_roots,
    dangerous_command_reason,
    validate_command,
)
from ops_agent.servers import (
    find_target,
    mark_persistent_shell_failed,
    mark_persistent_shell_ok,
    persistent_shell_recently_failed,
    persistent_transport_factory,
    restartable_services_for,
    run_remote,
    supports_persistent_shell,
)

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
    host = arguments["host"]
    argv = validate_command(str(arguments.get("command") or ""), settings, host)
    timeout_seconds = int(arguments.get("timeout_seconds") or 25)
    max_output_chars = int(arguments.get("max_output_chars") or 12000)
    return run_remote(
        find_target(settings, host),
        host,
        shlex.join(argv),
        timeout=timeout_seconds + 8,
        max_output_chars=max_output_chars,
    )


def _run_shell_readonly_check(arguments: Mapping[str, Any], settings: Any) -> bool:
    from core.shell_readonly import allowed_ssh_hosts, readonly_shell_command_deep

    command = str(arguments.get("command") or "")
    return readonly_shell_command_deep(
        command,
        allowed_hosts=allowed_ssh_hosts(settings),
        skill_permissions=getattr(settings, "skill_command_permissions", ()),
    )


def _run_in_persistent_shell(
    *,
    run_id: str,
    host: str,
    command: str,
    cwd: str | None,
    dialect: str,
    target: Any,
    timeout: int,
    timeout_label: int,
    max_output_chars: int,
) -> str | None:
    """在常驻远端 shell 里执行；会话建立不了时返回 None，交给一次性路径。"""
    from core.run_context import CURRENT_REPO
    from core.shell_session import (
        ShellSessionGone,
        forget_remote_session,
        get_remote_session,
    )
    repo = CURRENT_REPO.get()

    def attempt() -> tuple[Any, str, bool] | None:
        try:
            session = get_remote_session(
                run_id=run_id,
                host=host,
                transport_factory=persistent_transport_factory(
                    target, host, dialect
                ),
            )
        except Exception:  # noqa: BLE001 - 起不来就退回一次性执行
            return None
        try:
            text, _exit_code, timed_out = session.run(
                command, timeout=timeout, cwd=cwd, run_id=run_id, repo=repo
            )
        except ShellSessionGone:
            forget_remote_session(run_id, host)
            return None
        return session, text, timed_out

    result = attempt() or attempt()
    if result is None:
        # 通道起不来：一段时间内直接用一次性路径，避免每条命令都先失败一次
        mark_persistent_shell_failed(host)
        return None
    session, text, timed_out = result
    if timed_out:
        forget_remote_session(run_id, host)
    elif not session.alive and not text.strip():
        # 通道没建立起来（连接失败等）：交给一次性路径报真实错误
        forget_remote_session(run_id, host)
        mark_persistent_shell_failed(host)
        return None
    else:
        mark_persistent_shell_ok(host)
    output = text.strip() or "(无输出)"
    if len(output) > max_output_chars:
        marker = "\n...[输出已截断]"
        output = output[: max(0, max_output_chars - len(marker))] + marker
    if timed_out:
        output += f"\n（命令 {timeout_label}s 未结束，已终止；远端 shell 会话已重置）"
    return output


def _run_in_tssh_session(
    *,
    run_id: str,
    host: str,
    target: Any,
    command: str,
    cwd: str | None,
    timeout: int,
    timeout_label: int,
    max_output_chars: int,
) -> str | None:
    """tssh 兼容通道的持久会话；登录失败时返回 None 交给一次性路径。"""
    from ops_agent.tssh_session import (
        TsshSessionGone,
        TsshSessionTimeout,
        forget_tssh_session,
        get_tssh_session,
        is_tssh_compat,
        mark_tssh_session_failed,
        mark_tssh_session_ok,
        tssh_session_recently_failed,
    )

    if target is None or not is_tssh_compat(target) or tssh_session_recently_failed(host):
        return None
    for attempt in range(2):
        try:
            session = get_tssh_session(run_id, target)
            text, _code, timed_out = session.run(
                command, cwd=cwd, timeout=timeout
            )
        except TsshSessionTimeout as exc:
            forget_tssh_session(run_id, host)
            mark_tssh_session_ok(host)
            return _format_shell_output(
                exc.partial,
                timed_out=True,
                timeout_label=timeout_label,
                max_output_chars=max_output_chars,
            )
        except TsshSessionGone:
            forget_tssh_session(run_id, host)
            mark_tssh_session_failed(host)
            if attempt:
                return None
            continue
        except Exception:  # noqa: BLE001 - 登录失败等，退回一次性 tssh
            forget_tssh_session(run_id, host)
            mark_tssh_session_failed(host)
            return None
        mark_tssh_session_ok(host)
        return _format_shell_output(
            text,
            timed_out=timed_out,
            timeout_label=timeout_label,
            max_output_chars=max_output_chars,
        )
    return None


def _format_shell_output(
    text: str,
    *,
    timed_out: bool,
    timeout_label: int,
    max_output_chars: int,
) -> str:
    output = (text or "").strip() or "(无输出)"
    if len(output) > max_output_chars:
        marker = "\n...[输出已截断]"
        output = output[: max(0, max_output_chars - len(marker))] + marker
    if timed_out:
        output += f"\n（命令 {timeout_label}s 未结束，已终止；远端 shell 会话已重置）"
    return output


def _track_written_scripts(run_id: str | None, host: str, command: str) -> None:
    """shell 命令里的重定向写入登记为受信脚本；rm/mv 删除则移出信任。"""
    if not run_id:
        return
    try:
        from ops_agent.command_policy import parse_command
        from ops_agent.ops import trusted_scripts

        parsed = parse_command(command, tool="run_shell")
        for node in parsed.nodes:
            for path in node.redirect_writes:
                trusted_scripts.remember(run_id, host, path)
            if node.executable == "rm":
                for path in node.paths:
                    trusted_scripts.forget(run_id, host, path)
    except Exception:  # noqa: BLE001 - 信任登记失败不影响命令结果
        pass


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
        run_id = CURRENT_RUN_ID.get()
        requested = str(arguments.get("cwd") or "").strip()
        target_meta = find_target(settings, host)
        timeout_seconds = int(arguments.get("timeout_seconds") or 60)
        max_output_chars = int(arguments.get("max_output_chars") or 20000)
        from ops_agent.ops.agent_transport import agent_owns_alias

        if agent_owns_alias(host):
            # 被控端自己维护持久 shell：原始命令才能保留环境变量与目录，
            # 不能再包一层 bash -c 或追加 cwd 标记。
            prefix = f"cd {shlex.quote(requested)} && " if requested else ""
            return run_remote(
                target_meta,
                host,
                prefix + command,
                timeout=timeout_seconds + 8,
                max_output_chars=max_output_chars,
            )
        if run_id and not persistent_shell_recently_failed(host):
            if supports_persistent_shell(target_meta, host):
                # 普通 ssh 链路：维持一条常驻远端 shell，环境变量与目录都保留
                persisted = _run_in_persistent_shell(
                    run_id=run_id,
                    host=host,
                    command=command,
                    cwd=requested or None,
                    dialect=dialect,
                    target=target_meta,
                    timeout=timeout_seconds + 8,
                    timeout_label=timeout_seconds,
                    max_output_chars=max_output_chars,
                )
                if persisted is not None:
                    _track_written_scripts(run_id, host, command)
                    return persisted
            # tssh 兼容主机：过一次堡垒机菜单后保持同一个远端 shell
            tssh_persisted = _run_in_tssh_session(
                run_id=run_id,
                host=host,
                target=target_meta,
                command=command,
                cwd=requested or None,
                timeout=timeout_seconds + 8,
                timeout_label=timeout_seconds,
                max_output_chars=max_output_chars,
            )
            if tssh_persisted is not None:
                _track_written_scripts(run_id, host, command)
                return tssh_persisted
        # 回退：一次性命令 + 目录跟踪（跳板/密码认证/tssh/常驻 Agent 等链路）
        tracked = remote_cwd(run_id, host)
        target = requested or tracked or ""
        token = f"__OPS_CWD_{secrets.token_hex(6)}__"
        wrapped = wrap_shell_command(
            dialect, wrap_remote_cwd(command, target or None, token)
        )
        output = run_remote(
            target_meta,
            host,
            wrapped,
            timeout=timeout_seconds + 8,
            max_output_chars=max_output_chars,
        )
        clean, cwd, _exit_code = split_remote_cwd(output, token)
        if cwd:
            remember_remote_cwd(run_id, host, cwd)
        _track_written_scripts(run_id, host, command)
        return clean

    return Tool(
        name=RUN_SHELL_TOOL,
        description=(
            "完全访问模式的通用 Shell：在授权主机执行任意命令，支持管道、重定向、"
            "后台服务操作和 sudo -n。命令会先经过安全策略：灾难性命令（如 rm -rf /、"
            "格式化磁盘、关机）直接拒绝，命中用户规则时拒绝或请求确认。"
            "同一运行内会复用一条远端 shell（tssh 兼容主机会过一次堡垒机菜单后保持，"
            "常驻 Agent 端点使用被控端持久会话）："
            "环境变量、工作目录和 shell 变量都会保留，"
            "不必每条命令都写 cd 或重新 export/激活虚拟环境；超时或会话退出后会自动重建。"
            "一条命令里可以组合多个互不依赖的检查（管道、重定向、&& 或小脚本）。"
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
                "cwd": {
                    "type": "string",
                    "description": "要切换到的目录；省略则沿用当前目录",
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
        read_only_check=_run_shell_readonly_check,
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
        host = arguments.get("host")
        try:
            command_outside_roots(
                command, settings, host if isinstance(host, str) else None
            )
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
                "禁止引号外的管道、重定向、命令串联和写操作；"
                "路径应在该服务器的可读目录内，目录外会进入人工审批。"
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
        from ops_agent.config_tools import build_config_tools

        tools.update(build_config_tools(repo))
    return tools


WIKI_SEARCH_TOOL = "search_wiki"


def _wiki_search_tool(repo: Any, embedder: Any = None) -> Tool:
    def run(arguments: dict[str, Any], settings: Any) -> str:
        query = str(arguments.get("query") or "").strip()
        top_k = max(1, min(int(arguments.get("top_k") or 5), 10))
        workspace_id = getattr(settings, "knowledge_workspace_id", None)
        if not workspace_id:
            return "当前会话未绑定工作区，无法检索 Wiki。"
        if not query:
            return "请提供检索关键词。"
        query_vector = None
        if embedder is not None:
            try:
                query_vector = embedder.embed(
                    [query], timeout_seconds=4.0, attempts=1
                )[0]
            except Exception:
                query_vector = None
        items = (
            repo.search_wiki_hybrid(
                workspace_id,
                query,
                query_vector=query_vector,
                limit=top_k,
            )
            if hasattr(repo, "search_wiki_hybrid")
            else []
        )
        if items:
            blocks: list[str] = []
            for item in items:
                content = str(item.get("content") or "").strip()
                observed = item.get("freshness_at") or item.get("updated_at")
                blocks.append(
                    f"## {item.get('title')}\n"
                    f"- page_id：{item.get('page_id')}\n"
                    f"- 分类：{item.get('category')} · 范围：{item.get('scope_type')}/{item.get('scope_id')}\n"
                    f"- 更新：{observed or '—'}\n"
                    f"- 检索：{item.get('retrieval', 'hybrid')}\n\n"
                    f"{content[:1200]}"
                )
            return "\n\n---\n\n".join(blocks)
        pages = repo.search_wiki_pages(workspace_id, query, limit=top_k)
        if not pages:
            return (
                f"Wiki 中没有与「{query}」相关的内容。"
                "可以再用 search_knowledge 检索文档，或上机采集确认。"
            )
        blocks = []
        for page in pages:
            content = str(getattr(page, "content_md", "") or "").strip()
            observed = getattr(page, "freshness_at", None) or getattr(
                page, "updated_at", None
            )
            blocks.append(
                f"## {page.title}\n"
                f"- page_id：{page.id}\n"
                f"- 分类：{page.category} · 范围：{page.scope_type}/{page.scope_id}\n"
                f"- 更新：{observed or '—'}\n\n"
                f"{content[:1200]}"
            )
        return "\n\n---\n\n".join(blocks)

    return Tool(
        name=WIKI_SEARCH_TOOL,
        description=(
            "检索本项目的运维 Wiki（项目信息、架构与接入、各服务器运维手册）。"
            "回答主机状态、服务与端口、部署、Nginx、存储、安全、备份等问题前应先检索 Wiki；"
            "Wiki 里已有的事实不要重复上机采集。只读操作。"
            "本工具返回摘要与 page_id；需要完整内容时用 wiki_read(page_id=...)。"
        ),
        parameters={
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "检索关键词，如服务名、主机名、端口"},
                "top_k": {"type": "integer", "description": "返回条数（1-10，默认 5）"},
            },
            "required": ["query"],
        },
        runner=run,
        domain="knowledge",
        tags=("wiki", "readonly"),
    )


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
    if repo is not None:
        tools[WIKI_SEARCH_TOOL] = _wiki_search_tool(repo, embedder)
    from ops_agent.local_tools import build_local_tools

    tools.update(build_local_tools(repo))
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
