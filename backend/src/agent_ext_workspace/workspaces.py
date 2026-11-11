"""工作区文件夹校验：只允许真实存在、可访问的本地目录。"""

from __future__ import annotations

import shutil
import subprocess
import sys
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
    # 允许纯远程项目：没有本地文件夹时仍可绑定服务器并使用运维能力。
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


def _run_folder_picker(argv: list[str]) -> str | None:
    try:
        result = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            timeout=300,
            check=False,
        )
    except OSError as exc:
        raise WorkspaceError(f"无法打开系统文件夹选择器：{exc}") from exc
    except subprocess.TimeoutExpired as exc:
        raise WorkspaceError("文件夹选择等待超时，请重试") from exc
    if result.returncode != 0:
        message = (result.stderr or result.stdout or "").strip()
        # macOS 本地化后会返回「用户已取消。(-128)」，不能只认英文 cancel
        if (
            "cancel" in message.lower()
            or "(-128)" in message
            or "用户已取消" in message
            or not message
        ):
            return None
        raise WorkspaceError(message or "系统文件夹选择器异常退出")
    return result.stdout


def select_workspace_folders(
    prompt: str = "选择工作区文件夹", *, multiple: bool = True
) -> list[str]:
    """直接打开系统文件夹选择器（Finder / 资源管理器），返回绝对路径。"""
    if sys.platform == "darwin":
        multiple_clause = " with multiple selections allowed" if multiple else ""
        script = (
            f'set chosen to choose folder with prompt "{prompt}"{multiple_clause}\n'
            "set collected to {}\n"
            "if class of chosen is list then\n"
            "  repeat with itemPath in chosen\n"
            "    set end of collected to POSIX path of itemPath\n"
            "  end repeat\n"
            "else\n"
            "  set end of collected to POSIX path of chosen\n"
            "end if\n"
            'set output to ""\n'
            "repeat with itemPath in collected\n"
            "  set output to output & itemPath & linefeed\n"
            "end repeat\n"
            "return output"
        )
        raw = _run_folder_picker(["/usr/bin/osascript", "-e", script])
        lines = (raw or "").splitlines()
    elif sys.platform.startswith("win"):
        script = (
            "Add-Type -AssemblyName System.Windows.Forms; "
            "$d = New-Object System.Windows.Forms.FolderBrowserDialog; "
            f"$d.Description = '{prompt}'; "
            "if ($d.ShowDialog() -eq 'OK') { $d.SelectedPath }"
        )
        raw = _run_folder_picker(
            ["powershell", "-NoProfile", "-STA", "-Command", script]
        )
        lines = [raw] if raw else []
    else:
        zenity = shutil.which("zenity")
        if zenity:
            argv = [zenity, "--file-selection", "--directory", f"--title={prompt}"]
            if multiple:
                argv += ["--multiple", "--separator=|"]
            raw = _run_folder_picker(argv)
            lines = (raw or "").split("|")
        else:
            kdialog = shutil.which("kdialog")
            if not kdialog:
                raise WorkspaceError(
                    "当前系统不支持打开系统文件夹选择器，请使用内置目录选择"
                )
            raw = _run_folder_picker(
                [
                    kdialog,
                    "--getexistingdirectory",
                    str(Path.home()),
                    "--title",
                    prompt,
                ]
            )
            lines = [raw] if raw else []
    paths = [line.strip() for line in lines if line.strip()]
    if not paths:
        return []
    return normalize_folders(paths)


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
