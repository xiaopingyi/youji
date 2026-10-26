"""远程文件后端：直连 SFTP 文本读写；其他 transport 使用有上限的命令通道。

直连主机优先 SFTP；堡垒机/OTP/tssh 等只有命令通道时，文本读写走
base64 分块 + 原子写入，并限制在 64 KiB 内。超过上限明确不支持，
不退化成无界 Shell 拼接。
"""

from __future__ import annotations

import base64
import hashlib
import posixpath
import shlex
import uuid
from dataclasses import dataclass
from typing import Any

from ops_agent.config import ServerTarget, Settings
from ops_agent.servers import find_target, run_remote

TEXT_COMMAND_LIMIT = 64 * 1024
TEXT_COMMAND_CHUNK = 16_000


class RemoteFileError(RuntimeError):
    pass


class RemoteUnsupported(RemoteFileError):
    pass


@dataclass(frozen=True)
class RemoteStat:
    path: str
    size: int
    mode: int | None = None
    mtime: int | None = None
    is_file: bool = True


def supports_direct_sftp(target: ServerTarget | None) -> bool:
    if target is None:
        return False
    # paramiko 不会读取 ssh config 别名，只有显式地址才可能直连 SFTP。
    if not getattr(target, "address", None):
        return False
    if getattr(target, "jump_chain", ()):
        return False
    if getattr(target, "otp_secret", None):
        return False
    if getattr(target, "compat_mode", "native") != "native":
        return False
    return getattr(target, "auth_method", "agent") in {"agent", "key", "password"}


class BaseBackend:
    supports_sftp = False
    supports_text_io = False
    text_limit_bytes = 0

    def stat(self, path: str) -> RemoteStat:
        raise RemoteUnsupported("当前连接不支持文件操作")

    def exists(self, path: str) -> bool:
        raise RemoteUnsupported("当前连接不支持文件检查")

    def read_bytes(self, path: str, *, limit: int) -> bytes:
        raise RemoteUnsupported("当前连接不支持读取文件")

    def write_bytes_atomic(self, path: str, data: bytes, *, mode: int | None = None) -> None:
        raise RemoteUnsupported("当前连接不支持写入文件")

    def delete(self, path: str) -> None:
        raise RemoteUnsupported("当前连接不支持删除文件")

    def sha256(self, path: str) -> str:
        raise RemoteUnsupported("当前连接不支持文件哈希")

    def copy(self, source: str, target: str) -> None:
        raise RemoteUnsupported("当前连接不支持文件复制")

    def move(self, source: str, target: str) -> None:
        raise RemoteUnsupported("当前连接不支持文件移动")

    def free_bytes(self, directory: str) -> int:
        raise RemoteUnsupported("当前连接不支持空间查询")


