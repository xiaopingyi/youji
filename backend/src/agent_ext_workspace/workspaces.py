"""工作区文件夹校验：只允许真实存在、可访问的本地目录。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

MAX_WORKSPACE_FOLDERS = 12


class WorkspaceError(ValueError):
    pass


def normalize_folders(values: list[str] | None) -> list[str]:
    folders: list[str] = []
    for raw in values or []:
        value = str(raw or "").strip()
        if not value:
            continue
        path = Path(value).expanduser()
        try:
            resolved = path.resolve(strict=True)
        except OSError as exc:
            raise WorkspaceError(f"文件夹不存在或不可访问：{value}") from exc
        if not resolved.is_dir():
            raise WorkspaceError(f"路径不是文件夹：{value}")
        if resolved == Path(resolved.anchor):
            raise WorkspaceError("不能把文件系统根目录作为工作区")
        text = str(resolved)
        if text not in folders:
            folders.append(text)
    if not folders:
        raise WorkspaceError("至少选择一个本地文件夹")
    if len(folders) > MAX_WORKSPACE_FOLDERS:
        raise WorkspaceError(f"一个工作区最多关联 {MAX_WORKSPACE_FOLDERS} 个文件夹")
    return folders


def browse_workspace_folders(path: str | None = None) -> dict[str, Any]:
    if path:
        base = Path(str(path)).expanduser()
        if not base.is_absolute():
            base = Path.home() / base
    else:
        base = Path.home()
    try:
        resolved = base.resolve(strict=True)
    except OSError as exc:
        raise WorkspaceError(f"文件夹不存在或不可访问：{base}") from exc
    if not resolved.is_dir():
        raise WorkspaceError("当前路径不是文件夹")
    try:
        children = list(resolved.iterdir())
    except OSError as exc:
        raise WorkspaceError(f"无法读取文件夹：{resolved}") from exc
    entries = []
    for child in children:
        try:
            if not child.is_dir():
                continue
        except OSError:
            continue
        entries.append(
            {
                "name": child.name,
                "path": str(child),
                "hidden": child.name.startswith("."),
            }
        )
    entries.sort(key=lambda item: (item["hidden"], item["name"].lower()))
    truncated = len(entries) > 500
    entries = entries[:500]
    parent = str(resolved.parent) if resolved.parent != resolved else None
    shortcuts = []
    home = Path.home()
    candidates = [
        ("主目录", home),
        ("桌面", home / "Desktop"),
        ("文稿", home / "Documents"),
        ("下载", home / "Downloads"),
        ("根目录", Path(resolved.anchor or "/")),
        ("磁盘", Path("/Volumes")),
    ]
    seen = set()
    for label, candidate in candidates:
        try:
            target = candidate.resolve(strict=True)
        except OSError:
            continue
        if not target.is_dir() or str(target) in seen:
            continue
        seen.add(str(target))
        shortcuts.append({"label": label, "path": str(target)})
    return {
        "path": str(resolved),
        "parent": parent,
        "entries": entries,
        "shortcuts": shortcuts,
        "truncated": truncated,
    }


def workspace_folders(workspace: Any) -> list[Path]:
    values = list(getattr(workspace, "folders", None) or [])
    if not values:
        raise WorkspaceError("工作区没有关联文件夹")
    result: list[Path] = []
    for value in values:
        path = Path(str(value)).expanduser()
        try:
            resolved = path.resolve(strict=True)
        except OSError as exc:
            raise WorkspaceError(f"工作区文件夹不存在：{value}") from exc
        if not resolved.is_dir():
            raise WorkspaceError(f"工作区路径不是文件夹：{value}")
        result.append(resolved)
    return result
