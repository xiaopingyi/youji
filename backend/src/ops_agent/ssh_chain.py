"""多级 SSH 链路：direct-tcpip 跳板、主机指纹校验与 TOTP 认证。"""

from __future__ import annotations

import logging
import os
import socket
import time
from pathlib import Path
from typing import Any, Iterable

from ops_agent.config import ServerTarget
from ops_agent.otp import OtpError, totp_code

logger = logging.getLogger(__name__)


class SshChainError(RuntimeError):
    pass


def friendly_error(exc: Exception | str) -> str:
    raw = str(exc)
    lowered = raw.lower()
    if "no acceptable host key" in lowered:
        detail = (
            "SSH 主机密钥算法不兼容；服务器可能只提供旧版 ssh-rsa，"
            "当前 Paramiko 默认不接受。建议目标启用 rsa-sha2/ed25519，"
            "或改用支持旧算法且能处理登录交互的 SSH 客户端"
        )
    elif "error reading ssh protocol banner" in lowered:
        detail = (
            "SSH 协议握手失败；端口没有返回 SSH banner，"
            "可能不是 SSH 端口或被网关拦截"
        )
    elif "connect failed" in lowered:
        detail = "跳板机无法连接目标地址；请检查目标端口和跳板内网路由"
    elif "authentication" in lowered or "auth fail" in lowered:
        detail = "SSH 认证失败；请检查密码、密钥、OTP 和目标账号"
    elif "timed out" in lowered or "timeout" in lowered:
        detail = "SSH 连接或执行超时"
    else:
        detail = "SSH 链路失败"
    return f"{detail}（原始错误：{raw[:300]}）"


def _has_failure(trace: list[dict[str, Any]] | None) -> bool:
    return bool(trace and any(item.get("status") == "failed" for item in trace))


def _trace(
    trace: list[dict[str, Any]] | None,
    node: ServerTarget | None,
    stage: str,
    status: str,
    detail: str = "",
    started_at: float | None = None,
) -> None:
    if trace is None:
        return
    item: dict[str, Any] = {
        "node": node.alias if node is not None else None,
        "stage": stage,
        "status": status,
        "detail": detail,
    }
    if started_at is not None:
        item["duration_ms"] = int((time.perf_counter() - started_at) * 1000)
    trace.append(item)


def resolve_chain(target: ServerTarget) -> list[ServerTarget]:
    chain = list(target.jump_chain) + [target]
    seen: set[str] = set()
    for node in chain:
        if node.alias in seen:
            raise SshChainError("SSH 链路存在环路")
        seen.add(node.alias)
        if not node.address or not node.ssh_user:
            raise SshChainError(f"节点 {node.alias} 缺少地址或 SSH 用户")
        if node.auth_method not in ("password", "key", "agent"):
            raise SshChainError(f"节点 {node.alias} 的认证方式不受支持")
    return chain


def _host_key_names(node: ServerTarget) -> list[str]:
    host = str(node.address or "")
    port = int(node.ssh_port or 22)
    names = [host]
    if port != 22:
        names.insert(0, f"[{host}]:{port}")
    return names


def _known_hosts() -> Any:
    import paramiko

    known = paramiko.HostKeys()
    for path in (
        Path.home() / ".ssh" / "known_hosts",
        Path("/etc/ssh/ssh_known_hosts"),
    ):
        if not path.exists():
            continue
        try:
            known.load(str(path))
        except (OSError, paramiko.SSHException):
            logger.warning("无法读取 SSH known_hosts：%s", path, exc_info=True)
    return known


def _remember_host_key(node: ServerTarget, key: Any) -> None:
    path = Path.home() / ".ssh" / "known_hosts"
    names = _host_key_names(node)
    name = names[0]
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as handle:
            handle.write(f"{name} {key.get_name()} {key.get_base64()}\n")
    except OSError:
        logger.warning("无法写入 SSH known_hosts：%s", path, exc_info=True)


