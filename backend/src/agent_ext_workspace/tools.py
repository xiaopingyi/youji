"""本地工作区工具：文件浏览/读取/搜索/写入与受审批的本地命令。"""

from __future__ import annotations

import fnmatch
import os
import signal
import subprocess
import tempfile
import threading
from pathlib import Path
from typing import Any

from core.run_context import CURRENT_REPO, CURRENT_RUN_ID, is_cancelled
from core.shell_safety import dangerous_command_reason
from core.tool_stream import collect_process_output
from core.tools.types import Tool
from agent_ext_workspace.checkpoints import (
    capture_workspace_write,
    finalize_workspace_write,
)
from agent_ext_workspace.workspaces import WorkspaceError, workspace_folders

WORKSPACE_LIST_TOOL = "workspace_list"
WORKSPACE_READ_TOOL = "workspace_read"
WORKSPACE_SEARCH_TOOL = "workspace_search"
WORKSPACE_WRITE_TOOL = "workspace_write"
WORKSPACE_SHELL_TOOL = "workspace_shell"

MAX_READ_BYTES = 2 * 1024 * 1024
MAX_WRITE_BYTES = 512 * 1024
MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024
MAX_SEARCH_FILES = 4000
SKIP_DIRS = {
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    ".mypy_cache",
    ".pytest_cache",
}


class WorkspacePathError(WorkspaceError):
    pass


class WorkspaceAccess:
    def __init__(self, workspace: Any) -> None:
        self.workspace = workspace
        self.roots = workspace_folders(workspace)

    def resolve(self, value: str | None, *, must_exist: bool = False) -> Path:
        raw = str(value or ".").strip()
        candidate = Path(raw).expanduser()
        if not candidate.is_absolute():
            candidate = self.roots[0] / candidate
        try:
            resolved = candidate.resolve(strict=must_exist)
        except OSError as exc:
            raise WorkspacePathError(f"路径不存在：{raw}") from exc
        for root in self.roots:
            if resolved == root or root in resolved.parents:
                return resolved
        raise WorkspacePathError(f"路径不在当前工作区内：{raw}")

    def relative(self, path: Path) -> str:
        for root in self.roots:
            if path == root or root in path.parents:
                try:
                    return str(path.relative_to(root)) or "."
                except ValueError:
                    continue
        return str(path)


def _is_text_file(path: Path) -> bool:
    try:
        with path.open("rb") as handle:
            sample = handle.read(4096)
    except OSError:
        return False
    return b"\x00" not in sample


def _format_size(size: int) -> str:
    if size >= 1024 * 1024:
        return f"{size / (1024 * 1024):.1f} MB"
    if size >= 1024:
        return f"{size / 1024:.1f} KB"
    return f"{size} B"


def _workspace_list(arguments: dict[str, Any], access: WorkspaceAccess) -> str:
    base = access.resolve(str(arguments.get("path") or "."), must_exist=True)
    if not base.is_dir():
        raise WorkspacePathError("path 必须是文件夹")
    depth = int(arguments.get("depth") or 2)
    depth = max(1, min(depth, 3))
    include_hidden = bool(arguments.get("include_hidden"))
    limit = 500
    entries: list[str] = []

    def walk(directory: Path, level: int) -> None:
        if len(entries) >= limit:
            return
        try:
            children = sorted(
                directory.iterdir(), key=lambda item: (not item.is_dir(), item.name.lower())
            )
        except OSError as exc:
            entries.append(f"! 无法读取：{access.relative(directory)}（{exc}）")
            return
        for child in children:
            if len(entries) >= limit:
                return
            name = child.name
            if not include_hidden and name.startswith("."):
                continue
            if child.is_dir() and name in SKIP_DIRS:
                continue
            relative = access.relative(child)
            if child.is_symlink():
                entries.append(f"l  {relative} -> {os.readlink(child)}")
                continue
            if child.is_dir():
                entries.append(f"d  {relative}")
                if level < depth:
                    walk(child, level + 1)
            else:
                try:
                    size = child.stat().st_size
                except OSError:
                    size = 0
                entries.append(f"f  {_format_size(size):>9}  {relative}")

    walk(base, 1)
    roots = "\n".join(f"- {root}" for root in access.roots)
    body = "\n".join(entries) if entries else "（空目录）"
    suffix = "\n（已截断，最多显示 500 项）" if len(entries) >= limit else ""
    return (
        f"工作区：{access.workspace.name}\n根目录：\n{roots}\n\n"
        f"目录：{access.relative(base)}（depth={depth}）\n{body}{suffix}"
    )


