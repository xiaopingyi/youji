"""SSH 目标解析与远程命令执行。"""

from __future__ import annotations

import logging
import os
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

from ops_agent.config import ServerTarget, Settings

logger = logging.getLogger(__name__)
SSH_TIMEOUT_SECONDS = 15
MAX_OUTPUT_CHARS = 2000


def find_target(settings: Settings, alias: str) -> ServerTarget | None:
    for target in settings.server_targets:
        if target.alias == alias:
            return target
    return None


def restartable_services_for(settings: Settings, alias: str) -> tuple[str, ...]:
    target = find_target(settings, alias)
    if target is not None:
        return target.restartable_services
    return settings.restartable_services


def ssh_argv(target: ServerTarget | None, alias: str, command: str) -> list[str]:
    args = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8"]
    destination = alias
    if target is not None:
        if target.identity_file:
            args += ["-i", target.identity_file, "-o", "IdentitiesOnly=yes"]
        if target.address:
            destination = (
                f"{target.ssh_user}@{target.address}" if target.ssh_user else target.address
            )
            if target.ssh_port and target.ssh_port != 22:
                args += ["-p", str(target.ssh_port)]
    args += [destination, command]
    return args


def _can_use_system_chain(target: ServerTarget) -> bool:
    if not target.jump_chain:
        return False
    if getattr(target, "compat_mode", "native") == "tssh":
        return False
    if target.otp_secret or target.auth_method not in ("key", "agent"):
        return False
    if target.password:
        return False
    for node in target.jump_chain:
        if node.auth_method not in ("key", "agent"):
            return False
        if node.password or node.otp_secret:
            return False
    return True


def _ssh_config_value(value: str) -> str:
    return f'"{value}"' if any(char.isspace() for char in value) else value


def build_system_chain_config(target: ServerTarget) -> str:
    if not target.address or not target.ssh_user:
        raise ValueError("系统 SSH 链路缺少目标地址或用户")
    lines = [
        "Host ops-agent-target",
        f"  HostName {_ssh_config_value(target.address)}",
        f"  User {_ssh_config_value(target.ssh_user)}",
        f"  Port {int(target.ssh_port or 22)}",
    ]
    if target.identity_file:
        lines.append(f"  IdentityFile {_ssh_config_value(target.identity_file)}")
        lines.append("  IdentitiesOnly yes")
    jump_names = [
        f"ops-agent-jump-{index}" for index in range(len(target.jump_chain))
    ]
    if jump_names:
        lines.append("  ProxyJump " + ",".join(jump_names))
    for index, node in enumerate(target.jump_chain):
        if not node.address or not node.ssh_user:
            raise ValueError(f"跳板节点 {node.alias} 缺少地址或用户")
        lines.extend(
            [
                "",
                f"Host ops-agent-jump-{index}",
                f"  HostName {_ssh_config_value(node.address)}",
                f"  User {_ssh_config_value(node.ssh_user)}",
                f"  Port {int(node.ssh_port or 22)}",
            ]
        )
        if node.identity_file:
            lines.append(f"  IdentityFile {_ssh_config_value(node.identity_file)}")
            lines.append("  IdentitiesOnly yes")
    return "\n".join(lines) + "\n"


def run_remote_system_chain(
    target: ServerTarget, command: str, timeout: int
) -> tuple[str, str]:
    config = build_system_chain_config(target)
    with tempfile.TemporaryDirectory(prefix="ops-agent-ssh-") as temporary:
        config_path = Path(temporary) / "config"
        config_path.write_text(config, encoding="utf-8")
        config_path.chmod(0o600)
        completed = subprocess.run(
            [
                "/usr/bin/ssh",
                "-F",
                str(config_path),
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=8",
                "ops-agent-target",
                command,
            ],
            capture_output=True,
            text=True,
            timeout=timeout,
            stdin=subprocess.DEVNULL,
        )
    return completed.stdout, completed.stderr