def _verify_host_key(node: ServerTarget, key: Any) -> None:
    known = _known_hosts()
    found = False
    matched = False
    for name in _host_key_names(node):
        entries = known.lookup(name)
        if not entries:
            continue
        found = True
        candidate = entries.get(key.get_name())
        if candidate is not None and candidate.asbytes() == key.asbytes():
            matched = True
            break
    if found and not matched:
        raise SshChainError(
            f"节点 {node.alias} 的主机指纹与 known_hosts 不一致，已拒绝连接"
        )
    if not found:
        _remember_host_key(node, key)


def _current_code(node: ServerTarget) -> str:
    if not node.otp_secret:
        raise SshChainError(f"节点 {node.alias} 需要动态口令，但未关联凭据")
    try:
        code, _remaining = totp_code(
            node.otp_secret,
            period=node.otp_period,
            digits=node.otp_digits,
            algorithm=node.otp_algorithm,
        )
    except OtpError as exc:
        raise SshChainError(
            f"节点 {node.alias} 的动态口令不可用：{exc}"
        ) from exc
    return code


def _interactive_answers(
    node: ServerTarget, prompts: Iterable[tuple[str, bool]]
) -> list[str]:
    password = node.password or ""
    answers: list[str] = []
    code: str | None = None
    for prompt, _echo in prompts:
        lowered = str(prompt or "").lower()
        otp_prompt = any(
            key in lowered
            for key in (
                "otp",
                "one-time",
                "verification",
                "dynamic",
                "token",
                "code",
                "验证码",
                "动态",
                "口令",
            )
        )
        password_prompt = any(
            key in lowered for key in ("password", "passwd", "密码")
        )
        if otp_prompt and password_prompt:
            if node.otp_mode == "append_password" and password:
                answers.append(password + _current_code(node))
            elif password:
                answers.append(password)
            else:
                answers.append(_current_code(node))
        elif otp_prompt:
            code = code or _current_code(node)
            answers.append(code)
        elif password_prompt:
            if not password:
                raise SshChainError(
                    f"节点 {node.alias} 的服务器要求密码，但没有可用密码"
                )
            answers.append(password)
        else:
            if password:
                answers.append(password)
            elif node.otp_secret:
                code = code or _current_code(node)
                answers.append(code)
            else:
                raise SshChainError(
                    f"节点 {node.alias} 要求交互认证，但没有可用凭据"
                )
    return answers


def _interactive_handler(node: ServerTarget):
    rounds = 0

    def handler(_title: str, _instructions: str, prompts: list[tuple[str, bool]]):
        nonlocal rounds
        rounds += 1
        if rounds > 4:
            raise SshChainError(f"节点 {node.alias} 的交互认证次数过多")
        return _interactive_answers(node, prompts)

    return handler


def _auth_interactive(transport: Any, node: ServerTarget) -> None:
    import paramiko

    try:
        transport.auth_interactive(
            node.ssh_user or "", _interactive_handler(node)
        )
    except paramiko.BadAuthenticationType as exc:
        allowed = ", ".join(getattr(exc, "allowed_types", None) or [])
        raise SshChainError(
            f"节点 {node.alias} 不支持交互式 OTP 认证"
            + (f"（服务器允许：{allowed}）" if allowed else "")
        ) from exc
    except paramiko.AuthenticationException as exc:
        raise SshChainError(f"节点 {node.alias} 认证失败") from exc


def _load_private_key(path: str) -> Any:
    import paramiko

    try:
        return paramiko.PKey.from_path(str(Path(path).expanduser()))
    except paramiko.PasswordRequiredException as exc:
        raise SshChainError("私钥已加密，无法在后台自动解锁") from exc
    except (OSError, paramiko.SSHException) as exc:
        raise SshChainError(f"无法读取 SSH 私钥：{path}") from exc


def _agent_keys() -> tuple[Any, list[Any]]:
    import paramiko

    try:
        agent = paramiko.Agent()
        return agent, list(agent.get_keys())
    except Exception as exc:
        logger.info("无法读取 SSH Agent：%s", exc)
        return None, []