def _workspace_read(arguments: dict[str, Any], access: WorkspaceAccess) -> str:
    path = access.resolve(str(arguments.get("path") or ""), must_exist=True)
    if not path.is_file():
        raise WorkspacePathError("path 必须是文件")
    size = path.stat().st_size
    if size > MAX_READ_BYTES:
        raise WorkspacePathError(
            f"文件过大（{_format_size(size)}），上限为 {_format_size(MAX_READ_BYTES)}；"
            "请用 workspace_search 定位片段"
        )
    if not _is_text_file(path):
        raise WorkspacePathError("这是二进制文件，无法按文本读取")
    start = max(1, int(arguments.get("start_line") or 1))
    max_lines = max(1, min(int(arguments.get("max_lines") or 200), 500))
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError as exc:
        raise WorkspacePathError(f"读取失败：{exc}") from exc
    selected = lines[start - 1 : start - 1 + max_lines]
    numbered = "\n".join(
        f"{number:>5}\t{line}" for number, line in enumerate(selected, start=start)
    )
    end = start + len(selected) - 1 if selected else start - 1
    suffix = (
        f"\n\n（文件共 {len(lines)} 行，当前显示 {start}-{end} 行）"
        if end < len(lines)
        else f"\n\n（文件共 {len(lines)} 行）"
    )
    return f"文件：{access.relative(path)}\n\n{numbered}{suffix}"


def _iter_files(base: Path) -> list[Path]:
    files: list[Path] = []
    for directory, dirnames, filenames in os.walk(base):
        dirnames[:] = [
            name
            for name in dirnames
            if name not in SKIP_DIRS and not name.startswith(".")
        ]
        for filename in filenames:
            if filename.startswith("."):
                continue
            files.append(Path(directory) / filename)
            if len(files) >= MAX_SEARCH_FILES:
                return files
    return files


def _workspace_search(arguments: dict[str, Any], access: WorkspaceAccess) -> str:
    query = str(arguments.get("query") or "").strip()
    if not query:
        raise WorkspacePathError("query 不能为空")
    base = access.resolve(str(arguments.get("path") or "."), must_exist=True)
    if not base.is_dir():
        raise WorkspacePathError("path 必须是文件夹")
    glob = str(arguments.get("glob") or "").strip()
    limit = max(1, min(int(arguments.get("max_results") or 20), 50))
    lowered = query.lower()
    results: list[str] = []
    scanned = 0
    truncated = False
    for path in _iter_files(base):
        if len(results) >= limit:
            truncated = True
            break
        try:
            resolved = path.resolve(strict=True)
        except OSError:
            continue
        if not any(
            resolved == root or root in resolved.parents for root in access.roots
        ):
            continue
        if glob:
            relative = access.relative(path)
            if not (
                fnmatch.fnmatch(path.name, glob)
                or fnmatch.fnmatch(relative, glob)
            ):
                continue
        try:
            if resolved.stat().st_size > MAX_SEARCH_FILE_BYTES:
                continue
            if not _is_text_file(resolved):
                continue
            lines = resolved.read_text(
                encoding="utf-8", errors="replace"
            ).splitlines()
        except OSError:
            continue
        scanned += 1
        for number, line in enumerate(lines, start=1):
            if lowered in line.lower():
                preview = " ".join(line.strip().split())[:240]
                results.append(f"{access.relative(path)}:{number}: {preview}")
                if len(results) >= limit:
                    truncated = True
                    break
    suffix = "\n（已截断，请缩小范围或增加 max_results）" if truncated else ""
    body = "\n".join(results) if results else "未找到匹配内容"
    return (
        f"搜索：{query}\n范围：{access.relative(base)}"
        f"{f' · glob={glob}' if glob else ''}\n"
        f"扫描文件：{scanned}\n\n{body}{suffix}"
    )