def run_remote(
    target: ServerTarget | None,
    alias: str,
    command: str,
    *,
    timeout: int = SSH_TIMEOUT_SECONDS,
    max_output_chars: int = MAX_OUTPUT_CHARS,
) -> str:
    # 已注册且启用的常驻被控端优先接管；没有端点时继续走原 SSH 链路。
    from ops_agent.ops.agent_transport import try_run_remote

    agent_output = try_run_remote(
        alias, command, timeout=timeout, max_output_chars=max_output_chars
    )
    if agent_output is not None:
        return agent_output
    if target is not None and getattr(target, "compat_mode", "native") == "native_tssh":
        from ops_agent.tssh_compat import run_native_target

        stdout, stderr = run_native_target(
            target, command, timeout=timeout
        )
        return _format_output(stdout, stderr, max_output_chars)
    if target is not None and getattr(target, "compat_mode", "native") == "tssh":
        from ops_agent.tssh_compat import run_tssh

        stdout, stderr = run_tssh(target, command, timeout=timeout)
        return _format_output(stdout, stderr, max_output_chars)
    if target is not None and (
        getattr(target, "jump_chain", ())
        or getattr(target, "otp_secret", None)
    ):
        if _can_use_system_chain(target):
            stdout, stderr = run_remote_system_chain(target, command, timeout)
            return _format_output(stdout, stderr, max_output_chars)
        from ops_agent.ssh_chain import run_remote_chain

        stdout, stderr = run_remote_chain(target, command, timeout=timeout)
        return _format_output(stdout, stderr, max_output_chars)
    if target is not None and getattr(target, "auth_method", "agent") == "password":
        stdout, stderr = _run_remote_password(target, command, timeout)
        return _format_output(stdout, stderr, max_output_chars)
    completed = subprocess.run(
        ssh_argv(target, alias, command),
        capture_output=True,
        text=True,
        timeout=timeout,
        stdin=subprocess.DEVNULL,
    )
    return _format_output(completed.stdout, completed.stderr, max_output_chars)


def _format_output(stdout: str, stderr: str, max_output_chars: int) -> str:
    output = (stdout + stderr).strip()
    if not output:
        return "(无输出)"
    if len(output) <= max_output_chars:
        return output
    marker = "\n...[输出已截断]"
    return output[: max(0, max_output_chars - len(marker))] + marker


class _AcceptNewHostKeyPolicy:
    """首次连接接受并记录主机指纹；已记录过的指纹变化仍会被 Paramiko 拒绝。"""

    def __init__(self) -> None:
        self.new_keys: list[tuple[str, Any]] = []

    def missing_host_key(self, client: Any, hostname: str, key: Any) -> None:
        self.new_keys.append((hostname, key))


def _remember_new_host_keys(
    entries: list[tuple[str, Any]], known_hosts_path: Path
) -> None:
    if not entries:
        return
    try:
        known_hosts_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(
            known_hosts_path,
            os.O_WRONLY | os.O_CREAT | os.O_APPEND,
            0o600,
        )
        with os.fdopen(fd, "a", encoding="utf-8") as handle:
            for hostname, key in entries:
                handle.write(f"{hostname} {key.get_name()} {key.get_base64()}\n")
    except OSError:
        logger.warning("无法写入 SSH known_hosts：%s", known_hosts_path, exc_info=True)


def _negotiated_new_host_keys(
    client: Any, policy: _AcceptNewHostKeyPolicy
) -> list[tuple[str, Any]]:
    if not policy.new_keys or not hasattr(client, "get_transport"):
        return policy.new_keys
    transport = client.get_transport()
    remote_key = transport.get_remote_server_key() if transport is not None else None
    if remote_key is None:
        return policy.new_keys
    negotiated = remote_key.get_base64()
    return [
        (hostname, key)
        for hostname, key in policy.new_keys
        if key.get_base64() == negotiated
    ]