def _authenticate(transport: Any, node: ServerTarget) -> None:
    import paramiko

    username = node.ssh_user or ""
    if not username:
        raise SshChainError(f"节点 {node.alias} 缺少 SSH 用户")
    method = node.auth_method
    if method == "password":
        if not node.password and not node.otp_secret:
            raise SshChainError(f"节点 {node.alias} 缺少密码或动态口令")
        if node.otp_secret and node.otp_mode == "append_password":
            if not node.password:
                raise SshChainError(f"节点 {node.alias} 缺少密码")
            transport.auth_password(
                username, node.password + _current_code(node)
            )
            return
        if node.otp_secret:
            _auth_interactive(transport, node)
            return
        transport.auth_password(username, node.password or "")
        return

    keys: list[Any]
    agent = None
    if method == "key":
        if not node.identity_file:
            raise SshChainError(f"节点 {node.alias} 缺少私钥路径")
        keys = [_load_private_key(node.identity_file)]
    else:
        agent, keys = _agent_keys()
        if not keys:
            raise SshChainError(
                f"节点 {node.alias} 使用 SSH Agent，但没有可用密钥"
            )
    last_error: Exception | None = None
    try:
        for key in keys:
            try:
                transport.auth_publickey(username, key)
                if transport.is_authenticated():
                    return
            except paramiko.BadAuthenticationType:
                last_error = None
                break
            except paramiko.AuthenticationException as exc:
                last_error = exc
                continue
        if node.otp_secret:
            _auth_interactive(transport, node)
            return
        if last_error is not None:
            raise SshChainError(f"节点 {node.alias} 公钥认证失败") from last_error
        raise SshChainError(f"节点 {node.alias} 认证失败")
    finally:
        if agent is not None:
            agent.close()


def _open_transport(
    sock: Any,
    node: ServerTarget,
    timeout: int,
    trace: list[dict[str, Any]] | None = None,
) -> Any:
    import paramiko

    transport = paramiko.Transport(sock)
    transport.banner_timeout = timeout
    transport.auth_timeout = timeout
    stage = "ssh"
    started_at = time.perf_counter()
    try:
        transport.start_client(timeout=timeout)
        _trace(trace, node, "ssh", "ok", "SSH 协议已协商", started_at)
        stage = "hostkey"
        started_at = time.perf_counter()
        _verify_host_key(node, transport.get_remote_server_key())
        _trace(trace, node, "hostkey", "ok", "主机指纹已校验", started_at)
        stage = "auth"
        started_at = time.perf_counter()
        _authenticate(transport, node)
        if not transport.is_authenticated():
            raise SshChainError(f"节点 {node.alias} 未完成认证")
        _trace(trace, node, "auth", "ok", "认证成功", started_at)
        return transport
    except Exception as exc:
        _trace(trace, node, stage, "failed", friendly_error(exc), started_at)
        transport.close()
        raise


