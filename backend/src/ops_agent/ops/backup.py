"""文件备份/写入/删除/回滚服务。"""

from __future__ import annotations

import base64
import difflib
import hashlib
import os
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any

from core.secret_store import SecretBox
from core.storage import data_dir

from ops_agent.ops.remote_files import (
    BaseBackend,
    RemoteFileError,
    RemoteUnsupported,
    make_backend,
)

DEFAULT_TEXT_MAX = 5 * 1024 * 1024
DEFAULT_ARTIFACT_MAX = 200 * 1024 * 1024
DEFAULT_SERVER_QUOTA = 2 * 1024 * 1024 * 1024
DEFAULT_RETENTION_VERSIONS = 10
DEFAULT_RETENTION_DAYS = 30
DEFAULT_PATTERN = "{filename}_bak{date}_v{version}"
ARTIFACT_EXTENSIONS = {
    ".jar", ".war", ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z",
    ".rar", ".bin", ".iso", ".deb", ".rpm", ".apk", ".whl",
}
SENSITIVE_NAMES = {
    ".env", "shadow", "gshadow", "id_rsa", "id_dsa", "id_ecdsa",
    "id_ed25519", ".netrc", ".pgpass", ".my.cnf", ".htpasswd",
}
SENSITIVE_SUFFIXES = {".pem", ".key", ".p12", ".pfx"}


def _ensure_not_sensitive(path: str) -> None:
    name = os.path.basename(path).lower()
    if name in SENSITIVE_NAMES or any(name.endswith(item) for item in SENSITIVE_SUFFIXES):
        raise RemoteFileError("敏感文件默认禁止读取/写入/备份")
    if name.startswith(".env."):
        raise RemoteFileError("敏感文件默认禁止读取/写入/备份")


DEFAULT_RULES = (
    {
        "scope": "global",
        "kind": "text",
        "destination": "local",
        "path_glob": None,
        "name_pattern": DEFAULT_PATTERN,
        "max_size_bytes": DEFAULT_TEXT_MAX,
        "retention_versions": DEFAULT_RETENTION_VERSIONS,
        "retention_days": DEFAULT_RETENTION_DAYS,
        "priority": 100,
        "options": {"server_quota_bytes": DEFAULT_SERVER_QUOTA},
    },
    {
        "scope": "global",
        "kind": "artifact",
        "destination": "same_dir",
        "path_glob": None,
        "name_pattern": DEFAULT_PATTERN,
        "max_size_bytes": DEFAULT_ARTIFACT_MAX,
        "retention_versions": DEFAULT_RETENTION_VERSIONS,
        "retention_days": DEFAULT_RETENTION_DAYS,
        "priority": 110,
        "options": {"server_quota_bytes": DEFAULT_SERVER_QUOTA},
    },
)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def ensure_default_backup_rules(repo: Any) -> None:
    if repo.list_backup_rules(enabled_only=False):
        return
    for item in DEFAULT_RULES:
        repo.create_backup_rule(**item)


def _kind_for(path: str, size: int, rule: Any | None) -> str:
    if rule is not None and rule.kind in {"text", "artifact"}:
        return rule.kind
    suffix = os.path.splitext(path)[1].lower()
    if suffix in ARTIFACT_EXTENSIONS or size >= DEFAULT_TEXT_MAX:
        return "artifact"
    return "text"


def _default_rule(kind: str) -> SimpleNamespace:
    for item in DEFAULT_RULES:
        if item["kind"] == kind:
            return SimpleNamespace(**item)
    return SimpleNamespace(**DEFAULT_RULES[0])


