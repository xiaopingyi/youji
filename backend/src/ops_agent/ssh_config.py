"""安全解析本机 SSH 配置，供设置中心导入和别名运行时使用。"""

from __future__ import annotations

import glob
import re
import shlex
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

_ALIAS_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_KEY_VALUE_RE = re.compile(r"^\s*(\w+)(?:\s*=\s*|\s+)(.*)$")
_IGNORED_HOST_CHARS = set("*?!")


class SshConfigError(RuntimeError):
    pass


@dataclass(frozen=True)
class SshConfigHost:
    alias: str
    hostname: str | None = None
    user: str | None = None
    port: int = 22
    identity_file: str | None = None
    proxy_jump: str | None = None
    proxy_command: str | None = None
    error: str | None = None


def _validate_alias(alias: str) -> str:
    value = str(alias or "").strip()
    if not _ALIAS_RE.match(value):
        raise SshConfigError("SSH 别名格式不合法")
    return value


def _config_text(
    path: Path,
    include_base: Path,
    depth: int = 0,
    snapshot_dir: Path | None = None,
) -> str:
    """复制配置并拒绝 Match exec，避免 ssh -G 执行任意命令。"""
    if depth > 16:
        raise SshConfigError("SSH Include 嵌套过深")
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeError) as exc:
        raise SshConfigError("无法安全读取 SSH 配置") from exc
    result: list[str] = []
    for line in lines:
        match = _KEY_VALUE_RE.match(line)
        if not match:
            result.append(line)
            continue
        keyword, arguments = match.groups()
        lowered = keyword.lower()
        if lowered in {"match", "include"}:
            try:
                tokens = shlex.split(arguments, comments=True)
            except ValueError as exc:
                raise SshConfigError("无法安全解析 SSH 配置") from exc
            if lowered == "match" and any(
                token.lstrip("!").split("=", 1)[0].lower() == "exec"
                for token in tokens
            ):
                raise SshConfigError("SSH 配置包含 Match exec，已拒绝自动解析")
            if lowered == "include":
                if any("%" in token or "$" in token for token in tokens):
                    raise SshConfigError("SSH Include 包含变量，已拒绝自动解析")
                copies: list[str] = []
                for token in tokens:
                    pattern = Path(token).expanduser()
                    if not pattern.is_absolute():
                        pattern = include_base / pattern
                    for included in sorted(glob.glob(str(pattern))):
                        text = _config_text(
                            Path(included), include_base, depth + 1, snapshot_dir
                        )
                        if snapshot_dir is not None:
                            with tempfile.NamedTemporaryFile(
                                mode="w",
                                encoding="utf-8",
                                prefix="include-",
                                dir=snapshot_dir,
                                delete=False,
                            ) as copied:
                                copied.write(text)
                                copies.append(str(copied.name))
                if snapshot_dir is None:
                    result.append(line)
                elif copies:
                    result.append("Include " + " ".join(copies))
                continue
        result.append(line)
    return "\n".join(result) + "\n"


def _config_files(path: Path, base: Path, depth: int = 0) -> list[Path]:
    if depth > 16 or not path.exists():
        return []
    files = [path]
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeError) as exc:
        raise SshConfigError("无法安全读取 SSH 配置") from exc
    for line in lines:
        match = _KEY_VALUE_RE.match(line)
        if not match:
            continue
        keyword, arguments = match.groups()
        if keyword.lower() != "include":
            continue
        try:
            tokens = shlex.split(arguments, comments=True)
        except ValueError as exc:
            raise SshConfigError("无法安全解析 SSH Include") from exc
        if any("%" in token or "$" in token for token in tokens):
            raise SshConfigError("SSH Include 包含变量，已拒绝自动解析")
        for token in tokens:
            pattern = Path(token).expanduser()
            if not pattern.is_absolute():
                pattern = base / pattern
            for included in sorted(glob.glob(str(pattern))):
                files.extend(_config_files(Path(included), base, depth + 1))
    return files


def list_aliases() -> list[str]:
    aliases: list[str] = []
    seen: set[str] = set()
    config = Path.home() / ".ssh" / "config"
    for path in _config_files(config, Path.home() / ".ssh"):
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeError):
            continue
        for line in lines:
            match = _KEY_VALUE_RE.match(line)
            if not match or match.group(1).lower() != "host":
                continue
            try:
                tokens = shlex.split(match.group(2), comments=True)
            except ValueError:
                continue
            for token in tokens:
                if not token or any(char in _IGNORED_HOST_CHARS for char in token):
                    continue
                if token in seen:
                    continue
                seen.add(token)
                aliases.append(token)
    return aliases


def resolve_alias(alias: str) -> SshConfigHost:
    name = _validate_alias(alias)
    try:
        with tempfile.TemporaryDirectory(prefix="ops-agent-ssh-config-") as temporary:
            snapshot_text: list[str] = []
            for path, base in (
                (Path.home() / ".ssh" / "config", Path.home() / ".ssh"),
                (Path("/etc/ssh/ssh_config"), Path("/etc/ssh")),
            ):
                if not path.exists():
                    continue
                snapshot_text.append(
                    "Host *\n"
                    + _config_text(path, base, snapshot_dir=Path(temporary))
                )
            snapshot = Path(temporary) / "config"
            snapshot.write_text("\n".join(snapshot_text), encoding="utf-8")
            snapshot.chmod(0o600)
            completed = subprocess.run(
                [
                    "/usr/bin/ssh",
                    "-G",
                    "-F",
                    str(snapshot),
                    "-o",
                    "PermitLocalCommand=no",
                    "-o",
                    "CanonicalizeHostname=no",
                    name,
                ],
                shell=False,
                capture_output=True,
                text=True,
                timeout=4,
                stdin=subprocess.DEVNULL,
                check=False,
            )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise SshConfigError("无法解析 SSH 别名") from exc
    if completed.returncode != 0:
        raise SshConfigError("无法解析 SSH 别名")
    values: dict[str, str] = {}
    identity_files: list[str] = []
    for line in completed.stdout.splitlines():
        key, separator, value = line.partition(" ")
        if not separator:
            continue
        key = key.strip().lower()
        value = value.strip()
        if key == "identityfile":
            if value and value.lower() != "none":
                identity_files.append(value)
            continue
        if key in {"hostname", "user", "port", "proxyjump", "proxycommand"}:
            values.setdefault(key, value)
    identity_file = None
    for candidate in identity_files:
        expanded = str(Path(candidate).expanduser())
        if Path(expanded).exists():
            identity_file = expanded
            break
    if identity_file is None and identity_files:
        identity_file = str(Path(identity_files[0]).expanduser())
    proxy_jump = values.get("proxyjump", "")
    proxy_command = values.get("proxycommand", "")
    try:
        port = int(values.get("port", "22") or 22)
    except ValueError:
        port = 22
    return SshConfigHost(
        alias=name,
        hostname=values.get("hostname") or None,
        user=values.get("user") or None,
        port=port,
        identity_file=identity_file,
        proxy_jump=None if proxy_jump.lower() in {"", "none"} else proxy_jump,
        proxy_command=(
            None
            if proxy_command.lower() in {"", "none"}
            else proxy_command
        ),
    )


def list_hosts() -> tuple[list[SshConfigHost], str | None]:
    hosts: list[SshConfigHost] = []
    errors: list[str] = []
    for alias in list_aliases():
        try:
            hosts.append(resolve_alias(alias))
        except SshConfigError as exc:
            errors.append(f"{alias}: {exc}")
            hosts.append(SshConfigHost(alias=alias, error=str(exc)))
    return hosts, ("；".join(errors[:3]) if errors else None)