class CommandBackend(BaseBackend):
    """服务器端命令后端：制品复制、哈希、空间与有上限的文本读写。"""

    supports_text_io = True
    text_limit_bytes = TEXT_COMMAND_LIMIT

    def __init__(self, settings: Settings, alias: str, target: ServerTarget | None) -> None:
        self.settings = settings
        self.alias = alias
        self.target = target

    def read_bytes(self, path: str, *, limit: int) -> bytes:
        stat = self.stat(path)
        maximum = min(int(limit), self.text_limit_bytes)
        if stat.size > maximum:
            raise RemoteUnsupported(
                f"命令通道文本读取上限为 {self.text_limit_bytes} 字节，"
                f"当前文件 {stat.size} 字节"
            )
        quoted = shlex.quote(path)
        output = self._run(
            f"(base64 -w0 -- {quoted} 2>/dev/null || base64 -- {quoted} | tr -d '\\n')"
        )
        encoded = output.strip()
        if not encoded and stat.size:
            raise RemoteFileError("远端 base64 读取失败或返回为空")
        try:
            data = base64.b64decode(encoded, validate=True)
        except Exception as exc:
            raise RemoteFileError("远端 base64 解码失败") from exc
        if len(data) > maximum:
            raise RemoteUnsupported(
                f"命令通道文本读取上限为 {self.text_limit_bytes} 字节"
            )
        return data

    def write_bytes_atomic(
        self, path: str, data: bytes, *, mode: int | None = None
    ) -> None:
        if len(data) > self.text_limit_bytes:
            raise RemoteUnsupported(
                f"命令通道文本写入上限为 {self.text_limit_bytes} 字节，"
                f"当前内容 {len(data)} 字节"
            )
        directory = posixpath.dirname(path) or "/"
        temporary = posixpath.join(
            directory, f".{posixpath.basename(path)}.ops-tmp-{uuid.uuid4().hex}"
        )
        quoted_tmp = shlex.quote(temporary)
        encoded = base64.b64encode(data).decode("ascii")
        chunks = [
            encoded[index : index + TEXT_COMMAND_CHUNK]
            for index in range(0, len(encoded), TEXT_COMMAND_CHUNK)
        ] or [""]
        try:
            for index, chunk in enumerate(chunks):
                operator = ">" if index == 0 else ">>"
                self._run_checked(
                    f"printf '%s' {shlex.quote(chunk)} | base64 -d {operator} {quoted_tmp}"
                )
            expected = hashlib.sha256(data).hexdigest()
            if self.sha256(temporary) != expected:
                raise RemoteFileError("文本写入校验失败：哈希不一致")
            if mode is not None:
                self._run_checked(
                    f"chmod {int(mode) & 0o7777:o} -- {quoted_tmp}"
                )
            self._run_checked(f"mv -f -- {quoted_tmp} {shlex.quote(path)}")
        except Exception:
            try:
                self._run(f"rm -f -- {quoted_tmp}")
            except Exception:
                pass
            raise

    def _run(self, command: str, *, timeout: int = 30) -> str:
        return run_remote(
            self.target,
            self.alias,
            command,
            timeout=timeout,
            max_output_chars=200_000,
        )

    def _run_checked(self, command: str, *, timeout: int = 30) -> str:
        output = self._run(
            f"{command}; printf '__OPS_RC__%s\\n' \"$?\"",
            timeout=timeout,
        )
        marker = "__OPS_RC__"
        if marker not in output:
            raise RemoteFileError("远端命令没有返回状态")
        body, _, status_text = output.rpartition(marker)
        try:
            status = int(status_text.strip().splitlines()[0])
        except (ValueError, IndexError) as exc:
            raise RemoteFileError("无法解析远端命令状态") from exc
        if status != 0:
            raise RemoteFileError(body.strip()[:500] or f"远端命令失败（{status}）")
        return body.strip()

    def exists(self, path: str) -> bool:
        quoted = shlex.quote(path)
        output = self._run(
            f"if test -e {quoted}; then echo yes; else echo no; fi"
        )
        return output.strip().endswith("yes")

    def stat(self, path: str) -> RemoteStat:
        quoted = shlex.quote(path)
        output = self._run_checked(
            f"stat -c '%s %a %Y %F' -- {quoted} 2>/dev/null"
        )
        parts = output.split()
        if len(parts) < 3:
            raise RemoteFileError(f"无法解析文件信息：{path}")
        try:
            size = int(parts[0])
            mode = int(parts[1], 8)
            mtime = int(parts[2])
        except ValueError as exc:
            raise RemoteFileError(f"无法解析文件信息：{path}") from exc
        return RemoteStat(path, size, mode, mtime, "regular file" in output)

    def sha256(self, path: str) -> str:
        quoted = shlex.quote(path)
        output = self._run_checked(f"sha256sum -- {quoted}")
        digest = output.split()[0] if output.split() else ""
        if len(digest) != 64:
            raise RemoteFileError(f"无法计算文件哈希：{path}")
        return digest

    def copy(self, source: str, target: str) -> None:
        self._run_checked(
            f"cp -p -- {shlex.quote(source)} {shlex.quote(target)}"
        )

    def move(self, source: str, target: str) -> None:
        self._run_checked(
            f"mv -f -- {shlex.quote(source)} {shlex.quote(target)}"
        )

    def delete(self, path: str) -> None:
        self._run_checked(f"rm -f -- {shlex.quote(path)}")

    def free_bytes(self, directory: str) -> int:
        quoted = shlex.quote(directory)
        output = self._run_checked(
            f"df -Pk -- {quoted} 2>/dev/null | tail -1 | awk '{{print $4}}'"
        )
        try:
            return int(output.strip()) * 1024
        except ValueError as exc:
            raise RemoteFileError("无法读取远端磁盘空间") from exc