def _backup_name(pattern: str, path: str, version: int, when: datetime) -> str:
    filename = os.path.basename(path)
    stem, ext = os.path.splitext(filename)
    values = {
        "filename": filename,
        "name": stem,
        "ext": ext,
        "date": when.strftime("%y%m%d"),
        "timestamp": when.strftime("%Y%m%d%H%M%S"),
        "version": str(version),
    }
    try:
        name = pattern.format(**values)
    except Exception as exc:
        raise RemoteFileError(f"备份命名模板无效：{exc}") from exc
    if not name or "/" in name or "\\" in name or name in {".", ".."}:
        raise RemoteFileError("备份命名模板生成了非法路径")
    suffix = os.path.splitext(name)[1].lower()
    if suffix in ARTIFACT_EXTENSIONS:
        raise RemoteFileError(
            "备份文件名不能以制品扩展名结尾，避免被程序当作新制品加载"
        )
    return name


class BackupService:
    def __init__(
        self,
        repo: Any,
        settings: Any,
        secret_box: SecretBox | None = None,
        *,
        root: Any = None,
        backend_factory=make_backend,
    ) -> None:
        self.repo = repo
        self.settings = settings
        self.secret_box = secret_box or SecretBox()
        self.root = root or (data_dir() / "ops_backups")
        self.backend_factory = backend_factory

    def _backend(self, server_id: str) -> BaseBackend:
        return self.backend_factory(self.settings, server_id)

    def _ensure_root(self) -> None:
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            self.root.chmod(0o700)
        except OSError:
            pass

    def _rule(self, server_id: str, path: str, kind: str, size: int) -> Any:
        ensure_default_backup_rules(self.repo)
        rule = self.repo.select_backup_rule(
            workspace_id=str(getattr(self.settings, "knowledge_workspace_id", "") or ""),
            server_id=server_id,
            path=path,
            kind=kind,
            size_bytes=size,
        )
        return rule or _default_rule(kind)

    def _capacity(self, server_id: str, size: int, directory: str, rule: Any) -> None:
        quota = int(
            (rule.options or {}).get("server_quota_bytes", DEFAULT_SERVER_QUOTA)
        )
        used = self.repo.backup_usage_bytes(server_id)
        reserved = self.repo.active_reserved_bytes(server_id)
        if used + reserved + size > quota:
            raise RemoteFileError(
                f"备份配额不足：已用 {used}，预留 {reserved}，需要 {size}，配额 {quota}"
            )
        backend = self._backend(server_id)
        free = backend.free_bytes(directory)
        safety = max(512 * 1024 * 1024, int(free * 0.10))
        if free - size < safety:
            raise RemoteFileError(
                f"磁盘空间不足：可用 {free}，需要备份 {size} 且保留安全余量 {safety}"
            )

    def _local_path(self, workspace_id: str, server_id: str, source_path: str, version: int) -> Any:
        self._ensure_root()
        digest = hashlib.sha256(source_path.encode("utf-8")).hexdigest()[:20]
        path = self.root / workspace_id / server_id / digest
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        return path / f"v{version}.enc"

    def stat(self, server_id: str, path: str) -> Any:
        return self._backend(server_id).stat(path)

    def read_text(
        self, server_id: str, path: str, *, max_bytes: int = 1_000_000
    ) -> str:
        _ensure_not_sensitive(path)
        backend = self._backend(server_id)
        if not getattr(backend, "supports_text_io", False):
            raise RemoteUnsupported("当前连接不支持文本读取")
        limit = max_bytes
        text_limit = int(getattr(backend, "text_limit_bytes", 0) or 0)
        if text_limit:
            limit = min(limit, text_limit)
        data = backend.read_bytes(path, limit=limit)
        return data.decode("utf-8", errors="replace")

    def backup_file(
        self,
        *,
        workspace_id: str,
        server_id: str,
        path: str,
        operation_id: str | None = None,
        run_id: str | None = None,
    ) -> Any:
        _ensure_not_sensitive(path)
        backend = self._backend(server_id)
        stat = backend.stat(path)
        size = int(stat.size)
        kind = _kind_for(path, size, None)
        rule = self._rule(server_id, path, kind, size)
        kind = _kind_for(path, size, rule)
        if size > int(rule.max_size_bytes):
            raise RemoteFileError(
                f"文件超过备份上限：{size} > {rule.max_size_bytes}"
            )
        version = self.repo.next_backup_version(server_id, path)
        digest = backend.sha256(path)
        expires_at = _now() + timedelta(days=int(rule.retention_days))
        destination = str(rule.destination or ("local" if kind == "text" else "same_dir"))
        if kind == "text":
            if not getattr(backend, "supports_text_io", False):
                raise RemoteUnsupported("当前连接不支持文本备份")
            data = backend.read_bytes(path, limit=int(rule.max_size_bytes))
            local_path = self._local_path(workspace_id, server_id, path, version)
            token = self.secret_box.encrypt(base64.b64encode(data).decode("ascii"))
            if not token:
                raise RemoteFileError("本地备份加密失败")
            try:
                fd = os.open(local_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            except FileExistsError as exc:
                raise RemoteFileError("本地备份版本已存在") from exc
            with os.fdopen(fd, "w", encoding="ascii") as handle:
                handle.write(token)
            backup_path = str(local_path)
            destination = "local"
        else:
            when = _now()
            name = _backup_name(
                str(rule.name_pattern or DEFAULT_PATTERN), path, version, when
            )
            directory = os.path.dirname(path) or "/"
            backup_path = os.path.join(directory, name)
            if backend.exists(backup_path):
                raise RemoteFileError(f"备份文件已存在：{backup_path}")
            self._capacity(server_id, size, directory, rule)
            reservation = self.repo.reserve_backup_space(
                server_id=server_id,
                path=path,
                reserved_bytes=size,
                owner=str(operation_id or "backup"),
            )
            try:
                backend.copy(path, backup_path)
                if backend.sha256(backup_path) != digest:
                    try:
                        backend.delete(backup_path)
                    except Exception:
                        pass
                    raise RemoteFileError("备份校验失败：哈希不一致")
            finally:
                self.repo.release_backup_reservation(reservation.id)
        return self.repo.create_file_backup(
            workspace_id=workspace_id,
            server_id=server_id,
            source_path=path,
            backup_path=backup_path,
            kind=kind,
            destination=destination,
            size_bytes=size,
            sha256=digest,
            rule_id=getattr(rule, "id", None),
            version=version,
            expires_at=expires_at,
            run_id=run_id,
            operation_id=operation_id,
        )

    def write_text(
        self,
        *,
        workspace_id: str,
        server_id: str,
        path: str,
        content: str,
        run_id: str | None = None,
    ) -> dict[str, Any]:
        _ensure_not_sensitive(path)
        backend = self._backend(server_id)
        if not getattr(backend, "supports_text_io", False):
            raise RemoteUnsupported("当前连接不支持文本写入")
        data = content.encode("utf-8")
        text_limit = int(getattr(backend, "text_limit_bytes", 0) or 0)
        if text_limit and len(data) > text_limit:
            raise RemoteUnsupported(
                f"当前连接文本写入上限为 {text_limit} 字节，"
                f"当前内容 {len(data)} 字节"
            )
        owner = f"{server_id}:{path}"
        if not self.repo.acquire_resource_lock(owner, owner, ttl_seconds=120):
            raise RemoteFileError("文件正在被其他操作占用")
        operation = self.repo.create_file_operation(
            workspace_id=workspace_id,
            server_id=server_id,
            path=path,
            operation="write",
        )
        try:
            before = None
            backup = None
            stat = None
            if backend.exists(path):
                stat = backend.stat(path)
                before = backend.sha256(path)
                backup = self.backup_file(
                    workspace_id=workspace_id,
                    server_id=server_id,
                    path=path,
                    operation_id=operation.id,
                    run_id=run_id,
                )
            backend.write_bytes_atomic(
                path, data, mode=getattr(stat, "mode", None) if before else None
            )
            after = backend.sha256(path)
            self.repo.finish_file_operation(
                operation.id, status="succeeded", after_hash=after
            )
            return {
                "operation_id": operation.id,
                "before_hash": before,
                "after_hash": after,
                "backup_id": backup.id if backup else None,
            }
        except Exception as exc:
            self.repo.finish_file_operation(
                operation.id, status="failed", error=str(exc)[:2000]
            )
            raise
        finally:
            self.repo.release_resource_lock(owner, owner)

    def delete_file(
        self,
        *,
        workspace_id: str,
        server_id: str,
        path: str,
        run_id: str | None = None,
    ) -> dict[str, Any]:
        _ensure_not_sensitive(path)
        backend = self._backend(server_id)
        if not backend.exists(path):
            raise RemoteFileError(f"文件不存在：{path}")
        owner = f"{server_id}:{path}"
        if not self.repo.acquire_resource_lock(owner, owner, ttl_seconds=120):
            raise RemoteFileError("文件正在被其他操作占用")
        before = backend.sha256(path)
        operation = self.repo.create_file_operation(
            workspace_id=workspace_id,
            server_id=server_id,
            path=path,
            operation="delete",
            before_hash=before,
        )
        try:
            backup = self.backup_file(
                workspace_id=workspace_id,
                server_id=server_id,
                path=path,
                operation_id=operation.id,
                run_id=run_id,
            )
            backend.delete(path)
            self.repo.finish_file_operation(
                operation.id, status="succeeded", after_hash=None,
                error="file deleted",
            )
            return {
                "operation_id": operation.id,
                "before_hash": before,
                "backup_id": backup.id,
            }
        except Exception as exc:
            self.repo.finish_file_operation(
                operation.id, status="failed", error=str(exc)[:2000]
            )
            raise
        finally:
            self.repo.release_resource_lock(owner, owner)

    def restore(
        self,
        *,
        workspace_id: str,
        server_id: str,
        backup_id: str,
        run_id: str | None = None,
    ) -> dict[str, Any]:
        backup = self.repo.get_file_backup(backup_id)
        if backup is None or backup.workspace_id != workspace_id:
            raise RemoteFileError("备份不存在")
        if backup.status != "verified":
            raise RemoteFileError(f"备份状态不可恢复：{backup.status}")
        backend = self._backend(server_id)
        owner = f"{server_id}:{backup.source_path}"
        if not self.repo.acquire_resource_lock(owner, owner, ttl_seconds=120):
            raise RemoteFileError("文件正在被其他操作占用")
        operation = self.repo.create_file_operation(
            workspace_id=workspace_id,
            server_id=server_id,
            path=backup.source_path,
            operation="restore",
            backup_id=backup.id,
        )
        try:
            current_backup = None
            if backend.exists(backup.source_path):
                current_backup = self.backup_file(
                    workspace_id=workspace_id,
                    server_id=server_id,
                    path=backup.source_path,
                    operation_id=operation.id,
                    run_id=run_id,
                )
            if backup.destination == "local":
                if not getattr(backend, "supports_text_io", False):
                    raise RemoteUnsupported("当前连接不支持文本恢复")
                try:
                    with open(backup.backup_path, "r", encoding="ascii") as handle:
                        token = handle.read()
                    raw = base64.b64decode(
                        self.secret_box.decrypt(token) or "", validate=True
                    )
                except Exception as exc:
                    raise RemoteFileError("本地备份读取/解密失败") from exc
                if hashlib.sha256(raw).hexdigest() != backup.sha256:
                    raise RemoteFileError("本地备份哈希不一致")
                backend.write_bytes_atomic(backup.source_path, raw)
            else:
                if not backend.exists(backup.backup_path):
                    raise RemoteFileError("同目录备份文件不存在")
                backend.copy(backup.backup_path, backup.source_path)
            after = backend.sha256(backup.source_path)
            if after != backup.sha256:
                raise RemoteFileError("恢复后哈希不一致")
            self.repo.finish_file_operation(
                operation.id, status="succeeded", after_hash=after
            )
            return {
                "operation_id": operation.id,
                "after_hash": after,
                "current_backup_id": current_backup.id if current_backup else None,
            }
        except Exception as exc:
            self.repo.finish_file_operation(
                operation.id, status="failed", error=str(exc)[:2000]
            )
            raise
        finally:
            self.repo.release_resource_lock(owner, owner)

    def diff(
        self,
        *,
        workspace_id: str,
        server_id: str,
        backup_id: str,
    ) -> str:
        backup = self.repo.get_file_backup(backup_id)
        if backup is None or backup.workspace_id != workspace_id:
            raise RemoteFileError("备份不存在")
        backend = self._backend(server_id)
        if backup.kind != "text" or backup.destination != "local":
            return (
                f"制品备份：{backup.source_path}\n"
                f"版本：v{backup.version}\n大小：{backup.size_bytes}\n"
                f"sha256：{backup.sha256}\n"
            )
        try:
            with open(backup.backup_path, "r", encoding="ascii") as handle:
                old = base64.b64decode(
                    self.secret_box.decrypt(handle.read()) or ""
                ).decode("utf-8", errors="replace")
        except Exception as exc:
            raise RemoteFileError("读取备份失败") from exc
        try:
            new = backend.read_bytes(
                backup.source_path, limit=int(backup.size_bytes) + 1
            ).decode("utf-8", errors="replace")
        except Exception:
            new = ""
        return "".join(
            difflib.unified_diff(
                old.splitlines(keepends=True),
                new.splitlines(keepends=True),
                fromfile=f"backup v{backup.version}",
                tofile="current",
            )
        )[:200_000]

    def cleanup_plan(
        self, *, workspace_id: str, server_id: str, source_path: str
    ) -> list[dict[str, Any]]:
        records = self.repo.list_file_backups(
            workspace_id=workspace_id,
            server_id=server_id,
            source_path=source_path,
        )
        if len(records) <= 1:
            return []
        now = _now()
        rule = self._rule(
            server_id,
            source_path,
            records[0].kind,
            records[0].size_bytes,
        )
        keep = max(1, int(getattr(rule, "retention_versions", 10) or 10))
        newest = records[0]
        plan: list[dict[str, Any]] = []
        for index, record in enumerate(records):
            if record.id == newest.id or record.pinned:
                continue
            expired = record.expires_at is not None and record.expires_at < now
            too_many = index >= keep
            if expired or too_many:
                plan.append(
                    {
                        "backup_id": record.id,
                        "version": record.version,
                        "path": record.backup_path,
                        "size_bytes": record.size_bytes,
                        "reason": "expired" if expired else "retention",
                    }
                )
        return plan

    def cleanup(
        self, *, workspace_id: str, server_id: str, source_path: str
    ) -> list[dict[str, Any]]:
        """删除清理计划中的版本；每个版本仍走独立删除与 pin 保护。"""
        plan = self.cleanup_plan(
            workspace_id=workspace_id,
            server_id=server_id,
            source_path=source_path,
        )
        deleted: list[dict[str, Any]] = []
        for item in plan:
            self.delete_backup(
                workspace_id=workspace_id,
                server_id=server_id,
                backup_id=str(item["backup_id"]),
            )
            deleted.append(item)
        return deleted

    def delete_backup(
        self, *, workspace_id: str, server_id: str, backup_id: str
    ) -> None:
        record = self.repo.get_file_backup(backup_id)
        if record is None or record.workspace_id != workspace_id:
            raise RemoteFileError("备份不存在")
        if record.pinned:
            raise RemoteFileError("备份已 pin，不能删除")
        if record.destination == "local":
            try:
                os.remove(record.backup_path)
            except FileNotFoundError:
                pass
            except OSError as exc:
                raise RemoteFileError(f"删除本地备份失败：{exc}") from exc
        else:
            backend = self._backend(server_id)
            if backend.exists(record.backup_path):
                backend.delete(record.backup_path)
        self.repo.delete_file_backup(backup_id)