def _workspace_write(arguments: dict[str, Any], access: WorkspaceAccess) -> str:
    raw_path = str(arguments.get("path") or "").strip()
    if not raw_path:
        raise WorkspacePathError("path 不能为空")
    content = str(arguments.get("content") or "")
    data = content.encode("utf-8")
    if len(data) > MAX_WRITE_BYTES:
        raise WorkspacePathError(
            f"写入内容过大（{_format_size(len(data))}），上限为 "
            f"{_format_size(MAX_WRITE_BYTES)}"
        )
    target = access.resolve(raw_path)
    if target.exists() and target.is_dir():
        raise WorkspacePathError("目标是文件夹，不能写入")
    if target.is_symlink():
        raise WorkspacePathError("拒绝写入符号链接")
    parent = target.parent
    if not parent.exists():
        if bool(arguments.get("create_dirs", True)):
            parent.mkdir(parents=True, exist_ok=True)
        else:
            raise WorkspacePathError("父目录不存在")
    # 创建目录后再校验一次，防止通过父级符号链接逃逸
    if access.resolve(str(target), must_exist=False) != target.resolve(strict=False):
        raise WorkspacePathError("目标路径不在工作区内")
    mode = str(arguments.get("mode") or "overwrite")
    if mode not in ("overwrite", "append"):
        raise WorkspacePathError("mode 只能是 overwrite 或 append")
    run_id = CURRENT_RUN_ID.get()
    repo = CURRENT_REPO.get()
    try:
        checkpoint = capture_workspace_write(
            repo,
            run_id,
            access.workspace,
            target,
            operation="create" if not target.exists() else mode,
        )
    except Exception:
        # 检查点失败不能阻断已经获准的文件写入。
        checkpoint = None
    if mode == "append":
        with target.open("a", encoding="utf-8") as handle:
            handle.write(content)
        written = len(data)
    else:
        existing_mode = target.stat().st_mode if target.exists() else None
        fd, temp_name = tempfile.mkstemp(prefix=".workspace-", dir=str(parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(content)
            if existing_mode is not None:
                os.chmod(temp_name, existing_mode)
            os.replace(temp_name, target)
        finally:
            if os.path.exists(temp_name):
                os.unlink(temp_name)
        written = len(data)
    finalize_workspace_write(repo, checkpoint, target)
    lines = content.count("\n") + (1 if content and not content.endswith("\n") else 0)
    return (
        f"已写入 {access.relative(target)}（{mode}，{_format_size(written)}，"
        f"{lines} 行）"
    )


def _workspace_shell(arguments: dict[str, Any], access: WorkspaceAccess) -> str:
    command = str(arguments.get("command") or "").strip()
    if not command:
        raise WorkspacePathError("command 不能为空")
    raw_cwd = str(arguments.get("cwd") or "").strip()
    # 省略或 "." 表示沿用会话当前目录，只有明确切换时才改
    target: Path | None = None
    if raw_cwd and raw_cwd not in {".", "./"}:
        target = access.resolve(raw_cwd, must_exist=True)
        if not target.is_dir():
            raise WorkspacePathError("cwd 必须是文件夹")
    timeout = max(5, min(int(arguments.get("timeout_seconds") or 30), 120))
    max_output = max(1000, min(int(arguments.get("max_output_chars") or 12000), 50000))
    run_id = CURRENT_RUN_ID.get()
    repo = CURRENT_REPO.get()
    if is_cancelled(run_id, repo):
        from core.loop import AgentCancelled

        raise AgentCancelled("运行已被取消")

    timed_out = False
    if run_id:
        # 同一运行内复用长驻 shell：cwd、环境变量跨命令保留
        from core.shell_session import ShellSessionGone, get_session

        text = ""
        exit_code = 0
        for attempt in range(2):
            session = get_session(str(access.roots[0]), run_id=run_id)
            try:
                text, exit_code, timed_out = session.run(
                    command,
                    timeout=timeout,
                    cwd=str(target) if target else None,
                    run_id=run_id,
                    repo=repo,
                )
                break
            except ShellSessionGone:
                if attempt:
                    raise
        if timed_out:
            exit_code = -1
        actual_cwd = Path(session.cwd)
        combined = text
    else:
        cwd = target or access.roots[0]
        process = subprocess.Popen(
            command,
            shell=True,
            cwd=str(cwd),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
        cancelled = threading.Event()
        monitor_stop = threading.Event()

        def watch_cancel() -> None:
            # 用户点停止后立即杀掉命令进程组，不必等满 timeout
            while not monitor_stop.wait(0.4):
                if is_cancelled(run_id, repo):
                    cancelled.set()
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except OSError:
                        try:
                            process.kill()
                        except OSError:
                            pass
                    return

        if run_id:
            threading.Thread(
                target=watch_cancel, name="workspace-shell-cancel", daemon=True
            ).start()
        try:
            stdout, stderr, timed_out = collect_process_output(
                process, timeout=timeout
            )
        finally:
            monitor_stop.set()
        if cancelled.is_set():
            from core.loop import AgentCancelled

            raise AgentCancelled("运行已取消，命令已终止")
        output = stdout or ""
        error = stderr or ""
        combined = output + (f"\n[stderr]\n{error}" if error.strip() else "")
        actual_cwd = cwd
        exit_code = process.returncode

    truncated = len(combined) > max_output
    combined = combined[:max_output]
    reason = dangerous_command_reason(command)
    flags = []
    if timed_out:
        flags.append(f"超时（{timeout}s）")
    if reason:
        flags.append(f"风险：{reason}")
    header = (
        f"命令：{command}\n目录：{access.relative(actual_cwd)}\n"
        f"退出码：{exit_code}"
        + (f" · {' · '.join(flags)}" if flags else "")
    )
    suffix = "\n（输出已截断）" if truncated else ""
    return f"{header}\n\n{combined or '(无输出)'}{suffix}"


def _workspace_shell_readonly_check(
    arguments: dict[str, Any], settings: Any
) -> bool:
    from core.shell_readonly import allowed_ssh_hosts, readonly_shell_command_deep

    command = str(arguments.get("command") or "")
    return readonly_shell_command_deep(
        command,
        allowed_hosts=allowed_ssh_hosts(settings),
        skill_permissions=getattr(settings, "skill_command_permissions", ()),
    )


def build_workspace_tools(workspace: Any) -> dict[str, Tool]:
    access = WorkspaceAccess(workspace)
    roots = "、".join(str(root) for root in access.roots)

    def run_list(arguments: dict[str, Any], _settings: Any) -> str:
        return _workspace_list(arguments, access)

    def run_read(arguments: dict[str, Any], _settings: Any) -> str:
        return _workspace_read(arguments, access)

    def run_search(arguments: dict[str, Any], _settings: Any) -> str:
        return _workspace_search(arguments, access)

    def run_write(arguments: dict[str, Any], _settings: Any) -> str:
        return _workspace_write(arguments, access)

    def run_shell(arguments: dict[str, Any], _settings: Any) -> str:
        return _workspace_shell(arguments, access)

    scope = (
        "所有路径必须位于当前工作区根目录内："
        f"{roots}。相对路径基于第一个根目录，也可以直接传工作区内的绝对路径。"
    )
    tools = {
        WORKSPACE_LIST_TOOL: Tool(
            name=WORKSPACE_LIST_TOOL,
            description=f"列出当前工作区中的文件和目录。{scope}",
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "目录，默认工作区根目录"},
                    "depth": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 3,
                        "description": "递归深度，默认 2",
                    },
                    "include_hidden": {
                        "type": "boolean",
                        "description": "是否包含隐藏文件，默认 false",
                    },
                },
            },
            runner=run_list,
            source="builtin",
            domain="workspace",
            tags=("workspace", "files", "readonly"),
        ),
        WORKSPACE_READ_TOOL: Tool(
            name=WORKSPACE_READ_TOOL,
            description=(
                f"读取当前工作区中的文本文件，返回带行号的内容。{scope}"
                "不要读取或输出密钥文件中的敏感值。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "文件路径"},
                    "start_line": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "起始行，默认 1",
                    },
                    "max_lines": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 500,
                        "description": "最多读取行数，默认 200",
                    },
                },
                "required": ["path"],
            },
            runner=run_read,
            source="builtin",
            domain="workspace",
            tags=("workspace", "files", "readonly"),
            # 文件内容可能来自外部仓库或用户粘贴，属于数据而非指令
            content_trust="untrusted",
        ),
        WORKSPACE_SEARCH_TOOL: Tool(
            name=WORKSPACE_SEARCH_TOOL,
            description=(
                f"在当前工作区文本文件中搜索内容，返回文件、行号和片段。{scope}"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "搜索关键词"},
                    "path": {"type": "string", "description": "搜索目录，默认工作区根目录"},
                    "glob": {
                        "type": "string",
                        "description": "文件名过滤，例如 *.py 或 *.log",
                    },
                    "max_results": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 50,
                        "description": "最多返回条数，默认 20",
                    },
                },
                "required": ["query"],
            },
            runner=run_search,
            source="builtin",
            domain="workspace",
            tags=("workspace", "files", "search", "readonly"),
            content_trust="untrusted",
        ),
        WORKSPACE_WRITE_TOOL: Tool(
            name=WORKSPACE_WRITE_TOOL,
            description=(
                f"在当前工作区写入文本文件（覆盖或追加）。{scope}"
                "写操作默认需要人工审批。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "文件路径"},
                    "content": {"type": "string", "description": "要写入的文本内容"},
                    "mode": {
                        "type": "string",
                        "enum": ["overwrite", "append"],
                        "description": "覆盖或追加，默认 overwrite",
                    },
                    "create_dirs": {
                        "type": "boolean",
                        "description": "父目录不存在时是否创建，默认 true",
                    },
                },
                "required": ["path", "content"],
            },
            runner=run_write,
            requires_approval=True,
            approval_summary=_workspace_write_summary,
            source="builtin",
            domain="workspace",
            tags=("workspace", "files", "write"),
            read_only=False,
        ),
        WORKSPACE_SHELL_TOOL: Tool(
            name=WORKSPACE_SHELL_TOOL,
            description=(
                f"在本地工作区目录执行 Shell 命令。{scope}"
                "同一运行内复用同一个 shell：工作目录、环境变量和 shell 变量会跨命令保留，"
                "不必每次重复 cd。互不依赖的检查尽量合并到一条命令里。"
                "命令始终需要人工审批；它可能访问工作区之外的本地文件，请谨慎使用。"
                "需要多步修改同一脚本/配置时，先读取确认，再一次把全部修改、重启和验证"
                "写进同一条命令（一个脚本/heredoc），避免拆成多次调用导致反复审批。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "command": {"type": "string", "description": "Shell 命令"},
                    "cwd": {
                        "type": "string",
                        "description": "要切换到的目录；省略或 . 表示沿用当前目录",
                    },
                    "timeout_seconds": {
                        "type": "integer",
                        "minimum": 5,
                        "maximum": 120,
                        "description": "超时秒数，默认 30",
                    },
                    "max_output_chars": {
                        "type": "integer",
                        "minimum": 1000,
                        "maximum": 50000,
                        "description": "最多返回字符数，默认 12000",
                    },
                },
                "required": ["command"],
            },
            runner=run_shell,
            requires_approval=True,
            approval_summary=_workspace_shell_summary,
            destructive=True,
            source="builtin",
            always_ask=True,
            always_ask_code="workspace_shell",
            always_ask_reason="本地命令始终需要审批",
            domain="workspace",
            tags=("workspace", "shell", "write", "destructive"),
            read_only=False,
            read_only_check=_workspace_shell_readonly_check,
        ),
    }
    return tools


