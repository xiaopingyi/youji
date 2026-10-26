"""上下文引用存档：大工具结果 gzip 落盘，支持按 ref 取回和保留期清理。"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from core.storage import context_refs_dir

DEFAULT_THRESHOLD_BYTES = 8192
PREVIEW_HEAD_CHARS = 1600
PREVIEW_TAIL_CHARS = 400
DEFAULT_RETENTION_DAYS = 30
DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024
REF_PREFIX = "ctx_"


class ContextRefError(Exception):
    pass


class ContextRefNotFound(ContextRefError):
    pass


class ContextRefExpired(ContextRefError):
    pass


@dataclass(frozen=True)
class StoredResult:
    """event_content 用于事件/未来投影；ref 为 None 表示原文仍在事件里。"""

    event_content: str
    ref: str | None
    size_bytes: int
    truncated: bool


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _preview(content: str) -> str:
    if len(content) <= PREVIEW_HEAD_CHARS + PREVIEW_TAIL_CHARS:
        return content
    return (
        content[:PREVIEW_HEAD_CHARS]
        + f"\n…（中间省略 {len(content) - PREVIEW_HEAD_CHARS - PREVIEW_TAIL_CHARS} 字符）…\n"
        + content[-PREVIEW_TAIL_CHARS:]
    )


class ContextStore:
    def __init__(
        self,
        repo: Any = None,
        *,
        root: Path | None = None,
        threshold_bytes: int = DEFAULT_THRESHOLD_BYTES,
        retention_days: int = DEFAULT_RETENTION_DAYS,
        max_total_bytes: int = DEFAULT_MAX_TOTAL_BYTES,
    ) -> None:
        self.repo = repo
        self._root = root
        self.threshold_bytes = max(1024, int(threshold_bytes))
        self.retention_days = max(0, int(retention_days))
        self.max_total_bytes = max(0, int(max_total_bytes))

    @property
    def root(self) -> Path:
        path = self._root or context_refs_dir()
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        return path

    @staticmethod
    def make_ref(run_id: str | None, call_id: str) -> str:
        digest = hashlib.sha256(f"{run_id or ''}:{call_id}".encode("utf-8")).hexdigest()
        return f"{REF_PREFIX}{digest[:24]}"

    def archive(
        self,
        *,
        session_id: str,
        run_id: str | None,
        call_id: str,
        content: str,
        kind: str = "tool_result",
        label: str | None = None,
    ) -> StoredResult:
        size_bytes = len(content.encode("utf-8"))
        if size_bytes < self.threshold_bytes:
            return StoredResult(content, None, size_bytes, False)

        ref = self.make_ref(run_id, call_id)
        path = self.root / f"{ref}.json.gz"
        if self.repo is not None:
            existing = self.repo.get_context_ref(ref)
            if existing is not None and Path(existing.storage_path).exists():
                # LangGraph 恢复会重放节点；同一个 call 保留首次存档，避免重复写入
                return StoredResult(
                    existing.preview or _preview(content),
                    ref,
                    int(existing.size_bytes or size_bytes),
                    True,
                )
        document = json.dumps(
            {
                "ref": ref,
                "session_id": session_id,
                "run_id": run_id,
                "call_id": call_id,
                "kind": kind,
                "label": label,
                "content": content,
            },
            ensure_ascii=False,
        ).encode("utf-8")
        temporary = path.with_suffix(".tmp")
        with gzip.open(temporary, "wb") as handle:
            handle.write(document)
        os.replace(temporary, path)

        expires_at = (
            _now() + timedelta(days=self.retention_days)
            if self.retention_days > 0
            else None
        )
        if self.repo is not None:
            self.repo.create_context_ref(
                ref_id=ref,
                session_id=session_id,
                run_id=run_id,
                kind=kind,
                label=label,
                preview=_preview(content),
                size_bytes=size_bytes,
                stored_bytes=path.stat().st_size,
                storage_path=str(path),
                expires_at=expires_at,
            )
            self.enforce_capacity()
        return StoredResult(_preview(content), ref, size_bytes, True)

    def read(self, ref: str, *, session_id: str | None = None) -> str:
        record = self.repo.get_context_ref(ref) if self.repo is not None else None
        if record is None:
            raise ContextRefNotFound(f"上下文引用不存在：{ref}")
        if session_id is not None and record.session_id != session_id:
            raise ContextRefNotFound(f"上下文引用不属于当前会话：{ref}")
        expires_at = getattr(record, "expires_at", None)
        if expires_at is not None and expires_at <= _now():
            raise ContextRefExpired(
                f"上下文引用已超过保留期并被清理：{ref}"
            )
        path = Path(record.storage_path)
        if not path.exists():
            raise ContextRefNotFound(f"上下文引用文件已丢失：{ref}")
        try:
            with gzip.open(path, "rt", encoding="utf-8") as handle:
                document = json.load(handle)
        except (OSError, json.JSONDecodeError) as exc:
            raise ContextRefNotFound(f"上下文引用无法读取：{ref}") from exc
        content = document.get("content")
        if not isinstance(content, str):
            raise ContextRefNotFound(f"上下文引用内容无效：{ref}")
        return content

    def cleanup_expired(self, *, now: datetime | None = None) -> int:
        if self.repo is None:
            return 0
        threshold = now or _now()
        removed = 0
        for record in self.repo.list_expired_context_refs(now=threshold, limit=500):
            path = Path(record.storage_path)
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
            if self.repo.delete_context_ref(record.id):
                removed += 1
        if self.retention_days > 0:
            cutoff = threshold - timedelta(days=self.retention_days)
            removed += self.repo.redact_expired_tool_results(
                cutoff=cutoff, limit=500
            )
        return removed

    def delete_for_session(self, session_id: str) -> int:
        if self.repo is None:
            return 0
        removed = 0
        for record in self.repo.list_session_context_refs(session_id):
            path = Path(record.storage_path)
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
            if self.repo.delete_context_ref(record.id):
                removed += 1
        return removed

    def enforce_capacity(self) -> int:
        """总存档超过容量上限时，按创建时间淘汰最旧的引用。"""
        if self.repo is None or self.max_total_bytes <= 0:
            return 0
        total = self.repo.context_ref_total_bytes()
        if total <= self.max_total_bytes:
            return 0
        removed = 0
        for record in self.repo.list_oldest_context_refs(limit=200):
            if total <= self.max_total_bytes:
                break
            path = Path(record.storage_path)
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
            if self.repo.delete_context_ref(record.id):
                total -= int(record.size_bytes or 0)
                removed += 1
        return removed