class SftpBackend(CommandBackend):
    supports_sftp = True
    text_limit_bytes = 5 * 1024 * 1024

    def __init__(self, settings: Settings, alias: str, target: ServerTarget | None) -> None:
        super().__init__(settings, alias, target)
        self._client = None
        self._sftp = None

    def _connect(self):
        if self._sftp is not None:
            return self._sftp
        if not supports_direct_sftp(self.target):
            raise RemoteUnsupported("当前连接不支持 SFTP")
        try:
            import getpass

            import paramiko
        except Exception as exc:  # pragma: no cover - dependency is pinned
            raise RemoteUnsupported("当前环境未安装 paramiko") from exc
        target = self.target
        assert target is not None
        client = paramiko.SSHClient()
        client.load_system_host_keys()
        client.set_missing_host_key_policy(paramiko.RejectPolicy())
        auth_method = getattr(target, "auth_method", "agent")
        try:
            client.connect(
                hostname=target.address or self.alias,
                port=int(getattr(target, "ssh_port", 22) or 22),
                username=getattr(target, "ssh_user", None) or getpass.getuser(),
                password=getattr(target, "password", None) if auth_method == "password" else None,
                key_filename=(
                    __import__("os").path.expanduser(str(target.identity_file))
                    if auth_method == "key" and getattr(target, "identity_file", None)
                    else None
                ),
                timeout=10,
                banner_timeout=10,
                auth_timeout=10,
                allow_agent=auth_method != "password",
                look_for_keys=auth_method != "password",
            )
        except Exception as exc:
            raise RemoteFileError(
                f"SFTP 连接失败（主机密钥未信任或认证失败）：{exc}"
            ) from exc
        self._client = client
        self._sftp = client.open_sftp()
        return self._sftp

    def close(self) -> None:
        if self._sftp is not None:
            try:
                self._sftp.close()
            except Exception:
                pass
            self._sftp = None
        if self._client is not None:
            try:
                self._client.close()
            except Exception:
                pass
            self._client = None

    def exists(self, path: str) -> bool:
        sftp = self._connect()
        try:
            sftp.lstat(path)
            return True
        except FileNotFoundError:
            return False
        except Exception as exc:
            raise RemoteFileError(f"无法检查文件：{path}") from exc

    def stat(self, path: str) -> RemoteStat:
        sftp = self._connect()
        try:
            attrs = sftp.stat(path)
        except FileNotFoundError:
            raise
        except Exception as exc:
            raise RemoteFileError(f"无法读取文件信息：{path}") from exc
        return RemoteStat(
            path=path,
            size=int(attrs.st_size or 0),
            mode=int(attrs.st_mode or 0) if attrs.st_mode is not None else None,
            mtime=int(attrs.st_mtime or 0) if attrs.st_mtime is not None else None,
            is_file=not (attrs.st_mode and (attrs.st_mode & 0o170000) == 0o040000),
        )

    def read_bytes(self, path: str, *, limit: int) -> bytes:
        sftp = self._connect()
        try:
            with sftp.open(path, "rb") as handle:
                data = handle.read(limit + 1)
        except Exception as exc:
            raise RemoteFileError(f"无法读取文件：{path}") from exc
        if len(data) > limit:
            raise RemoteFileError(f"文件超过读取上限（{limit} bytes）")
        return data

    def write_bytes_atomic(self, path: str, data: bytes, *, mode: int | None = None) -> None:
        sftp = self._connect()
        directory = posixpath.dirname(path) or "."
        temporary = posixpath.join(
            directory, f".ops-agent-tmp-{uuid.uuid4().hex}"
        )
        try:
            with sftp.open(temporary, "wb") as handle:
                handle.write(data)
                handle.flush()
            if mode is not None:
                sftp.chmod(temporary, mode & 0o7777)
            try:
                sftp.posix_rename(temporary, path)
            except Exception:
                try:
                    sftp.remove(path)
                except Exception:
                    pass
                sftp.rename(temporary, path)
        except Exception as exc:
            try:
                sftp.remove(temporary)
            except Exception:
                pass
            raise RemoteFileError(f"无法写入文件：{path}") from exc

    def delete(self, path: str) -> None:
        sftp = self._connect()
        try:
            sftp.remove(path)
        except Exception as exc:
            raise RemoteFileError(f"无法删除文件：{path}") from exc

    def sha256(self, path: str) -> str:
        sftp = self._connect()
        digest = hashlib.sha256()
        try:
            with sftp.open(path, "rb") as handle:
                while True:
                    chunk = handle.read(1024 * 1024)
                    if not chunk:
                        break
                    digest.update(chunk)
        except Exception as exc:
            raise RemoteFileError(f"无法计算文件哈希：{path}") from exc
        return digest.hexdigest()


def make_backend(settings: Settings, alias: str) -> BaseBackend:
    target = find_target(settings, alias)
    if supports_direct_sftp(target):
        return SftpBackend(settings, alias, target)
    if target is None and alias in (getattr(settings, "target_hosts", ()) or ()):
        # 仅通过 SSH config 的主机仍可用服务器端命令做制品复制，但不承诺 SFTP。
        return CommandBackend(settings, alias, target)
    return CommandBackend(settings, alias, target)