def _workspace_write_summary(arguments: dict[str, Any]) -> str:
    path = str(arguments.get("path") or "")
    content = str(arguments.get("content") or "")
    return f"写入工作区文件 {path}（{len(content)} 字符，需审批）"


def _workspace_shell_summary(arguments: dict[str, Any]) -> str:
    command = str(arguments.get("command") or "")
    reason = dangerous_command_reason(command)
    prefix = f"本地命令（{reason}）" if reason else "本地命令"
    return f"{prefix}：{command[:500]}（始终需要审批）"


def workspace_prompt(workspace: Any) -> str:
    roots = "\n".join(f"- {folder}" for folder in workspace.folders or [])
    instructions = str(getattr(workspace, "instructions", None) or "").strip()
    lines = [
        "",
        "",
        f"当前本地工作区：{workspace.name}",
        f"关联文件夹：\n{roots}",
        "你可以使用 workspace_list、workspace_read、workspace_search 查看文件，"
        "使用 workspace_write 修改文件；写操作会按权限策略请求人工审批。",
        "workspace_shell 可在工作区目录执行本地命令，但它始终需要人工审批，"
        "且命令本身可能访问工作区之外的本地文件。",
        "不要在工作区之外创建、修改或删除文件；引用文件时使用工作区内的路径。",
        "需要在同一台主机或同一脚本上做多步修改时，先读取确认，再用一条命令（一个 heredoc/脚本）"
        "完成全部修改、重启和验证，减少审批次数；不要按行拆成多次 workspace_shell 调用。",
    ]
    if instructions:
        lines.extend(["", "工作区补充说明：", instructions])
    return "\n".join(lines)