def _run_remote_password(
    target: ServerTarget, command: str, timeout: int
) -> tuple[str, str]:
    try:
        import paramiko
    except ImportError as exc:
        raise RuntimeError("密码认证需要安装 paramiko") from exc
    if not target.address or not target.ssh_user or not target.password:
        raise ValueError("密码认证缺少服务器地址、SSH 用户或密码")

    client = paramiko.SSHClient()
    client.load_system_host_keys()
    policy = _AcceptNewHostKeyPolicy()
    client.set_missing_host_key_policy(policy)
    known_hosts_path = Path.home() / ".ssh" / "known_hosts"
    connect_timeout = max(1, min(8, timeout))
    try:
        client.connect(
            hostname=target.address,
            port=target.ssh_port or 22,
            username=target.ssh_user,
            password=target.password,
            timeout=connect_timeout,
            banner_timeout=connect_timeout,
            auth_timeout=connect_timeout,
            look_for_keys=False,
            allow_agent=False,
        )
        _remember_new_host_keys(_negotiated_new_host_keys(client, policy), known_hosts_path)
        _stdin, stdout, stderr = client.exec_command(command, timeout=timeout)
        out = stdout.read().decode("utf-8", "replace")
        err = stderr.read().decode("utf-8", "replace")
        stdout.channel.recv_exit_status()
        return out, err
    finally:
        client.close()


def test_target(target: ServerTarget) -> dict[str, Any]:
    started_at = time.perf_counter()
    steps: list[dict[str, Any]] = []
    compat = getattr(target, "compat_mode", "native") == "tssh"
    native_tssh = getattr(target, "compat_mode", "native") == "native_tssh"
    try:
        if native_tssh:
            from ops_agent.tssh_compat import run_native_target

            steps.append(
                {
                    "node": target.alias,
                    "stage": "tssh",
                    "status": "running",
                    "detail": "本机 tssh 配置 + PTY Shell",
                }
            )
            stdout, stderr = run_native_target(
                target,
                "echo __ops_agent_ok__",
                timeout=20,
                trace=steps,
            )
            steps[-1]["status"] = "ok"
            steps[-1]["detail"] = "本机 tssh 连接成功"
            output = _format_output(stdout, stderr, 2000)
        elif compat:
            from ops_agent.tssh_compat import run_tssh

            stdout, stderr = run_tssh(
                target,
                "echo __ops_agent_ok__",
                timeout=20,
                trace=steps,
            )
            output = _format_output(stdout, stderr, 2000)
        elif getattr(target, "jump_chain", ()) or getattr(
            target, "otp_secret", None
        ):
            if _can_use_system_chain(target):
                steps.append(
                    {
                        "node": target.alias,
                        "stage": "tunnel",
                        "status": "running",
                        "detail": "系统 OpenSSH 多级链路（ProxyJump）",
                    }
                )
                stdout, stderr = run_remote_system_chain(
                    target,
                    "echo __ops_agent_ok__",
                    timeout=12,
                )
                steps[-1]["status"] = "ok"
                steps[-1]["detail"] = "系统 SSH 链路成功"
                output = _format_output(stdout, stderr, 2000)
            else:
                from ops_agent.ssh_chain import run_remote_chain

                stdout, stderr = run_remote_chain(
                    target,
                    "echo __ops_agent_ok__",
                    timeout=12,
                    trace=steps,
                )
                output = _format_output(stdout, stderr, 2000)
        else:
            steps.append(
                {
                    "node": target.alias,
                    "stage": "direct",
                    "status": "running",
                    "detail": "系统 SSH 直连",
                }
            )
            output = run_remote(
                target, target.alias, "echo __ops_agent_ok__", timeout=12
            )
            steps[-1]["status"] = "ok"
            steps[-1]["detail"] = "SSH 直连成功"
    except subprocess.TimeoutExpired:
        steps.append(
            {
                "node": target.alias,
                "stage": "direct",
                "status": "failed",
                "detail": "SSH 连接超时（12 秒）",
            }
        )
        return {"ok": False, "error": "SSH 连接超时（12 秒）", "steps": steps}
    except Exception as exc:
        if not any(step.get("status") == "failed" for step in steps):
            steps.append(
                {
                    "node": target.alias,
                    "stage": "compat" if compat else "direct",
                    "status": "failed",
                    "detail": str(exc)[:600],
                }
            )
        return {"ok": False, "error": str(exc)[:1200], "steps": steps}
    return {
        "ok": "__ops_agent_ok__" in output,
        "latency_ms": int((time.perf_counter() - started_at) * 1000),
        "output": output[:500],
        "steps": steps,
    }