def run_remote_chain(
    target: ServerTarget,
    command: str,
    *,
    timeout: int = 15,
    trace: list[dict[str, Any]] | None = None,
) -> tuple[str, str]:
    import paramiko

    try:
        chain = resolve_chain(target)
    except Exception as exc:
        _trace(trace, target, "resolve", "failed", friendly_error(exc))
        raise
    _trace(
        trace,
        None,
        "resolve",
        "ok",
        "链路：" + " → ".join(node.alias for node in chain),
    )
    connect_timeout = max(3, min(12, timeout))
    transports: list[Any] = []
    session = None
    try:
        first = chain[0]
        started_at = time.perf_counter()
        _trace(trace, first, "tcp", "running", f"连接 {first.address}:{first.ssh_port}")
        try:
            sock = socket.create_connection(
                (first.address, int(first.ssh_port or 22)), timeout=connect_timeout
            )
        except OSError as exc:
            _trace(trace, first, "tcp", "failed", friendly_error(exc), started_at)
            raise SshChainError(friendly_error(exc)) from exc
        _trace(trace, first, "tcp", "ok", "TCP 已连接", started_at)
        try:
            transport = _open_transport(sock, first, connect_timeout, trace)
        except Exception:
            sock.close()
            raise
        transports.append(transport)
        for node in chain[1:]:
            started_at = time.perf_counter()
            _trace(
                trace,
                node,
                "tunnel",
                "running",
                f"从 {transports[-1].get_remote_server_key().get_name()} 节点建立到 "
                f"{node.address}:{node.ssh_port} 的隧道",
            )
            try:
                channel = transport.open_channel(
                    "direct-tcpip",
                    (node.address, int(node.ssh_port or 22)),
                    ("127.0.0.1", 0),
                    timeout=connect_timeout,
                )
            except Exception as exc:
                _trace(trace, node, "tunnel", "failed", friendly_error(exc), started_at)
                raise SshChainError(friendly_error(exc)) from exc
            _trace(trace, node, "tunnel", "ok", "隧道已建立", started_at)
            try:
                transport = _open_transport(channel, node, connect_timeout, trace)
            except Exception:
                channel.close()
                raise
            transports.append(transport)
        started_at = time.perf_counter()
        _trace(trace, target, "exec", "running", "执行测试命令")
        session = transport.open_session(timeout=timeout)
        session.settimeout(timeout)
        session.exec_command(command)
        stdout = session.makefile("rb").read().decode("utf-8", "replace")
        stderr = session.makefile_stderr("rb").read().decode("utf-8", "replace")
        session.recv_exit_status()
        _trace(trace, target, "exec", "ok", "测试命令执行完成", started_at)
        return stdout, stderr
    except SshChainError:
        raise
    except socket.timeout as exc:
        if not _has_failure(trace):
            _trace(trace, None, "exec", "failed", friendly_error(exc))
        raise SshChainError(friendly_error(exc)) from exc
    except paramiko.SSHException as exc:
        if not _has_failure(trace):
            _trace(trace, None, "exec", "failed", friendly_error(exc))
        raise SshChainError(friendly_error(exc)) from exc
    finally:
        if session is not None:
            session.close()
        for transport in reversed(transports):
            transport.close()


def open_sftp_chain(
    target: ServerTarget,
    *,
    timeout: int = 15,
    trace: list[dict[str, Any]] | None = None,
) -> tuple[Any, list[Any]]:
    """沿同一 SSH/跳板链路打开 SFTP；调用方负责关闭 SFTP 与 transports。"""

    import paramiko

    chain = resolve_chain(target)
    _trace(
        trace,
        None,
        "resolve",
        "ok",
        "链路：" + " → ".join(node.alias for node in chain),
    )
    connect_timeout = max(3, min(15, timeout))
    transports: list[Any] = []
    try:
        first = chain[0]
        sock = socket.create_connection(
            (first.address, int(first.ssh_port or 22)), timeout=connect_timeout
        )
        try:
            transports.append(
                _open_transport(sock, first, connect_timeout, trace)
            )
        except Exception:
            sock.close()
            raise
        for node in chain[1:]:
            channel = transports[-1].open_channel(
                "direct-tcpip",
                (node.address, int(node.ssh_port or 22)),
                ("127.0.0.1", 0),
                timeout=connect_timeout,
            )
            try:
                transports.append(
                    _open_transport(channel, node, connect_timeout, trace)
                )
            except Exception:
                channel.close()
                raise
        sftp = paramiko.SFTPClient.from_transport(transports[-1])
        if sftp is None:
            raise SshChainError("无法建立 SFTP 会话")
        return sftp, transports
    except Exception:
        for transport in reversed(transports):
            try:
                transport.close()
            except Exception:
                pass
        raise


def close_sftp(sftp: Any, transports: list[Any]) -> None:
    try:
        if sftp is not None:
            sftp.close()
    except Exception:
        pass
    for transport in reversed(transports):
        try:
            transport.close()
        except Exception:
            pass
