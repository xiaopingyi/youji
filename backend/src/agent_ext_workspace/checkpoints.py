"""工作区文件检查点：写入前快照、写入后指纹、按检查点回滚。"""

from __future__ import annotations

import difflib
import hashlib
import os
import tempfile
from pathlib import Path
from typing import Any

from agent_ext_workspace.workspaces import WorkspaceError, workspace_folders

MAX_CHECKPOINT_BYTES = 512 * 1024


class FileCheckpointConflict(RuntimeError):
    pass


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str | None:
    if not path.exists() or not path.is_file():
        return None
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _resolve_workspace_path(workspace: Any, value: str) -> Path:
    roots = [Path(item).expanduser().resolve() for item in workspace_folders(workspace)]
    candidate = Path(value).expanduser()
    if not candidate.is_absolute():
        candidate = roots[0] / candidate
    resolved = candidate.resolve(strict=False)
    if any(resolved == root or root in resolved.parents for root in roots):
        return resolved
    raise WorkspaceError("路径不在当前工作区内")


def capture_workspace_write(
    repo: Any,
    run_id: str | None,
    workspace: Any,
    target: Path,
    *,
    operation: str,
) -> Any | None:
    """在写入前读取旧内容；二进制、超大文件或缺少上下文时跳过。"""
    if repo is None or not run_id or workspace is None:
        return None
    before_exists = target.exists()
    before_content: str | None = None
    before_mode: int | None = None
    before_sha: str | None = None
    size_bytes = 0
    if before_exists:
        if not target.is_file() or target.is_symlink():
            return None
        size_bytes = target.stat().st_size
        if size_bytes > MAX_CHECKPOINT_BYTES:
            return None
        raw = target.read_bytes()
        if b"\x00" in raw[:4096]:
            return None
        try:
            before_content = raw.decode("utf-8")
        except UnicodeDecodeError:
            return None
        before_mode = target.stat().st_mode & 0o777
        before_sha = _sha256_bytes(raw)
    run = repo.get_run(run_id)
    if run is None:
        return None
    return repo.create_file_checkpoint(
        session_id=run.session_id,
        run_id=run_id,
        workspace_id=getattr(workspace, "id", None),
        path=str(target),
        operation=operation,
        before_exists=before_exists,
        before_content=before_content,
        before_mode=before_mode,
        before_sha256=before_sha,
        size_bytes=size_bytes,
    )


def finalize_workspace_write(repo: Any, checkpoint: Any | None, target: Path) -> None:
    if repo is None or checkpoint is None:
        return
    try:
        after_sha = _sha256_file(target)
        repo.finalize_file_checkpoint(checkpoint.id, after_sha256=after_sha)
    except Exception:
        # 写后指纹失败不能影响已经成功的写入结果。
        return


def restore_workspace_checkpoint(
    repo: Any,
    checkpoint_id: str,
    *,
    force: bool = False,
) -> dict[str, Any]:
    record = repo.get_file_checkpoint(checkpoint_id)
    if record is None:
        raise ValueError("检查点不存在")
    if record.status != "available":
        raise ValueError("该检查点已经回滚或不可用")
    workspace = repo.get_workspace(record.workspace_id) if record.workspace_id else None
    if workspace is None:
        raise ValueError("检查点关联的工作区不存在")
    target = _resolve_workspace_path(workspace, record.path)
    if target.exists() and target.is_symlink():
        raise WorkspaceError("拒绝回滚符号链接")

    current_sha = _sha256_file(target)
    if (
        not force
        and record.after_sha256
        and current_sha != record.after_sha256
    ):
        raise FileCheckpointConflict("文件已被后续修改，需确认强制回滚")

    if record.before_exists:
        if record.before_content is None:
            raise ValueError("检查点缺少旧文件内容")
        parent = target.parent
        parent.mkdir(parents=True, exist_ok=True)
        fd, temp_name = tempfile.mkstemp(prefix=".workspace-restore-", dir=str(parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(record.before_content)
            if record.before_mode is not None:
                os.chmod(temp_name, record.before_mode)
            os.replace(temp_name, target)
        finally:
            if os.path.exists(temp_name):
                os.unlink(temp_name)
    elif target.exists():
        target.unlink()

    restored = repo.mark_file_checkpoint_restored(checkpoint_id)
    return repo.checkpoint_dict(restored or record)


def file_checkpoint_diff(
    repo: Any, checkpoint_id: str, *, max_chars: int = 200_000
) -> dict[str, Any]:
    record = repo.get_file_checkpoint(checkpoint_id)
    if record is None:
        raise ValueError("检查点不存在")
    workspace = repo.get_workspace(record.workspace_id) if record.workspace_id else None
    if workspace is None:
        raise ValueError("检查点关联的工作区不存在")
    target = _resolve_workspace_path(workspace, record.path)
    before = record.before_content or ""
    after = ""
    if target.exists() and target.is_file() and not target.is_symlink():
        try:
            after = target.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            after = ""
    diff = "\n".join(
        difflib.unified_diff(
            before.splitlines(),
            after.splitlines(),
            fromfile="before",
            tofile="current",
            lineterm="",
        )
    )
    truncated = len(diff) > max_chars
    return {
        "id": record.id,
        "path": record.path,
        "diff": diff[:max_chars],
        "truncated": truncated,
    }
